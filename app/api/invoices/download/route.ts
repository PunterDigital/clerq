import { eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/db";
import { streamChunks } from "@/lib/chunk-stream";
import { MAX_ZIP_FILES } from "@/lib/zip-stream";
import { invoiceListCsv, listIssuedDocuments } from "@/modules/billing/invoice-list-file";
import {
  mayRecordEinvoiceSent,
  resolveDownloadAccess,
  tooManyDownloads,
  wouldBeTooManyDownloads,
} from "@/server/download-access";
import { recordExport } from "@/server/history";
import { invoiceArchive } from "@/server/invoice-archive";

// GET /api/invoices/download?format=pdf|xml|csv&from=2026-01-01&to=2026-12-31
// Every issued invoice and credit note as files (#7928): a zip of PDFs, a zip of
// e-invoice XML, or one CSV. Without from/to, all of them. With check=1 it only
// answers whether the download can start, so the page can show why not.
//
// The same gates as /api/export, and the business comes from the caller's
// membership, never from the request.

const DAY_MS = 24 * 60 * 60 * 1000;

const query = z
  .object({
    format: z.enum(["pdf", "xml", "csv"], "Choose PDF, XML or CSV"),
    from: z.iso.date("Enter the first day as YYYY-MM-DD").optional(),
    to: z.iso.date("Enter the last day as YYYY-MM-DD").optional(),
    check: z.literal("1").optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: "The first day is after the last one",
  });

export async function GET(req: Request): Promise<Response> {
  const access = await resolveDownloadAccess(req.headers, "data.export");
  if (access instanceof Response) return access;
  if (access.impersonating) {
    return new Response("Data export is off while viewing as another user", { status: 403 });
  }

  const parsed = query.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!parsed.success) {
    return new Response(parsed.error.issues[0].message, { status: 400 });
  }
  const { format, from, to, check } = parsed.data;

  const db = getDb();
  const { businessId, userId } = access;
  const [business] = await db
    .select({ einvoicingEnabled: schema.business.einvoicingEnabled })
    .from(schema.business)
    .where(eq(schema.business.id, businessId));
  if (format === "xml" && !business.einvoicingEnabled) {
    return new Response("Turn on e-invoicing in Settings first", { status: 409 });
  }

  const refused = check
    ? wouldBeTooManyDownloads("invoices", userId)
    : tooManyDownloads("invoices", userId);
  if (refused) return refused;

  const documents = await listIssuedDocuments(db, businessId, {
    from: from ? new Date(from) : undefined,
    before: to ? new Date(Date.parse(to) + DAY_MS) : undefined,
  });
  if (documents.length === 0) {
    return new Response("No invoices were issued in this period", { status: 404 });
  }
  if (format !== "csv" && documents.length >= MAX_ZIP_FILES) {
    return new Response("Too many invoices for one file - choose a shorter period", {
      status: 413,
    });
  }
  if (check) return new Response(null, { status: 204 });

  const period = from || to ? `-${from ?? "start"}-to-${to ?? "today"}` : "";
  await recordExport(
    req.headers,
    access,
    `${documents.length} ${documents.length === 1 ? "invoice" : "invoices and credit notes"} (${format.toUpperCase()})`,
  );

  const extension = format === "csv" ? "csv" : "zip";
  const chunks =
    format === "csv"
      ? invoiceListCsv(db, businessId, documents)
      : invoiceArchive(db, businessId, documents, {
          format,
          markSent: mayRecordEinvoiceSent({ ...access, readOnlyKey: false }),
        });
  return new Response(streamChunks(chunks), {
    headers: {
      "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "application/zip",
      "Content-Disposition": `attachment; filename="invoices-${format}${period}.${extension}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
