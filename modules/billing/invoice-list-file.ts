// What the download of all invoices contains (#7928): every issued invoice,
// void and credited ones included, and every credit note, all of them or those
// issued in a period. Drafts are no documents yet, so they stay out.

import { and, asc, eq, gte, inArray, isNotNull, lt, ne } from "drizzle-orm";

import type { Db } from "@/db";
import { schema } from "@/db";
import { csvLine } from "@/lib/csv-write";

import { minorToMajor } from "./currency";
import { refreshOverdue } from "./lifecycle";

export type IssuedDocument = {
  kind: "invoice" | "credit-note";
  id: string;
  number: string;
  clientName: string;
};

// Issue dates are read in UTC everywhere, so a period is whole days in UTC:
// from included, before excluded.
export type IssuePeriod = { from?: Date; before?: Date };

export async function listIssuedDocuments(
  db: Db,
  businessId: string,
  period: IssuePeriod = {},
): Promise<IssuedDocument[]> {
  const { invoice, creditNote, client } = schema;
  const within = (column: typeof invoice.issueDate | typeof creditNote.issueDate) => [
    period.from ? gte(column, period.from) : undefined,
    period.before ? lt(column, period.before) : undefined,
  ];
  const invoices = await db
    .select({ id: invoice.id, number: invoice.number, clientName: client.name })
    .from(invoice)
    .innerJoin(client, eq(invoice.clientId, client.id))
    .where(
      and(
        eq(invoice.businessId, businessId),
        ne(invoice.status, "draft"),
        isNotNull(invoice.number),
        ...within(invoice.issueDate),
      ),
    )
    .orderBy(asc(invoice.issueDate), asc(invoice.number));
  const creditNotes = await db
    .select({ id: creditNote.id, number: creditNote.number, clientName: client.name })
    .from(creditNote)
    .innerJoin(client, eq(creditNote.clientId, client.id))
    .where(and(eq(creditNote.businessId, businessId), ...within(creditNote.issueDate)))
    .orderBy(asc(creditNote.issueDate), asc(creditNote.number));
  return [
    ...invoices.map((row) => ({ ...row, kind: "invoice" as const, number: row.number! })),
    ...creditNotes.map((row) => ({ ...row, kind: "credit-note" as const })),
  ];
}

const CSV_COLUMNS = [
  "type",
  "number",
  "issue_date",
  "due_date",
  "status",
  "client",
  "client_vat_number",
  "credits_invoice",
  "currency",
  "line",
  "description",
  "quantity",
  "unit_price",
  "line_total",
  "tax_treatment",
  "tax_rate_percent",
  "subtotal",
  "tax",
  "total",
];

const DOCUMENTS_PER_BATCH = 200;

const day = (date: Date | null) => (date ? date.toISOString().slice(0, 10) : "");

type Header = {
  id: string;
  number: string | null;
  issueDate: Date | null;
  dueDate: Date | null;
  status: string;
  clientName: string;
  clientVatNumber: string | null;
  creditsInvoice: string | null;
  currency: string;
  taxTreatment: string;
  taxRatePercent: string;
  subtotalMinor: number;
  taxMinor: number;
  totalMinor: number;
};

type Line = {
  documentId: string;
  position: number;
  description: string;
  quantity: string | null;
  unitPriceMinor: number | null;
  totalMinor: number;
};

// One row per line, with the document's own details repeated on each of them.
// Credit notes count as negative amounts, as they do in the reports, so a
// column can be added up.
function csvRows(
  kind: IssuedDocument["kind"],
  ids: readonly string[],
  headers: readonly Header[],
  lines: readonly Line[],
): string {
  const byId = new Map(headers.map((header) => [header.id, header]));
  const linesOf = new Map<string, Line[]>();
  for (const line of lines) {
    const list = linesOf.get(line.documentId);
    if (list) list.push(line);
    else linesOf.set(line.documentId, [line]);
  }
  let out = "";
  for (const id of ids) {
    const doc = byId.get(id);
    if (!doc) continue;
    const money = (minor: number) => {
      const major = minorToMajor(minor, doc.currency);
      return kind === "credit-note" && minor !== 0 ? `-${major}` : major;
    };
    for (const line of linesOf.get(id) ?? [null]) {
      out += csvLine([
        kind === "invoice" ? "invoice" : "credit note",
        doc.number ?? "",
        day(doc.issueDate),
        day(doc.dueDate),
        doc.status,
        doc.clientName,
        doc.clientVatNumber ?? "",
        doc.creditsInvoice ?? "",
        doc.currency,
        line ? String(line.position) : "",
        line?.description ?? "",
        line?.quantity ?? "",
        line?.unitPriceMinor == null ? "" : minorToMajor(line.unitPriceMinor, doc.currency),
        line ? money(line.totalMinor) : "",
        doc.taxTreatment,
        doc.taxRatePercent,
        money(doc.subtotalMinor),
        money(doc.taxMinor),
        money(doc.totalMinor),
      ]);
    }
  }
  return out;
}

