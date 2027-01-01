import { getDb } from "@/db";
import { recordEinvoiceSent } from "@/modules/billing/credit-notes";
import { getBusinessSuspension } from "@/modules/platform/service";
import {
  mayRecordEinvoiceSent,
  resolveDownloadAccess,
} from "@/server/download-access";
import { verifyInvoicePdfToken } from "@/server/mcp/pdf-link";
import { invoicePdf } from "@/server/pdf/documents";

// Resolve the business this request may read, by either auth path:
//   - a browser session cookie (the download button in the web app), or
//   - a short-lived signed token minted by the MCP `get_invoice_pdf_link`
//     tool, scoped to one invoice in one business.
// Returns the businessId to scope by and whether this download may mark the
// invoice sent as an e-invoice (#5583), or a Response to short-circuit with.
async function resolveAccess(
  req: Request,
  invoiceId: string,
): Promise<{ businessId: string; markSent: boolean } | Response> {
  const token = new URL(req.url).searchParams.get("token");
  if (token) {
    const payload = verifyInvoicePdfToken(token);
    // A token is bound to one invoice: reject it on any other URL so a leaked
    // link can never be repointed at a different invoice.
    if (!payload || payload.invoiceId !== invoiceId) {
      return new Response("Invalid or expired link", { status: 401 });
    }
    if (await getBusinessSuspension(getDb(), payload.businessId)) {
      return new Response("This business has been suspended", { status: 403 });
    }
    return { businessId: payload.businessId, markSent: payload.markSent === true };
  }

  // The browser session: the same gates as invoices.get.
  const access = await resolveDownloadAccess(req.headers, "invoices.view");
  if (access instanceof Response) {
    return access;
  }
  return {
    businessId: access.businessId,
    markSent: mayRecordEinvoiceSent({ ...access, readOnlyKey: false }),
  };
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ invoiceId: string }> },
) {
  const { invoiceId } = await params;
  const resolved = await resolveAccess(req, invoiceId);
  if (resolved instanceof Response) {
    return resolved;
  }
  const { businessId, markSent } = resolved;

  const db = getDb();
  const pdf = await invoicePdf(db, businessId, invoiceId);
  if (!pdf) {
    return new Response("Not found", { status: 404 });
  }
  if (pdf.isEinvoice && markSent) {
    // A PDF carrying Factur-X is an e-invoice once it leaves (#5042), when
    // the caller could void the invoice (#5583).
    await recordEinvoiceSent(db, businessId, invoiceId);
  }
  // attachment, not inline: the button says download, and some browser
  // PDF-viewer configurations render an inline response as a blank tab.
  return new Response(new Uint8Array(pdf.bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${pdf.filename}"`,
    },
  });
}
