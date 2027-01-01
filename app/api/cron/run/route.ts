import { createHash, timingSafeEqual } from "node:crypto";

import { getDb } from "@/db";
import { runCleanUp } from "@/jobs/clean-up";
import { runDueSchedules } from "@/modules/billing/recurring";
import { logAuthEvent } from "@/server/auth-log";
import { sendDueReport } from "@/server/telemetry/send";

// A token-guarded trigger for the recurring-invoice sweep, for deployments
// that want an external scheduler (system cron, a platform cron job) instead
// of - or alongside - the in-process ticker. It runs the exact same
// runDueSchedules the ticker does, so pointing both at it is harmless: the
// sweep is idempotent.
//
//   curl -fsS -X POST -H "Authorization: Bearer $CLERQ_CRON_TOKEN" \
//     https://your-instance/api/cron/run
//
// Disabled with a 404 until CLERQ_CRON_TOKEN is set, so it is never an open
// endpoint on a default install.

// Constant-time (#5584): hash both sides so the lengths always match.
function tokenMatches(header: string | null, token: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${token}`));
}

export async function POST(req: Request): Promise<Response> {
  const token = process.env.CLERQ_CRON_TOKEN;
  if (!token) {
    return new Response("Not found", { status: 404 });
  }
  if (!tokenMatches(req.headers.get("authorization"), token)) {
    logAuthEvent(req.headers, "cron_token", false);
    return new Response("Unauthorized", { status: 401 });
  }
  const summary = await runDueSchedules(getDb());
  // The invoices are done: a clean-up that fails is tried again next time.
  await runCleanUp(getDb()).catch((error) => console.error("[clean-up] failed", error));
  await sendDueReport(getDb()).catch((error) => console.error("[telemetry] failed", error));
  return Response.json(summary);
}
