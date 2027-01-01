import type { Db } from "@/db";
import { removeOldEvents } from "@/modules/history/service";
import { removeOldInstalls } from "@/server/telemetry/receive";

// Removes what Clerq keeps for a limited time only. Runs with every sweep of
// the recurring invoices (the in-process timer or /api/cron/run); with nothing
// to remove it is an indexed lookup per table.
export async function runCleanUp(db: Db): Promise<void> {
  await removeOldEvents(db);
  await removeOldInstalls(db);
}
