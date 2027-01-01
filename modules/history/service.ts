// The history of who changed roles, bank details and API keys, and who exported
// data (#7250). Every row is written in the transaction of the change it
// describes, so there is no change without a row and no row without a change.
// Nothing here edits a row; they go once they are two years old.

import { aliasedTable, count, desc, eq, isNull, lt } from "drizzle-orm";

import { schema, type Db } from "@/db";

export const ACTIONS = [
  // In a business, shown to its owners.
  "member.joined",
  "member.removed",
  "member.role_changed",
  "member.permission_changed",
  "invitation.sent",
  "invitation.link_renewed",
  "invitation.revoked",
  "role.created",
  "role.changed",
  "role.deleted",
  "bank.iban_changed",
  "bank.bic_changed",
  "api_key.created",
  "api_key.revoked",
  "data.exported",
  // By platform admins, shown to platform admins only.
  "platform.admin_granted",
  "platform.admin_revoked",
  "platform.user_suspended",
  "platform.user_reactivated",
  "platform.business_suspended",
  "platform.business_reactivated",
] as const;
export type Action = (typeof ACTIONS)[number];
export type PlatformAction = Extract<Action, `platform.${string}`>;

export type NewEvent = {
  targetUserId?: string;
  target?: string;
  oldValue?: string | null;
  newValue?: string | null;
};

export type Actor = { userId: string; ipAddress: string | null };

export async function recordEvent(
  db: Db,
  actor: Actor,
  where:
    | { businessId: string; action: Exclude<Action, PlatformAction> }
    | { businessId: null; action: PlatformAction },
  event: NewEvent = {},
): Promise<void> {
  await db.insert(schema.securityEvent).values({
    ...where,
    ...event,
    actorUserId: actor.userId,
    ipAddress: actor.ipAddress,
  });
}

// What the history keeps of an IBAN or BIC.
export function lastFour(value: string | null): string | null {
  return value ? `...${value.slice(-4)}` : null;
}

const KEEP_YEARS = 2;

export async function removeOldEvents(db: Db, now: Date = new Date()): Promise<void> {
  const oldest = new Date(now);
  oldest.setUTCFullYear(oldest.getUTCFullYear() - KEEP_YEARS);
  await db.delete(schema.securityEvent).where(lt(schema.securityEvent.createdAt, oldest));
}

export type HistoryItem = {
  id: string;
  at: Date;
  who: string;
  what: string;
  ipAddress: string | null;
};

// Newest first. businessId null gives the platform admins' own history.
export async function listEvents(
  db: Db,
  businessId: string | null,
  query: { page: number; pageSize: number },
): Promise<{ items: HistoryItem[]; total: number }> {
  const event = schema.securityEvent;
  const actor = aliasedTable(schema.user, "actor");
  const subject = aliasedTable(schema.user, "subject");
  const scope = businessId === null ? isNull(event.businessId) : eq(event.businessId, businessId);

  const rows = await db
    .select({
      id: event.id,
      at: event.createdAt,
      action: event.action,
      target: event.target,
      oldValue: event.oldValue,
      newValue: event.newValue,
      ipAddress: event.ipAddress,
      actorName: actor.name,
      actorEmail: actor.email,
      subjectName: subject.name,
      subjectEmail: subject.email,
    })
    .from(event)
    .leftJoin(actor, eq(event.actorUserId, actor.id))
    .leftJoin(subject, eq(event.targetUserId, subject.id))
    .where(scope)
    .orderBy(desc(event.seq))
    .limit(query.pageSize)
    .offset((query.page - 1) * query.pageSize);
  const [{ total }] = await db.select({ total: count() }).from(event).where(scope);

  return {
    total,
    items: rows.map((row) => ({
      id: row.id,
      at: row.at,
      who: person(row.actorName, row.actorEmail),
      what: describe({ ...row, subject: person(row.subjectName, row.subjectEmail) }),
      ipAddress: row.ipAddress,
    })),
  };
}

// Two people can share a name, so the address is always there too.
function person(name: string | null, email: string | null): string {
  if (!email) return "a deleted account";
  return name && name !== email ? `${name} (${email})` : email;
}

type Described = {
  action: string;
  subject: string;
  target: string | null;
  oldValue: string | null;
  newValue: string | null;
};

// The sentence after the person's name.
function describe({ action, subject, target, oldValue, newValue }: Described): string {
  const change = `from ${oldValue ?? "nothing"} to ${newValue ?? "nothing"}`;
  const reason = newValue ? `: ${newValue}` : "";
  const sentences: Record<Action, string> = {
    "member.joined": `joined the team as ${newValue}`,
    "member.removed": `removed ${subject}, who was ${oldValue}`,
    "member.role_changed": `changed the role of ${subject} ${change}`,
    "member.permission_changed": `changed "${target}" for ${subject} ${change}`,
    "invitation.sent": `invited ${target} as ${newValue}`,
    "invitation.link_renewed": `made a new link for the invitation of ${target}`,
    "invitation.revoked": `withdrew the invitation of ${target}`,
    "role.created": `made the role ${target} with: ${newValue || "no permissions"}`,
    "role.changed": `changed the role ${target}. Before: ${oldValue}. Now: ${newValue}`,
    "role.deleted": `deleted the role ${target}`,
    "bank.iban_changed": `changed the IBAN ${change}`,
    "bank.bic_changed": `changed the BIC ${change}`,
    "api_key.created": `made the API key ${target} (${newValue})`,
    "api_key.revoked": `turned off the API key ${target}`,
    "data.exported": `downloaded ${target}`,
    "platform.admin_granted": `made ${subject} a platform admin`,
    "platform.admin_revoked": `removed ${subject} as a platform admin`,
    "platform.user_suspended": `suspended ${subject}${reason}`,
    "platform.user_reactivated": `lifted the suspension of ${subject}`,
    "platform.business_suspended": `suspended the business ${target}${reason}`,
    "platform.business_reactivated": `lifted the suspension of the business ${target}`,
  };
  return action in sentences ? sentences[action as Action] : action;
}
