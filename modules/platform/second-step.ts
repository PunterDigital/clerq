import { and, eq, exists, isNotNull } from "drizzle-orm";

import { schema, type Db } from "@/db";

// The second step at sign-in (#7838). Anyone can turn it on; a platform admin
// must have it, and gets until platform_admin.second_step_due_at to do so.
export type AdminAccess =
  | { status: "open" }
  | { status: "due"; dueAt: Date }
  | { status: "closed" };

// What a platform admin may do at this moment, or null for everyone else.
export async function getAdminAccess(
  db: Db,
  userId: string,
  now: Date = new Date(),
): Promise<AdminAccess | null> {
  const { account, platformAdmin, user } = schema;
  const [row] = await db
    .select({
      dueAt: platformAdmin.secondStepDueAt,
      secondStep: user.twoFactorEnabled,
      // Someone who only signs in with Google has no password for Clerq to put
      // a second step behind: that is up to their Google account.
      hasPassword: exists(
        db
          .select({ id: account.id })
          .from(account)
          .where(and(eq(account.userId, platformAdmin.userId), isNotNull(account.password))),
      ).mapWith(Boolean),
    })
    .from(platformAdmin)
    .innerJoin(user, eq(user.id, platformAdmin.userId))
    .where(eq(platformAdmin.userId, userId));
  if (!row) return null;
  if (row.secondStep || !row.hasPassword) return { status: "open" };
  return row.dueAt > now ? { status: "due", dueAt: row.dueAt } : { status: "closed" };
}
