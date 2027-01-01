import { getDb } from "@/db";
import { resolveDownloadAccess } from "@/server/download-access";
import { creditNotePdf } from "@/server/pdf/documents";

// GET /api/credit-notes/:creditNoteId/pdf - the "Download PDF" button on a
// credit note (#5042), for the signed-in user's business. PDF/A-3b like
// the invoice PDFs, with Factur-X (type 381) attached when the credit note
// can be exported as an e-invoice.
export async function GET(
  req: Request,
  { params }: { params: Promise<{ creditNoteId: string }> },
) {
  const { creditNoteId } = await params;
  // The same gates as invoices.creditNote (#5583).
  const access = await resolveDownloadAccess(req.headers, "invoices.view");
  if (access instanceof Response) {
    return access;
  }
  const db = getDb();
  // Not a uuid: no such credit note (Postgres would refuse the cast).
  if (!/^[0-9a-f-]{36}$/i.test(creditNoteId)) {
    return new Response("Not found", { status: 404 });
  }
  const pdf = await creditNotePdf(db, access.businessId, creditNoteId);
  if (!pdf) {
    return new Response("Not found", { status: 404 });
  }
  return new Response(new Uint8Array(pdf.bytes), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${pdf.filename}"`,
    },
  });
}
