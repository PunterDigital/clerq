import type { Db } from "@/db";
import { removeOldEvents } from "@/modules/history/service";
import { removeUnusedApps } from "@/server/mcp/connections";
import { removeOldInstalls } from "@/server/telemetry/receive";

// Removes what Clerq keeps for a limited time only. Runs with every sweep of
// the recurring invoices (the in-process timer or /api/cron/run); with nothing
// to remove it is a small lookup per table.
export async function runCleanUp(db: Db): Promise<void> {
  await removeOldEvents(db);
  await removeOldInstalls(db);
  await removeUnusedApps(db);
}
