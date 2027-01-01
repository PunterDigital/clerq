import { getIp } from "better-auth/api";

import { getDb, type Db } from "@/db";
import {
  recordEvent,
  type AccountAction,
  type Actor,
  type NewEvent,
  type BusinessAction,
  type PlatformAction,
} from "@/modules/history/service";
import { clientIpOptions } from "@/server/sign-in-limit";

// Writing the history (#7250) from a request: who, and from which address. The
// address is found the way Better Auth finds it for its sign-in limits.

export function actorFrom(headers: Headers, userId: string): Actor {
  return { userId, ipAddress: getIp(headers, { advanced: { ipAddress: clientIpOptions() } }) };
}

type Caller = { headers: Headers; session: { user: { id: string } } };

// Runs a change in a transaction together with its rows in the history. When
// the change throws (a refusal included), neither happens.
export async function withHistory<T>(
  ctx: Caller & { businessId: string },
  change: (
    tx: Db,
    record: (action: BusinessAction, event?: NewEvent) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const actor = actorFrom(ctx.headers, ctx.session.user.id);
  return getDb().transaction((tx) =>
    change(tx, (action, event) =>
      recordEvent(tx, actor, { businessId: ctx.businessId, action }, event),
    ),
  );
}

export async function withPlatformHistory<T>(
  ctx: Caller,
  change: (
    tx: Db,
    record: (action: PlatformAction, event?: NewEvent) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const actor = actorFrom(ctx.headers, ctx.session.user.id);
  return getDb().transaction((tx) =>
    change(tx, (action, event) => recordEvent(tx, actor, { businessId: null, action }, event)),
  );
}

// The same for someone's own account (#8761).
export async function withPersonHistory<T>(
  ctx: Caller,
  change: (
    tx: Db,
    record: (action: AccountAction, event?: NewEvent) => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const actor = actorFrom(ctx.headers, ctx.session.user.id);
  return getDb().transaction((tx) =>
    change(tx, (action, event) =>
      recordEvent(
        tx,
        actor,
        { businessId: null, action },
        { ...event, targetUserId: actor.userId },
      ),
    ),
  );
}

// A download that is about to start.
export async function recordExport(
  headers: Headers,
  caller: { businessId: string; userId: string },
  what: string,
): Promise<void> {
  await recordEvent(
    getDb(),
    actorFrom(headers, caller.userId),
    { businessId: caller.businessId, action: "data.exported" },
    { target: what },
  );
}
