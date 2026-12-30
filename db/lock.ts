import { sql } from "drizzle-orm";

import type { Db } from "@/db";

// Until the transaction ends, only one caller at a time holds the lock for this
// thing in this business. For "count, then insert" limits: without it, two
// requests at the same moment would both see room for one more.
export async function lockForBusiness(
  tx: Db,
  thing: string,
  businessId: string,
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`${thing}:${businessId}`}, 0))`,
  );
}