// The file, some documents at a time, so its size doesn't matter.
export async function* invoiceListCsv(
  db: Db,
  businessId: string,
  documents: readonly IssuedDocument[],
): AsyncGenerator<string, void, void> {
  await refreshOverdue(db, businessId);
  // The mark at the start tells Excel that this is UTF-8.
  yield `\uFEFF${csvLine(CSV_COLUMNS)}`;
  for (const kind of ["invoice", "credit-note"] as const) {
    const ids = documents.filter((doc) => doc.kind === kind).map((doc) => doc.id);
    for (let i = 0; i < ids.length; i += DOCUMENTS_PER_BATCH) {
      const batch = ids.slice(i, i + DOCUMENTS_PER_BATCH);
      const load = kind === "invoice" ? loadInvoices : loadCreditNotes;
      const { headers, lines } = await load(db, businessId, batch);
      yield csvRows(kind, batch, headers, lines);
    }
  }
}

async function loadInvoices(db: Db, businessId: string, ids: string[]) {
  const { invoice, invoiceLine, client } = schema;
  const headers = await db
    .select({
      id: invoice.id,
      number: invoice.number,
      issueDate: invoice.issueDate,
      dueDate: invoice.dueDate,
      status: invoice.status,
      clientName: client.name,
      clientVatNumber: client.vatNumber,
      currency: invoice.currency,
      taxTreatment: invoice.taxTreatment,
      taxRatePercent: invoice.taxRatePercent,
      subtotalMinor: invoice.subtotalMinor,
      taxMinor: invoice.taxMinor,
      totalMinor: invoice.totalMinor,
    })
    .from(invoice)
    .innerJoin(client, eq(invoice.clientId, client.id))
    .where(and(eq(invoice.businessId, businessId), inArray(invoice.id, ids)));
  const lines = await db
    .select({
      documentId: invoiceLine.invoiceId,
      position: invoiceLine.position,
      description: invoiceLine.description,
      quantity: invoiceLine.quantity,
      unitPriceMinor: invoiceLine.unitPriceMinor,
      totalMinor: invoiceLine.totalMinor,
    })
    .from(invoiceLine)
    .where(and(eq(invoiceLine.businessId, businessId), inArray(invoiceLine.invoiceId, ids)))
    .orderBy(asc(invoiceLine.position));
  return { headers: headers.map((row) => ({ ...row, creditsInvoice: null })), lines };
}

async function loadCreditNotes(db: Db, businessId: string, ids: string[]) {
  const { creditNote, creditNoteLine, invoice, client } = schema;
  const headers = await db
    .select({
      id: creditNote.id,
      number: creditNote.number,
      issueDate: creditNote.issueDate,
      clientName: client.name,
      clientVatNumber: client.vatNumber,
      creditsInvoice: invoice.number,
      currency: creditNote.currency,
      taxTreatment: creditNote.taxTreatment,
      taxRatePercent: creditNote.taxRatePercent,
      subtotalMinor: creditNote.subtotalMinor,
      taxMinor: creditNote.taxMinor,
      totalMinor: creditNote.totalMinor,
    })
    .from(creditNote)
    .innerJoin(client, eq(creditNote.clientId, client.id))
    .innerJoin(invoice, eq(creditNote.invoiceId, invoice.id))
    .where(and(eq(creditNote.businessId, businessId), inArray(creditNote.id, ids)));
  const lines = await db
    .select({
      documentId: creditNoteLine.creditNoteId,
      position: creditNoteLine.position,
      description: creditNoteLine.description,
      quantity: creditNoteLine.quantity,
      unitPriceMinor: creditNoteLine.unitPriceMinor,
      totalMinor: creditNoteLine.totalMinor,
    })
    .from(creditNoteLine)
    .where(
      and(eq(creditNoteLine.businessId, businessId), inArray(creditNoteLine.creditNoteId, ids)),
    )
    .orderBy(asc(creditNoteLine.position));
  return {
    headers: headers.map((row) => ({ ...row, dueDate: null, status: "issued" })),
    lines,
  };
}
