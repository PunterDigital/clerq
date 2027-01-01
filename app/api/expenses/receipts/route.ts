import { getDb } from "@/db";
import { streamChunks } from "@/lib/chunk-stream";
import { MAX_ZIP_BYTES, MAX_ZIP_FILES } from "@/lib/zip-stream";
import { receiptsArchive } from "@/modules/expenses/receipts-archive";
import { getReceiptDataUrl, listExpenseReceipts } from "@/modules/expenses/service";
import { resolveDownloadAccess, tooManyDownloads } from "@/server/download-access";
import { recordExport } from "@/server/history";

// Download every expense receipt whose incurred date falls in [from, to) as
// a single zip - the "hand a month's invoices to the accountant" action.
// Mirrors the tenancy, suspension and permission gates of the tRPC expense
// procedures, resolved against the browser session because a file download
// has to be a plain GET.
//
// The business is derived from the caller's active membership, never from
// the request, so the archive can only ever contain the caller's own data.
//
// `from`/`to` arrive as full ISO timestamps computed by the client in the
// user's own timezone: receipts' incurred dates are stored as local
// midnights (see expense-form.tsx), so the month boundary has to be drawn
// where the user lives, not where the server runs.

// The zip is sent piece by piece, reading one receipt at a time (#7282), so a
// month with many receipts takes no more memory than one with a few.

// A year plus slack.
const MAX_RANGE_MS = 400 * 24 * 60 * 60 * 1000;

export async function GET(req: Request): Promise<Response> {
  const membership = await resolveDownloadAccess(req.headers, "expenses.view");
  if (membership instanceof Response) {
    return membership;
  }

  // Same rule as /api/export: no bulk copies of a user's documents while a
  // platform admin is viewing as them (#7259).
  if (membership.impersonating) {
    return new Response("Downloading receipts is off while viewing as another user", {
      status: 403,
    });
  }

  const url = new URL(req.url);
  const from = new Date(url.searchParams.get("from") ?? "");
  const to = new Date(url.searchParams.get("to") ?? "");
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    return new Response("Provide from and to as ISO dates", { status: 400 });
  }
  if (from.getTime() >= to.getTime()) {
    return new Response("from must be before to", { status: 400 });
  }
  if (to.getTime() - from.getTime() > MAX_RANGE_MS) {
    return new Response("Range too large - download at most a year at a time", {
      status: 400,
    });
  }

  const refused = tooManyDownloads("receipts", membership.userId);
  if (refused) return refused;

  const db = getDb();
  const { businessId } = membership;
  const rows = await listExpenseReceipts(db, businessId, {
    from,
    to,
  });
  if (rows.length === 0) {
    return new Response("No receipts in this period", { status: 404 });
  }

  const bytes = rows.reduce((sum, row) => sum + row.receiptLength, 0);
  if (rows.length > MAX_ZIP_FILES || bytes > MAX_ZIP_BYTES) {
    return new Response("Too many receipts for one download - choose a shorter period", {
      status: 413,
    });
  }
  await recordExport(
    req.headers,
    membership,
    `${rows.length} ${rows.length === 1 ? "receipt" : "receipts"} (ZIP)`,
  );
  const archive = receiptsArchive(rows, (id) => getReceiptDataUrl(db, businessId, id));

  // The dialog that calls this names the saved file after the chosen month;
  // this header is the fallback for anyone hitting the URL directly.
  const datePart = from.toISOString().slice(0, 10);
  return new Response(streamChunks(archive), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="expense-receipts-${datePart}.zip"`,
    },
  });
}
