import { eq } from "drizzle-orm";

import { getDb, schema, type Db } from "@/db";
import { isEmailVerificationRequired } from "@/lib/mail-config";
import {
  getActiveImpersonation,
  type ActiveImpersonation,
} from "@/modules/platform/impersonation";
import { getUserSuspension, isPlatformAdmin } from "@/modules/platform/service";
import { getAuth, type Session } from "@/server/auth";

// The session the app acts on. Normally the Better Auth session as-is; while
// a platform admin is impersonating (modules/platform/impersonation.ts) the
// user is swapped for the target and `impersonation` says so. `session` (the
// Better Auth session row) always stays the admin's own.
export type AppSession = Session & { impersonation?: ActiveImpersonation };

// Every server-side read of "who is signed in" goes through here, never
// getAuth().api.getSession directly, so impersonation applies everywhere:
// pages, the tRPC context, and the download routes.
export async function getEffectiveSession(headers: Headers): Promise<AppSession | null> {
  const session = (await getAuth().api.getSession({ headers })) as Session | null;
  return session && hasConfirmedEmail(session) ? applyImpersonation(getDb(), session) : null;
}

// With email verification on (#7204), someone who was signed in before that and
// never confirmed their address counts as signed out. Signing in again sends
// them the mail. API keys and connected AI apps don't come through here, so
// what someone set up earlier keeps running.
export function hasConfirmedEmail(session: Session): boolean {
  return session.user.emailVerified || !isEmailVerificationRequired();
}

// Split from getEffectiveSession so it can be tested without Better Auth.
export async function applyImpersonation(
  db: Db,
  session: Session,
  now: Date = new Date(),
): Promise<AppSession> {
  const impersonation = await getActiveImpersonation(db, session.session.id, now);
  if (!impersonation || impersonation.adminUserId !== session.user.id) {
    return session;
  }
  // Viewing as someone needs the admin role on every request, not only at the
  // start: from here on every check sees the target, not the admin (#7259).
  const [stillAdmin, suspension] = await Promise.all([
    isPlatformAdmin(db, impersonation.adminUserId),
    getUserSuspension(db, impersonation.adminUserId),
  ]);
  if (!stillAdmin || suspension) return session;
  const [target] = await db
    .select()
    .from(schema.user)
    .where(eq(schema.user.id, impersonation.targetUserId));
  if (!target) return session;
  return { ...session, user: { ...session.user, ...target }, impersonation };
}
