import { and, eq } from "drizzle-orm";

import { schema, type Db } from "@/db";
import { getCreditNote } from "@/modules/billing/credit-notes";
import { getInvoice } from "@/modules/billing/lifecycle";
import { buildCreditNotePdfData, buildInvoicePdfData } from "@/modules/billing/pdf-data";
import {
  documentFilename,
  facturXFor,
  facturXForCreditNote,
} from "@/modules/einvoice/service";

import { buildInvoicePdf } from "./invoice-document";

// The PDF of one stored invoice or credit note, for its own download button and
// for the download of all invoices. Scoped to the business like every read.

export type PdfFile = {
  bytes: Uint8Array;
  filename: string;
  // Whether it carries the Factur-X XML, which makes it an e-invoice (#5041).
  isEinvoice: boolean;
};

async function loadBusiness(db: Db, businessId: string) {
  const [row] = await db
    .select({
      name: schema.business.name,
      address: schema.business.address,
      taxConfig: schema.business.taxConfig,
      branding: schema.business.branding,
      iban: schema.business.iban,
      bic: schema.business.bic,
    })
    .from(schema.business)
    .where(eq(schema.business.id, businessId));
  const branding = (row.branding ?? {}) as {
    logoDataUrl?: string;
    brandColor?: string;
    footerNote?: string;
  };
  return {
    name: row.name,
    address: row.address,
    vatNumber: ((row.taxConfig ?? {}) as { vatNumber?: string }).vatNumber ?? null,
    brandColor: branding.brandColor ?? null,
    logoDataUrl: branding.logoDataUrl ?? null,
    footerNote: branding.footerNote ?? null,
    iban: row.iban,
    bic: row.bic,
  };
}

async function loadClient(db: Db, businessId: string, clientId: string) {
  const [row] = await db
    .select({
      name: schema.client.name,
      address: schema.client.address,
      companyNumber: schema.client.companyNumber,
      vatNumber: schema.client.vatNumber,
    })
    .from(schema.client)
    .where(and(eq(schema.client.businessId, businessId), eq(schema.client.id, clientId)));
  return row;
}

export async function invoicePdf(
  db: Db,
  businessId: string,
  invoiceId: string,
): Promise<PdfFile | null> {
  const invoice = await getInvoice(db, businessId, invoiceId);
  if (!invoice) return null;
  const data = buildInvoicePdfData({
    invoice,
    business: await loadBusiness(db, businessId),
    client: await loadClient(db, businessId, invoice.clientId),
  });
  // Issued e-invoices also carry their Factur-X XML (#5041); drafts never do.
  const facturX =
    invoice.status === "draft" ? null : await facturXFor(db, businessId, invoiceId);
  return {
    bytes: new Uint8Array(await buildInvoicePdf(data, { facturX })),
    filename: invoice.number ? `invoice-${invoice.number}.pdf` : "draft-invoice.pdf",
    isEinvoice: facturX !== null,
  };
}

export async function creditNotePdf(
  db: Db,
  businessId: string,
  creditNoteId: string,
): Promise<PdfFile | null> {
  const creditNote = await getCreditNote(db, businessId, creditNoteId);
  if (!creditNote) return null;
  const data = buildCreditNotePdfData({
    creditNote,
    invoiceNumber: creditNote.invoiceNumber,
    invoiceIssueDate: creditNote.invoiceIssueDate,
    business: await loadBusiness(db, businessId),
    client: await loadClient(db, businessId, creditNote.clientId),
  });
  const facturX = await facturXForCreditNote(db, businessId, creditNoteId);
  return {
    bytes: new Uint8Array(await buildInvoicePdf(data, { facturX })),
    filename: documentFilename("credit-note", creditNote.number, "pdf"),
    isEinvoice: facturX !== null,
  };
}
