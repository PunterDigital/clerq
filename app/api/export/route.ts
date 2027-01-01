import { getDb } from "@/db";
import { streamChunks } from "@/lib/chunk-stream";
import { exportChunks, exportedBusinessName } from "@/modules/export/service";
import { resolveDownloadAccess, tooManyDownloads } from "@/server/download-access";
import { recordExport } from "@/server/history";

// Download the caller's entire business as one portable JSON file - the
// user-facing "export everything" action. It mirrors the tenancy and
// permission gates of the tRPC dataExport.everything procedure, resolved here
// against the browser session so the settings page can link straight to it.
//
// The business is derived from the caller's active membership, never from the
// request, so the file can only ever contain the caller's own data.

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "business";
}

export async function GET(req: Request): Promise<Response> {
  // Session, suspensions (account and business) and data.export: the same
  // gates as dataExport.everything.
  const membership = await resolveDownloadAccess(req.headers, "data.export");
  if (membership instanceof Response) {
    return membership;
  }

  // Same rule as dataExport.everything: no copies of a user's data while a
  // platform admin is viewing as them.
  if (membership.impersonating) {
    return new Response("Data export is off while viewing as another user", {
      status: 403,
    });
  }

  const refused = tooManyDownloads("export", membership.userId);
  if (refused) return refused;

  const db = getDb();
  const { businessId } = membership;
  const exportedAt = new Date();
  const businessName = await exportedBusinessName(db, businessId);
  const datePart = exportedAt.toISOString().slice(0, 10); // YYYY-MM-DD
  const filename = `clerq-export-${slugify(businessName ?? "business")}-${datePart}.json`;

  await recordExport(req.headers, membership, "all data (JSON)");

  // Sent piece by piece: the receipts in it can add up to gigabytes (#7282).
  return new Response(streamChunks(exportChunks(db, businessId, { exportedAt })), {
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
