import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import { z } from "zod";

import { getDb, schema } from "@/db";
import {
  buyerReferenceSchema,
  unitCodeSchema,
  vatexCodeSchema,
} from "@/lib/einvoice-codes";
import { MAX_AMOUNT_LENGTH, MAX_LINE_DESCRIPTION, searchSchema } from "@/lib/limits";
import {
  CREDIT_NOTE_PREFIX_PATTERN,
  getCreditNote,
  getInvoiceCredits,
  issueCreditNote,
  listCreditNotes,
  recordEinvoiceSent,
  voidBlockedReason,
} from "@/modules/billing/credit-notes";
import { majorToMinor } from "@/modules/billing/currency";
import { fetchEcbRate } from "@/modules/billing/fx";
import {
  addManualLine,
  deleteInvoiceLine,
  generateLinesFromUnbilledTime,
  setInvoiceNotes,
  updateInvoiceLine,
} from "@/modules/billing/generate";
import {
  configureNextInvoiceNumber,
  createDraftInvoice,
  deleteDraftInvoice,
  duplicateInvoice,
  issueInvoice,
  updateInvoiceDetails,
} from "@/modules/billing/invoices";
import {
  getInvoice,
  listInvoices,
  markInvoicePaid,
  voidInvoice,
} from "@/modules/billing/lifecycle";
import {
  exportCreditNoteEinvoice,
  exportEinvoice,
} from "@/modules/einvoice/service";

import { mayRecordEinvoiceSent } from "@/server/download-access";

import { createTRPCRouter, isReadOnlyCaller, permissionProcedure } from "../init";

function found<T>(row: T | null): T {
  if (!row) {
    throw new TRPCError({ code: "NOT_FOUND", message: "No such invoice" });
  }
  return row;
}

const treatmentSchema = z.enum(["standard", "zero_rated", "reverse_charge"]);

// Lines to credit, as major-unit amounts ("120.50"); left out = credit
// everything that is left on the invoice.
export const creditNoteInputSchema = z.object({
  invoiceId: z.string().uuid(),
  lines: z
    .array(
      z.object({
        invoiceLineId: z.string().uuid(),
        amountMajor: z.string().trim().min(1).max(MAX_AMOUNT_LENGTH),
      }),
    )
    .min(1)
    .max(500)
    .optional(),
  reason: z.string().trim().max(500).optional(),
});

// A billing period is a range: both ends together and in order, so a
// half-set period can never reach the PDF.
function periodInOrder(v: {
  periodStart?: Date | null;
  periodEnd?: Date | null;
}): boolean {
  return (
    (v.periodStart == null) === (v.periodEnd == null) &&
    (v.periodStart == null || v.periodEnd == null || v.periodStart <= v.periodEnd)
  );
}

const periodRule = {
  message: "Give both billing-period dates, with the start on or before the end",
  path: ["periodEnd"],
};

// Exported for the REST API, which parses request bodies with the same
// schemas so a 422 names the field.
export const draftInvoiceInputSchema = z
  .object({
    clientId: z.string().uuid(),
    projectId: z.string().uuid().optional(),
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/),
    taxTreatment: treatmentSchema,
    issueDate: z.date().nullable().optional(),
    dueDate: z.date().nullable().optional(),
    periodStart: z.date().nullable().optional(),
    periodEnd: z.date().nullable().optional(),
  })
  .refine(periodInOrder, periodRule);

const detailsFields = {
  issueDate: z.date().nullable(),
  dueDate: z.date().nullable(),
  periodStart: z.date().nullable(),
  periodEnd: z.date().nullable(),
};

export const invoiceDetailsSchema = z
  .object(detailsFields)
  .refine(periodInOrder, periodRule);

// E-invoicing fields on a draft (#5039). Left out = keep, null clears.
export const invoiceEinvoiceFieldsSchema = z.object({
  buyerReference: buyerReferenceSchema.optional(),
  vatexCode: vatexCodeSchema.nullable().optional(),
});

export const generateFromTimeSchema = z.object({
  invoiceId: z.string().uuid(),
  projectId: z.string().uuid().optional(),
  grouping: z.enum(["person_rate", "task", "single"]),
  includeTaskList: z.boolean().default(false),
  // List each line's timesheet notes under its description.
  includeNotes: z.boolean().default(false),
  // Clear the draft's previously generated lines (releasing their time
  // back to the pool) and regenerate - the fix for a wrong grouping
  // choice. Manual fixed-amount lines are untouched.
  replace: z.boolean().default(false),
  fxRates: z
    .record(
      z.string().regex(/^[A-Z]{3}$/),
      z.object({
        rate: z.string().regex(/^\d+(\.\d+)?$/),
        source: z.enum(["ecb", "manual"]),
      }),
    )
    .optional(),
});

