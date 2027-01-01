import type { Db } from "@/db";
import { removeOldEvents } from "@/modules/history/service";

// Removes what Clerq keeps for a limited time only. Runs with every sweep of
// the recurring invoices (the in-process timer or /api/cron/run); with nothing
// to remove it is one indexed lookup.
export async function runCleanUp(db: Db): Promise<void> {
  await removeOldEvents(db);
}
