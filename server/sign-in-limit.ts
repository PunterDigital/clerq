import { createHash, randomUUID } from "node:crypto";

import { eq, inArray, lt, sql } from "drizzle-orm";

import { schema, type Db } from "@/db";

// How often someone may try a password on one account (#7263). Better Auth
// limits sign-ins per IP address only, so an attacker with many addresses (or a
// proxy that passes on a made-up x-forwarded-for) had no limit at all.
//
// An account takes a burst of tries, and after that one more every minute. There
// is no lockout, so the wait is never longer than a minute. Every try is counted
// before the password is checked, in one statement, so tries sent at the same
// time can't slip past. An address without an account is counted the same way:
// the answer doesn't show who has one.
export const SIGN_IN_BURST = 10;
export const SIGN_IN_INTERVAL_SECONDS = 60;

// A browser that has signed in to the account before has its own count.
// Otherwise a stranger who keeps guessing would use up every try, and keep the
// account's owner out.
export const KNOWN_DEVICE_COOKIE = "known_device";
export const KNOWN_DEVICE_MAX_AGE = 60 * 60 * 24 * 180;

const { signInLimit } = schema;

// A hash, so the table never holds the addresses people type in.
export function accountKey(email: string): string {
  return createHash("sha256").update(email.toLowerCase()).digest("hex");
}

// The cookie's value names the account it was given for, so it can't be used to
// get extra tries on another one. Its signature is Better Auth's.
export function knownDeviceValue(email: string): string {
  return `${randomUUID()}.${accountKey(email)}`;
}

export function signInKey(email: string, knownDevice: unknown): string {
  const account = accountKey(email);
  return typeof knownDevice === "string" && knownDevice.endsWith(`.${account}`)
    ? `device:${knownDevice}`
    : `account:${account}`;
}

export type TryLimit = { burst: number; intervalSeconds: number };

const SIGN_IN_LIMIT: TryLimit = {
  burst: SIGN_IN_BURST,
  intervalSeconds: SIGN_IN_INTERVAL_SECONDS,
};

// Counts one try at a password.
export const takeSignInTry = (db: Db, key: string) => takeTry(db, key, SIGN_IN_LIMIT);

// Counts one try. Returns 0 when it may go ahead, or else the seconds to wait.
// The same table counts other things that go by account, each with its own key.
export async function takeTry(
  db: Db,
  key: string,
  { burst, intervalSeconds }: TryLimit,
): Promise<number> {
  const interval = sql`make_interval(secs => ${intervalSeconds})`;
  const window = sql`make_interval(secs => ${intervalSeconds * burst})`;
  // used_until moves one interval ahead with each try, and may be at most a
  // whole burst ahead of now.
  const next = sql`greatest(${signInLimit.usedUntil}, now()) + ${interval}`;
  const taken = await db
    .insert(signInLimit)
    .values({ key, usedUntil: sql`now() + ${interval}` })
    .onConflictDoUpdate({
      target: signInLimit.key,
      set: { usedUntil: next },
      setWhere: sql`${next} <= now() + ${window}`,
    })
    .returning({ key: signInLimit.key });
  if (taken.length > 0) {
    await removeExpired(db);
    return 0;
  }

  const [row] = await db
    .select({
      wait: sql<number>`ceil(extract(epoch from ${signInLimit.usedUntil} + ${interval} - ${window} - now()))::int`,
    })
    .from(signInLimit)
    .where(eq(signInLimit.key, key));
  return Math.max(1, row?.wait ?? 1);
}

// After a correct password the earlier mistakes no longer count.
export async function clearSignInTries(db: Db, key: string): Promise<void> {
  await db.delete(signInLimit).where(eq(signInLimit.key, key));
}

// A row in the past limits nothing. Rows another sign-in is using are skipped,
// so two clean-ups never wait for each other.
async function removeExpired(db: Db): Promise<void> {
  const expired = db
    .select({ key: signInLimit.key })
    .from(signInLimit)
    .where(lt(signInLimit.usedUntil, sql`now()`))
    .limit(100)
    .for("update", { skipLocked: true });
  await db.delete(signInLimit).where(inArray(signInLimit.key, expired));
}

// Which proxies may say where a request comes from. Better Auth uses this for
// its limits per IP address and for the address it stores with a session.
export function clientIpOptions(env: Record<string, string | undefined> = process.env) {
  const header = env.CLERQ_CLIENT_IP_HEADER?.trim();
  const proxies = (env.CLERQ_TRUSTED_PROXIES ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return {
    ...(header ? { ipAddressHeaders: [header.toLowerCase()] } : {}),
    ...(proxies.length > 0 ? { trustedProxies: proxies } : {}),
  };
}