export const lineInputSchema = z.object({
  description: z.string().trim().min(1).max(MAX_LINE_DESCRIPTION),
  amountMajor: z
    .string()
    .trim()
    .max(MAX_AMOUNT_LENGTH)
    .regex(/^\d+(\.\d+)?$/, "Enter a plain amount like 1500 or 1500.00"),
  // UN/ECE Rec 20 unit code. Left out: C62 for a new line; on an edit the
  // stored code stays, unless the amount changes (then C62).
  unitCode: unitCodeSchema.optional(),
});

export const invoicesRouter = createTRPCRouter({
  list: permissionProcedure("invoices.view")
    .input(z.object({ search: searchSchema.optional() }).optional())
    .query(({ ctx, input }) =>
      listInvoices(getDb(), ctx.businessId, undefined, {
        search: input?.search,
      }),
    ),

  get: permissionProcedure("invoices.view")
    .input(z.object({ invoiceId: z.string().uuid() }))
    .query(async ({ ctx, input }) =>
      found(await getInvoice(getDb(), ctx.businessId, input.invoiceId)),
    ),

  // What MCP get_invoice_pdf_link signs into its link: the invoice must be
  // the caller's (NOT_FOUND otherwise), and markSent says whether fetching
  // a PDF that carries Factur-X may mark it sent as an e-invoice (#5583).
  pdfLinkGrant: permissionProcedure("invoices.view")
    .input(z.object({ invoiceId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const invoice = found(
        await getInvoice(getDb(), ctx.businessId, input.invoiceId),
      );
      return {
        invoiceNumber: invoice.number,
        markSent: mayRecordEinvoiceSent({
          permissions: ctx.permissions,
          impersonating: Boolean(ctx.impersonation),
          readOnlyKey: isReadOnlyCaller(ctx),
        }),
      };
    }),

  // The invoice as a Peppol BIS 3.0 UBL e-invoice (#5040): the XML, or the
  // list of what to fill in first (drafts, missing addresses, IDs...).
  // download: the caller hands the XML on (REST, MCP), so the invoice now
  // counts as sent as an e-invoice and can no longer be voided (#5042).
  // The invoice page leaves it out: it only checks what's missing.
  einvoice: permissionProcedure("invoices.view")
    .input(
      z.object({
        invoiceId: z.string().uuid(),
        download: z.boolean().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const result = found(
        await exportEinvoice(getDb(), ctx.businessId, input.invoiceId),
      );
      // Only a caller who could void the invoice may mark it sent (#5583):
      // anyone else who may read it just gets the XML.
      if (
        result.ok &&
        input.download &&
        mayRecordEinvoiceSent({
          permissions: ctx.permissions,
          impersonating: Boolean(ctx.impersonation),
          readOnlyKey: isReadOnlyCaller(ctx),
        })
      ) {
        await recordEinvoiceSent(getDb(), ctx.businessId, input.invoiceId);
      }
      return result;
    }),

  // An invoice's credit notes and what is left to credit per line (#5042).
  credits: permissionProcedure("invoices.view")
    .input(z.object({ invoiceId: z.string().uuid() }))
    .query(async ({ ctx, input }) =>
      found(await getInvoiceCredits(getDb(), ctx.businessId, input.invoiceId)),
    ),

  creditNotes: permissionProcedure("invoices.view").query(({ ctx }) =>
    listCreditNotes(getDb(), ctx.businessId),
  ),

  creditNote: permissionProcedure("invoices.view")
    .input(z.object({ creditNoteId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const note = await getCreditNote(getDb(), ctx.businessId, input.creditNoteId);
      if (!note) {
        throw new TRPCError({ code: "NOT_FOUND", message: "No such credit note" });
      }
      return note;
    }),

  // The credit note as a Peppol BIS 3.0 UBL CreditNote (#5042), or what
  // to fill in first - the same checks as the invoice export.
  creditNoteEinvoice: permissionProcedure("invoices.view")
    .input(z.object({ creditNoteId: z.string().uuid() }))
    .query(async ({ ctx, input }) => {
      const result = await exportCreditNoteEinvoice(
        getDb(),
        ctx.businessId,
        input.creditNoteId,
      );
      if (!result) {
        throw new TRPCError({ code: "NOT_FOUND", message: "No such credit note" });
      }
      return result;
    }),

  // Issues a credit note against a sent/overdue/paid invoice. Lines left
  // out credit everything that is left (a full credit). Same permission
  // as voiding: both close out an issued invoice.
  issueCreditNote: permissionProcedure("invoices.void")
    .input(creditNoteInputSchema)
    .mutation(async ({ ctx, input }) => {
      const invoice = found(
        await getInvoice(getDb(), ctx.businessId, input.invoiceId),
      );
      let lines: { invoiceLineId: string; amountMinor: number }[] | undefined;
      if (input.lines) {
        lines = [];
        for (const line of input.lines) {
          const amountMinor = majorToMinor(line.amountMajor, invoice.currency);
          if (amountMinor === null) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `"${line.amountMajor}" isn't an amount in ${invoice.currency}`,
            });
          }
          lines.push({ invoiceLineId: line.invoiceLineId, amountMinor });
        }
      }
      const result = await issueCreditNote(
        getDb(),
        ctx.businessId,
        ctx.session.user.id,
        { invoiceId: input.invoiceId, lines, reason: input.reason },
      );
      if (!result.ok) {
        throw new TRPCError({
          code:
            result.reason === "not_found"
              ? "NOT_FOUND"
              : result.reason === "not_creditable"
                ? "CONFLICT"
                : "BAD_REQUEST",
          message: result.message,
        });
      }
      return result.creditNote;
    }),

  createDraft: permissionProcedure("invoices.create")
    .input(draftInvoiceInputSchema)
    .mutation(async ({ ctx, input }) => {
      // The standard rate comes from tax_config only - the engine fails
      // loud when the treatment needs one and none is configured.
      const [businessRow] = await getDb()
        .select({ taxConfig: schema.business.taxConfig })
        .from(schema.business)
        .where(eq(schema.business.id, ctx.businessId));
      const taxConfig = (businessRow?.taxConfig ?? {}) as {
        standardRatePct?: string;
      };
      if (input.taxTreatment === "standard" && !taxConfig.standardRatePct) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Set your standard VAT rate in settings before creating a standard-rate invoice",
        });
      }
      return found(
        await createDraftInvoice(getDb(), ctx.businessId, {
          clientId: input.clientId,
          projectId: input.projectId ?? null,
          currency: input.currency,
          taxTreatment: input.taxTreatment,
          standardRatePercent: taxConfig.standardRatePct,
          issueDate: input.issueDate ?? null,
          dueDate: input.dueDate ?? null,
          periodStart: input.periodStart ?? null,
          periodEnd: input.periodEnd ?? null,
        }),
      );
    }),

  generateFromTime: permissionProcedure("invoices.edit")
    .input(generateFromTimeSchema)
    .mutation(({ ctx, input }) =>
      generateLinesFromUnbilledTime(getDb(), ctx.businessId, input),
    ),

  // Server-side ECB lookup (keyless, no CORS) for the generate flow. The
  // chosen rate is only ever applied via generateFromTime's fxRates input,
  // so what the user confirmed is exactly what is stored.
  fetchRate: permissionProcedure("invoices.view")
    .input(
      z.object({
        from: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),
        to: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/),
      }),
    )
    .query(({ input }) =>
      fetchEcbRate({ date: new Date(), from: input.from, to: input.to }),
    ),

  deleteLine: permissionProcedure("invoices.edit")
    .input(z.object({ lineId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) =>
      found(await deleteInvoiceLine(getDb(), ctx.businessId, input.lineId)),
    ),

  // Fixed-amount manual line - invoices are dual-purpose, not only
  // generated from time.
  addLine: permissionProcedure("invoices.edit")
    .input(lineInputSchema.extend({ invoiceId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const result = await addManualLine(getDb(), ctx.businessId, input);
      if (!result.ok) {
        throw new TRPCError({
          code: result.reason === "bad_amount" ? "BAD_REQUEST" : "NOT_FOUND",
          message:
            result.reason === "bad_amount"
              ? "That amount has more decimal places than the invoice currency allows"
              : "Only draft invoices can be edited",
        });
      }
      return result.invoice;
    }),

  // Edit an existing draft line's description and amount in place. Draft-only;
  // changing the amount drops any derived hours x rate breakdown on the line
  // (see updateInvoiceLine).
  updateLine: permissionProcedure("invoices.edit")
    .input(lineInputSchema.extend({ lineId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const result = await updateInvoiceLine(getDb(), ctx.businessId, input);
      if (!result.ok) {
        throw new TRPCError({
          code: result.reason === "bad_amount" ? "BAD_REQUEST" : "NOT_FOUND",
          message:
            result.reason === "bad_amount"
              ? "That amount has more decimal places than the invoice currency allows"
              : "Only draft invoices can be edited",
        });
      }
      return result.invoice;
    }),

  // Editable dated metadata on a draft: issue date (used and dated at issue
  // time), due date, billing period. Draft-only, so a null result means
  // there is no draft to edit.
  updateDetails: permissionProcedure("invoices.edit")
    .input(
      z
        .object({
          invoiceId: z.string().uuid(),
          ...detailsFields,
          ...invoiceEinvoiceFieldsSchema.shape,
        })
        .refine(periodInOrder, periodRule),
    )
    .mutation(async ({ ctx, input }) => {
      const updated = await updateInvoiceDetails(
        getDb(),
        ctx.businessId,
        input.invoiceId,
        {
          issueDate: input.issueDate,
          dueDate: input.dueDate,
          periodStart: input.periodStart,
          periodEnd: input.periodEnd,
          buyerReference: input.buyerReference,
          vatexCode: input.vatexCode,
        },
      );
      if (!updated) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Only draft invoices can be edited",
        });
      }
      return updated;
    }),

  // Free-text notes shown at the foot of the invoice. Draft-only, so a
  // null result means there is no draft to edit.
  setNotes: permissionProcedure("invoices.edit")
    .input(
      z.object({
        invoiceId: z.string().uuid(),
        notes: z.string().max(2000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const updated = await setInvoiceNotes(
        getDb(),
        ctx.businessId,
        input.invoiceId,
        input.notes,
      );
      if (!updated) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Only draft invoices can be edited",
        });
      }
      return updated;
    }),

  issue: permissionProcedure("invoices.issue")
    .input(z.object({ invoiceId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const result = await issueInvoice(getDb(), ctx.businessId, input.invoiceId);
      if (!result.ok) {
        if (result.reason === "missing_vat_numbers") {
          const parts = (result.missing ?? []).map((m) =>
            m === "business" ? "yours (in settings)" : "the client's (on their page)",
          );
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: `Reverse-charge invoices need both VAT numbers printed - add ${parts.join(" and ")}`,
          });
        }
        throw new TRPCError({ code: "NOT_FOUND", message: "No such invoice" });
      }
      return result.invoice;
    }),

  markPaid: permissionProcedure("invoices.markPaid")
    .input(z.object({ invoiceId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) =>
      found(await markInvoicePaid(getDb(), ctx.businessId, input.invoiceId)),
    ),

  // Voids a sent/overdue invoice (e.g. to re-issue a corrected copy). The
  // number is kept; only sent/overdue can be voided, so found() turns a
  // missing or wrong-status invoice into a clean NOT_FOUND.
  void: permissionProcedure("invoices.void")
    .input(
      z.object({
        invoiceId: z.string().uuid(),
        reason: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Name the reason when only the e-invoice / credit note rule stands
      // in the way, instead of the SQL guard's bare NOT_FOUND.
      const current = await getInvoice(getDb(), ctx.businessId, input.invoiceId);
      const blocked = current ? voidBlockedReason(current) : null;
      if (blocked && (current?.status === "sent" || current?.status === "overdue")) {
        throw new TRPCError({ code: "CONFLICT", message: blocked });
      }
      return found(
        await voidInvoice(
          getDb(),
          ctx.businessId,
          ctx.session.user.id,
          input.invoiceId,
          input.reason,
        ),
      );
    }),

  // Copies any invoice into a fresh editable draft (no number/status carried
  // over, lines detached from the source's time entries).
  duplicate: permissionProcedure("invoices.create")
    .input(z.object({ invoiceId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) =>
      found(await duplicateInvoice(getDb(), ctx.businessId, input.invoiceId)),
    ),

  // Deletes a draft (issued invoices are kept - void them instead). Releases
  // any linked time entries back to unbilled via the line cascade.
  delete: permissionProcedure("invoices.delete")
    .input(z.object({ invoiceId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const deleted = await deleteDraftInvoice(
        getDb(),
        ctx.businessId,
        input.invoiceId,
      );
      if (!deleted) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Only draft invoices can be deleted",
        });
      }
      return { ok: true as const };
    }),

  // Prefix of new credit note numbers (#5042). Issued numbers keep theirs.
  configureCreditNotePrefix: permissionProcedure("invoices.configure")
    .input(
      z.object({
        prefix: z
          .string()
          .trim()
          .regex(
            CREDIT_NOTE_PREFIX_PATTERN,
            "Use up to 10 letters, digits or - / _ .",
          ),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await getDb()
        .update(schema.business)
        .set({ creditNotePrefix: input.prefix, updatedAt: new Date() })
        .where(eq(schema.business.id, ctx.businessId));
      return { prefix: input.prefix };
    }),

  configureNextNumber: permissionProcedure("invoices.configure")
    .input(
      z.object({
        year: z.number().int().min(2000).max(2200),
        nextNumber: z.number().int(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const result = await configureNextInvoiceNumber(
        getDb(),
        ctx.businessId,
        input.year,
        input.nextNumber,
      );
      if (!result.ok) {
        throw new TRPCError({ code: "BAD_REQUEST", message: result.reason });
      }
      return result;
    }),
});
