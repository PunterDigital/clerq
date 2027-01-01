import type { Db } from "@/db";
import { MAX_ZIP_BYTES, uniqueName, zipStream, type ZipEntry } from "@/lib/zip-stream";
import { recordEinvoiceSent } from "@/modules/billing/credit-notes";
import type { IssuedDocument } from "@/modules/billing/invoice-list-file";
import { exportCreditNoteEinvoice, exportEinvoice } from "@/modules/einvoice/service";
import { creditNotePdf, invoicePdf } from "@/server/pdf/documents";

// All invoices and credit notes as one zip of PDFs or of e-invoice XML (#7928).
// Each file is made when the download gets to it and is gone from memory
// afterwards. Whatever can't be made is named in a text file inside the zip.

export type ArchiveFormat = "pdf" | "xml";

export const LEFT_OUT_FILE = "not-included.txt";

type Made =
  | { ok: true; bytes: Uint8Array; isEinvoice: boolean }
  | { ok: false; reason: string };

async function make(
  db: Db,
  businessId: string,
  doc: IssuedDocument,
  format: ArchiveFormat,
): Promise<Made | null> {
  const isInvoice = doc.kind === "invoice";
  if (format === "pdf") {
    const pdf = await (isInvoice ? invoicePdf : creditNotePdf)(db, businessId, doc.id);
    return pdf && { ok: true, bytes: pdf.bytes, isEinvoice: pdf.isEinvoice };
  }
  const result = await (isInvoice ? exportEinvoice : exportCreditNoteEinvoice)(
    db,
    businessId,
    doc.id,
  );
  if (!result) return null;
  return result.ok
    ? { ok: true, bytes: new TextEncoder().encode(result.xml), isEinvoice: true }
    : { ok: false, reason: result.missing.join("; ") };
}

async function* files(
  db: Db,
  businessId: string,
  documents: readonly IssuedDocument[],
  opts: { format: ArchiveFormat; markSent: boolean; maxBytes: number },
): AsyncGenerator<ZipEntry, void, void> {
  const taken = new Set<string>([LEFT_OUT_FILE]);
  const leftOut: string[] = [];
  let size = 0;
  let full = false;
  for (const doc of documents) {
    const label = `${doc.kind === "invoice" ? "Invoice" : "Credit note"} ${doc.number} (${doc.clientName})`;
    if (full) {
      leftOut.push(`${label}: this file is full - download a shorter period`);
      continue;
    }
    let made: Made | null;
    try {
      made = await make(db, businessId, doc, opts.format);
    } catch (error) {
      // One document that fails doesn't cost someone all the others.
      console.error(`Invoice download: ${doc.kind} ${doc.id} failed:`, error);
      made = { ok: false, reason: "the file couldn't be made" };
    }
    if (!made) continue;
    if (!made.ok) {
      leftOut.push(`${label}: ${made.reason}`);
      continue;
    }
    size += made.bytes.length;
    if (size > opts.maxBytes) {
      full = true;
      leftOut.push(`${label}: this file is full - download a shorter period`);
      continue;
    }
    if (made.isEinvoice && doc.kind === "invoice" && opts.markSent) {
      // The same rule as downloading this one invoice (#5042).
      await recordEinvoiceSent(db, businessId, doc.id);
    }
    const stem = `${doc.kind}-${doc.number.replace(/[^A-Za-z0-9._-]/g, "-")}`;
    yield {
      name: uniqueName(stem, opts.format, taken),
      bytes: made.bytes,
      compress: opts.format === "xml",
    };
  }
  if (leftOut.length > 0) {
    const text = [
      `${leftOut.length} of ${documents.length} documents are not in this file:`,
      "",
      ...leftOut,
      "",
    ].join("\r\n");
    yield { name: LEFT_OUT_FILE, bytes: new TextEncoder().encode(text), compress: true };
  }
}

export function invoiceArchive(
  db: Db,
  businessId: string,
  documents: readonly IssuedDocument[],
  opts: { format: ArchiveFormat; markSent: boolean; maxBytes?: number },
): AsyncGenerator<Uint8Array, void, void> {
  return zipStream(files(db, businessId, documents, { maxBytes: MAX_ZIP_BYTES, ...opts }));
}
