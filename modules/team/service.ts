import { createHash, randomBytes } from "node:crypto";

import { and, asc, eq, getTableColumns, inArray } from "drizzle-orm";
import { z } from "zod";

import type { Db } from "@/db";
import { schema } from "@/db";
import {
  assignableRoles,
  holdsAll,
  ROLE_META,
  ROLES,
  sanitizePermissions,
  type Permission,
  type PermissionEffect,
  type Role,
  type StoredRole,
} from "@/modules/authz";

import { loadMemberPermissions } from "./member-permissions";

// Team membership and invitations. Every query is scoped by businessId (the
// tenancy boundary), except invitation lookup by token - the token is itself
// the unguessable secret that authorises the accept.

const INVITE_TTL_DAYS = 7;

export const roleSchema = z.enum(ROLES);

export const inviteInputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(320),
  // A predefined role key or a custom role id; resolved by the router.
  role: z.string().trim().min(1).default("member"),
});

// What the router passes to inviteMember once it has resolved the wire role
// into a stored role plus (for custom roles) the business_role id.
export type ResolvedRole = { role: StoredRole; businessRoleId: string | null };

export type InviteInput = z.infer<typeof inviteInputSchema>;

// Current members with their user details, oldest first (the founder leads).
export async function listMembers(db: Db, businessId: string) {
  return db
    .select({
      businessMemberId: schema.businessMember.id,
      userId: schema.businessMember.userId,
      role: schema.businessMember.role,
      businessRoleId: schema.businessMember.businessRoleId,
      joinedAt: schema.businessMember.createdAt,
      name: schema.user.name,
      email: schema.user.email,
    })
    .from(schema.businessMember)
    .innerJoin(schema.user, eq(schema.businessMember.userId, schema.user.id))
    .where(eq(schema.businessMember.businessId, businessId))
    .orderBy(asc(schema.businessMember.createdAt));
}

// Custom roles defined by the business, oldest first.
export async function listCustomRoles(db: Db, businessId: string) {
  const rows = await db
    .select({
      id: schema.businessRole.id,
      name: schema.businessRole.name,
      permissions: schema.businessRole.permissions,
    })
    .from(schema.businessRole)
    .where(eq(schema.businessRole.businessId, businessId))
    .orderBy(asc(schema.businessRole.createdAt));
  // Sanitise on read so a retired permission never surfaces as granted.
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    permissions: sanitizePermissions((r.permissions as string[]) ?? []),
  }));
}

export async function getCustomRole(
  db: Db,
  businessId: string,
  roleId: string,
) {
  const [row] = await db
    .select({
      id: schema.businessRole.id,
      name: schema.businessRole.name,
      permissions: schema.businessRole.permissions,
    })
    .from(schema.businessRole)
    .where(
      and(
        eq(schema.businessRole.businessId, businessId),
        eq(schema.businessRole.id, roleId),
      ),
    );
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    permissions: sanitizePermissions((row.permissions as string[]) ?? []),
  };
}

// What a stored role is called, and what one member's role is called now.
export function storedRoleName(role: StoredRole, customRoleName: string | null): string {
  return role === "custom" ? (customRoleName ?? "a custom role") : ROLE_META[role].label;
}

export async function getMemberRoleName(
  db: Db,
  businessId: string,
  userId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ role: schema.businessMember.role, customRoleName: schema.businessRole.name })
    .from(schema.businessMember)
    .leftJoin(
      schema.businessRole,
      eq(schema.businessMember.businessRoleId, schema.businessRole.id),
    )
    .where(
      and(
        eq(schema.businessMember.businessId, businessId),
        eq(schema.businessMember.userId, userId),
      ),
    );
  return row ? storedRoleName(row.role, row.customRoleName) : null;
}

type CustomRoleResult =
  | { ok: true; id: string }
  | { ok: false; reason: "duplicate_name" | "not_found" | "in_use" };

export async function createCustomRole(
  db: Db,
  businessId: string,
  name: string,
  permissions: Permission[],
): Promise<CustomRoleResult> {
  // The unique (business_id, name) index is the source of truth for dupes.
  const existing = await db
    .select({ id: schema.businessRole.id })
    .from(schema.businessRole)
    .where(
      and(
        eq(schema.businessRole.businessId, businessId),
        eq(schema.businessRole.name, name),
      ),
    );
  if (existing.length > 0) return { ok: false, reason: "duplicate_name" };

  const [created] = await db
    .insert(schema.businessRole)
    .values({ businessId, name, permissions: sanitizePermissions(permissions) })
    .returning({ id: schema.businessRole.id });
  return { ok: true, id: created.id };
}

export async function updateCustomRole(
  db: Db,
  businessId: string,
  roleId: string,
  name: string,
  permissions: Permission[],
): Promise<CustomRoleResult> {
  return db.transaction(async (tx) => {
    const [role] = await tx
      .select({ id: schema.businessRole.id })
      .from(schema.businessRole)
      .where(
        and(
          eq(schema.businessRole.businessId, businessId),
          eq(schema.businessRole.id, roleId),
        ),
      );
    if (!role) return { ok: false, reason: "not_found" };

    const clash = await tx
      .select({ id: schema.businessRole.id })
      .from(schema.businessRole)
      .where(
        and(
          eq(schema.businessRole.businessId, businessId),
          eq(schema.businessRole.name, name),
        ),
      );
    if (clash.some((r) => r.id !== roleId)) {
      return { ok: false, reason: "duplicate_name" };
    }

    await tx
      .update(schema.businessRole)
      .set({
        name,
        permissions: sanitizePermissions(permissions),
        updatedAt: new Date(),
      })
      .where(eq(schema.businessRole.id, roleId));
    await revokeUnbackedInvitations(tx, businessId);
    return { ok: true, id: roleId };
  });
}

export async function deleteCustomRole(
  db: Db,
  businessId: string,
  roleId: string,
): Promise<CustomRoleResult> {
  return db.transaction(async (tx) => {
    const [role] = await tx
      .select({ id: schema.businessRole.id })
      .from(schema.businessRole)
      .where(
        and(
          eq(schema.businessRole.businessId, businessId),
          eq(schema.businessRole.id, roleId),
        ),
      );
    if (!role) return { ok: false, reason: "not_found" };

    // A role still held by someone can't be deleted - reassign those members
    // first, so nobody is silently left without permissions.
    const inUse = await tx
      .select({ id: schema.businessMember.id })
      .from(schema.businessMember)
      .where(eq(schema.businessMember.businessRoleId, roleId));
    if (inUse.length > 0) return { ok: false, reason: "in_use" };

    await tx
      .delete(schema.businessRole)
      .where(eq(schema.businessRole.id, roleId));
    return { ok: true, id: roleId };
  });
}

// Every per-member permission override for the business, for the management
// UI. Scoped by businessId (the tenancy boundary).
export async function listMemberOverrides(db: Db, businessId: string) {
  return db
    .select({
      businessMemberId: schema.businessMemberPermission.businessMemberId,
      permission: schema.businessMemberPermission.permission,
      effect: schema.businessMemberPermission.effect,
    })
    .from(schema.businessMemberPermission)
    .where(eq(schema.businessMemberPermission.businessId, businessId));
}

// An invitation's token is the credential for joining with its role. Only its
// hash is stored, so the link can be shown when it is made and never again.
export function hashInvitationToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newInvitationLink() {
  const token = randomBytes(24).toString("base64url");
  return {
    token,
    stored: {
      tokenHash: hashInvitationToken(token),
      expiresAt: new Date(Date.now() + INVITE_TTL_DAYS * 24 * 3600 * 1000),
    },
  };
}

// Every invitation column but that hash, which is no use to anyone.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
const { tokenHash: _tokenHash, ...columnsWithoutToken } = getTableColumns(
  schema.businessInvitation,
);
export const invitationColumns = columnsWithoutToken;

// Pending invitations for the business, oldest first.
export async function listPendingInvitations(db: Db, businessId: string) {
  return db
    .select(invitationColumns)
    .from(schema.businessInvitation)
    .where(
      and(
        eq(schema.businessInvitation.businessId, businessId),
        eq(schema.businessInvitation.status, "pending"),
      ),
    )
    .orderBy(asc(schema.businessInvitation.createdAt));
}

export type PendingInvitation = Awaited<ReturnType<typeof listPendingInvitations>>[number];

export async function getPendingInvitation(
  db: Db,
  businessId: string,
  invitationId: string,
): Promise<PendingInvitation | null> {
  const pending = await listPendingInvitations(db, businessId);
  return pending.find((invitation) => invitation.id === invitationId) ?? null;
}

// A new link for a pending invitation, valid for the full time again. The old
// link stops working. The caller checks that the viewer could hand out the
// role, or a manager could take an admin's invitation and join with it (#7195).
export async function renewInvitationLink(
  db: Db,
  businessId: string,
  invitationId: string,
): Promise<{ token: string; expiresAt: Date } | null> {
  const { token, stored } = newInvitationLink();
  const [updated] = await db
    .update(schema.businessInvitation)
    .set({ ...stored, updatedAt: new Date() })
    .where(
      and(
        eq(schema.businessInvitation.businessId, businessId),
        eq(schema.businessInvitation.id, invitationId),
        eq(schema.businessInvitation.status, "pending"),
      ),
    )
    .returning({ expiresAt: schema.businessInvitation.expiresAt });
  return updated ? { token, expiresAt: updated.expiresAt } : null;
}

type InviteResult =
  | { ok: true; invitation: PendingInvitation & { token: string } }
  | { ok: false; reason: "already_member" | "already_invited" };

export async function inviteMember(
  db: Db,
  businessId: string,
  invitedByUserId: string,
  input: { email: string; role: StoredRole; businessRoleId?: string | null },
): Promise<InviteResult> {
  const email = input.email.trim().toLowerCase();

  // Already on the team? (case-insensitive email match against members)
  const members = await db
    .select({ email: schema.user.email })
    .from(schema.businessMember)
    .innerJoin(schema.user, eq(schema.businessMember.userId, schema.user.id))
    .where(eq(schema.businessMember.businessId, businessId));
  if (members.some((m) => m.email.trim().toLowerCase() === email)) {
    return { ok: false, reason: "already_member" };
  }

  // One live invite per email - revoke the old one first to re-invite.
  const pending = await listPendingInvitations(db, businessId);
  if (pending.some((p) => p.email === email)) {
    return { ok: false, reason: "already_invited" };
  }

  const { token, stored } = newInvitationLink();
  const [invitation] = await db
    .insert(schema.businessInvitation)
    .values({
      businessId,
      email,
      role: input.role,
      businessRoleId: input.businessRoleId ?? null,
      invitedByUserId,
      ...stored,
    })
    .returning(invitationColumns);
  return { ok: true, invitation: { ...invitation, token } };
}

export async function revokeInvitation(
  db: Db,
  businessId: string,
  invitationId: string,
) {
  const [updated] = await db
    .update(schema.businessInvitation)
    .set({ status: "revoked", updatedAt: new Date() })
    .where(
      and(
        eq(schema.businessInvitation.businessId, businessId),
        eq(schema.businessInvitation.id, invitationId),
        eq(schema.businessInvitation.status, "pending"),
      ),
    )
    .returning(invitationColumns);
  return updated ?? null;
}

type InvitationGrant = {
  invitedByUserId: string;
  role: StoredRole;
  businessRoleId: string | null;
};

// Whether the person who sent an invitation could still send it today: they are
// on the team, may invite, and may hand out its role (the rule `team.invite`
// enforces). An invitation is only as good as the person behind it: without
// this, someone who saw their removal coming could keep a link to come back
// with (#7236). `lock` holds their membership row, so a removal that runs at the
// same moment is either seen here or waits.
async function inviterStandsBehind(
  db: Db,
  businessId: string,
  invitation: InvitationGrant,
  { lock = false } = {},
): Promise<boolean> {
  const query = db
    .select({
      id: schema.businessMember.id,
      role: schema.businessMember.role,
      businessRoleId: schema.businessMember.businessRoleId,
    })
    .from(schema.businessMember)
    .where(
      and(
        eq(schema.businessMember.businessId, businessId),
        eq(schema.businessMember.userId, invitation.invitedByUserId),
      ),
    );
  const [inviter] = lock ? await query.for("update") : await query;
  if (!inviter) return false;
  if (inviter.role === "owner") return true;

  const { permissions } = await loadMemberPermissions(db, inviter);
  if (!permissions.has("team.invite")) return false;
  if (invitation.role !== "custom") {
    return assignableRoles(inviter.role, permissions).includes(invitation.role);
  }
  if (!invitation.businessRoleId) return false;
  const customRole = await getCustomRole(db, businessId, invitation.businessRoleId);
  return customRole !== null && holdsAll(permissions, customRole.permissions);
}

// Revokes the pending invitations nobody stands behind any more. Runs inside
// every change that can take someone's right to invite away (removal, role,
// permission override, an edited custom role), so the pending list stays true
// and an invitation doesn't come back to life when they get the right again.
async function revokeUnbackedInvitations(db: Db, businessId: string): Promise<void> {
  const pending = await listPendingInvitations(db, businessId);
  const unbacked: string[] = [];
  for (const invitation of pending) {
    if (!(await inviterStandsBehind(db, businessId, invitation))) {
      unbacked.push(invitation.id);
    }
  }
  if (unbacked.length === 0) return;
  await db
    .update(schema.businessInvitation)
    .set({ status: "revoked", updatedAt: new Date() })
    .where(
      and(
        eq(schema.businessInvitation.businessId, businessId),
        eq(schema.businessInvitation.status, "pending"),
        inArray(schema.businessInvitation.id, unbacked),
      ),
    );
}

// Token lookup for the accept screen. Unscoped by business on purpose: the
// token is the credential. Returns just enough to render the invite, plus a
// computed validity so the page can branch without re-deriving the rules.
export async function getInvitationPreview(db: Db, token: string) {
  const [found] = await db
    .select({
      email: schema.businessInvitation.email,
      role: schema.businessInvitation.role,
      status: schema.businessInvitation.status,
      expiresAt: schema.businessInvitation.expiresAt,
      businessName: schema.business.name,
      businessId: schema.businessInvitation.businessId,
      businessRoleId: schema.businessInvitation.businessRoleId,
      invitedByUserId: schema.businessInvitation.invitedByUserId,
    })
    .from(schema.businessInvitation)
    .innerJoin(
      schema.business,
      eq(schema.businessInvitation.businessId, schema.business.id),
    )
    .where(eq(schema.businessInvitation.tokenHash, hashInvitationToken(token)));
  if (!found) return null;
  const { businessId, businessRoleId, invitedByUserId, ...row } = found;
  if (row.status !== "pending" || row.expiresAt <= new Date()) {
    return { ...row, valid: false };
  }
  // Same rule as accepting: shown as revoked, which is what it amounts to.
  const backed = await inviterStandsBehind(db, businessId, {
    invitedByUserId,
    role: row.role,
    businessRoleId,
  });
  return backed
    ? { ...row, valid: true }
    : { ...row, status: "revoked" as const, valid: false };
}

type AcceptResult =
  | { ok: true; businessId: string; alreadyMember: boolean }
  | { ok: false; reason: "invalid" | "expired" | "not_pending" };

// Accept by token. The accepting user need not already belong to any business
// (a fresh sign-up joining their first team), so this is authed-only, not
// business-scoped. Idempotent: re-accepting when already a member is a no-op
// success, never a duplicate membership.
export async function acceptInvitation(
  db: Db,
  userId: string,
  token: string,
): Promise<AcceptResult> {
  return db.transaction(async (tx) => {
    const byToken = eq(schema.businessInvitation.tokenHash, hashInvitationToken(token));
    const [sent] = await tx.select().from(schema.businessInvitation).where(byToken);
    if (!sent) return { ok: false, reason: "invalid" };

    // The inviter's row is locked before the invitation's, the order a removal
    // takes them in. The invitation is read again once both are held, because a
    // removal that was just ahead of us has revoked it.
    const backed = await inviterStandsBehind(tx, sent.businessId, sent, { lock: true });
    const [invite] = await tx
      .select()
      .from(schema.businessInvitation)
      .where(byToken)
      .for("update");
    if (!invite) return { ok: false, reason: "invalid" };
    if (invite.status !== "pending") return { ok: false, reason: "not_pending" };
    if (invite.expiresAt <= new Date()) return { ok: false, reason: "expired" };
    if (!backed) return { ok: false, reason: "not_pending" };

    const [existing] = await tx
      .select({ id: schema.businessMember.id })
      .from(schema.businessMember)
      .where(
        and(
          eq(schema.businessMember.businessId, invite.businessId),
          eq(schema.businessMember.userId, userId),
        ),
      );
    if (!existing) {
      await tx.insert(schema.businessMember).values({
        businessId: invite.businessId,
        userId,
        role: invite.role,
        businessRoleId: invite.businessRoleId,
      });
    }
    await tx
      .update(schema.businessInvitation)
      .set({
        status: "accepted",
        acceptedAt: new Date(),
        acceptedByUserId: userId,
        updatedAt: new Date(),
      })
      .where(eq(schema.businessInvitation.id, invite.id));

    return { ok: true, businessId: invite.businessId, alreadyMember: !!existing };
  });
}

type RemoveResult =
  | { ok: true }
  | { ok: false; reason: "not_member" | "last_owner" };

// Remove a member. The last owner cannot be removed - a business must always
// have someone who can administer it.
export async function removeMember(
  db: Db,
  businessId: string,
  targetUserId: string,
): Promise<RemoveResult> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        userId: schema.businessMember.userId,
        role: schema.businessMember.role,
      })
      .from(schema.businessMember)
      .where(eq(schema.businessMember.businessId, businessId))
      // Locked: two concurrent changes can't both pass the last-owner check (#5584).
      .for("update");

    const target = rows.find((r) => r.userId === targetUserId);
    if (!target) return { ok: false, reason: "not_member" };
    const owners = rows.filter((r) => r.role === "owner");
    if (target.role === "owner" && owners.length <= 1) {
      return { ok: false, reason: "last_owner" };
    }

    await tx
      .delete(schema.businessMember)
      .where(
        and(
          eq(schema.businessMember.businessId, businessId),
          eq(schema.businessMember.userId, targetUserId),
        ),
      );
    await revokeUnbackedInvitations(tx, businessId);
    return { ok: true };
  });
}

type SetRoleResult =
  | { ok: true }
  | { ok: false; reason: "not_member" | "last_owner" };

// Change a member's role. Like removal, this protects the last owner: the
// business must always keep someone who holds the ownership invariants.
// Caller-side guards (who may assign which role, not touching yourself) live
// in the router; this enforces the data-integrity rule.
export async function setMemberRole(
  db: Db,
  businessId: string,
  targetUserId: string,
  role: Role,
): Promise<SetRoleResult> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        userId: schema.businessMember.userId,
        role: schema.businessMember.role,
      })
      .from(schema.businessMember)
      .where(eq(schema.businessMember.businessId, businessId))
      // Locked: two concurrent changes can't both pass the last-owner check (#5584).
      .for("update");

    const target = rows.find((r) => r.userId === targetUserId);
    if (!target) return { ok: false, reason: "not_member" };
    if (target.role === role) return { ok: true };

    const owners = rows.filter((r) => r.role === "owner");
    if (target.role === "owner" && role !== "owner" && owners.length <= 1) {
      return { ok: false, reason: "last_owner" };
    }

    await tx
      .update(schema.businessMember)
      // Clear any custom-role link: a predefined role and a custom role are
      // mutually exclusive.
      .set({ role, businessRoleId: null, updatedAt: new Date() })
      .where(
        and(
          eq(schema.businessMember.businessId, businessId),
          eq(schema.businessMember.userId, targetUserId),
        ),
      );
    await revokeUnbackedInvitations(tx, businessId);
    return { ok: true };
  });
}

type SetCustomRoleResult =
  | { ok: true }
  | { ok: false; reason: "not_member" | "role_not_found" | "last_owner" };

// Assign a business-defined custom role to a member. Custom roles are never
// the owner wildcard, so assigning one to the last owner would leave the
// business unadministerable - blocked, like demotion.
export async function setMemberCustomRole(
  db: Db,
  businessId: string,
  targetUserId: string,
  customRoleId: string,
): Promise<SetCustomRoleResult> {
  return db.transaction(async (tx) => {
    const [role] = await tx
      .select({ id: schema.businessRole.id })
      .from(schema.businessRole)
      .where(
        and(
          eq(schema.businessRole.businessId, businessId),
          eq(schema.businessRole.id, customRoleId),
        ),
      );
    if (!role) return { ok: false, reason: "role_not_found" };

    const rows = await tx
      .select({
        userId: schema.businessMember.userId,
        role: schema.businessMember.role,
      })
      .from(schema.businessMember)
      .where(eq(schema.businessMember.businessId, businessId))
      // Locked: two concurrent changes can't both pass the last-owner check (#5584).
      .for("update");

    const target = rows.find((r) => r.userId === targetUserId);
    if (!target) return { ok: false, reason: "not_member" };

    const owners = rows.filter((r) => r.role === "owner");
    if (target.role === "owner" && owners.length <= 1) {
      return { ok: false, reason: "last_owner" };
    }

    await tx
      .update(schema.businessMember)
      .set({ role: "custom", businessRoleId: customRoleId, updatedAt: new Date() })
      .where(
        and(
          eq(schema.businessMember.businessId, businessId),
          eq(schema.businessMember.userId, targetUserId),
        ),
      );
    await revokeUnbackedInvitations(tx, businessId);
    return { ok: true };
  });
}

type SetPermissionResult =
  | { ok: true }
  | { ok: false; reason: "not_member" };

// Set or clear a single per-member permission override. effect null removes
// the override (back to the role default); "grant"/"deny" upserts it. Scoped
// by businessId; the row's businessMemberId is resolved here so callers only
// deal in userIds.
export async function setMemberPermission(
  db: Db,
  businessId: string,
  targetUserId: string,
  permission: Permission,
  effect: PermissionEffect | null,
): Promise<SetPermissionResult> {
  return db.transaction(async (tx) => {
    const [member] = await tx
      .select({ id: schema.businessMember.id })
      .from(schema.businessMember)
      .where(
        and(
          eq(schema.businessMember.businessId, businessId),
          eq(schema.businessMember.userId, targetUserId),
        ),
      )
      .for("update");
    if (!member) return { ok: false, reason: "not_member" };

    // Replace any existing override for this permission (the unique index is
    // on member+permission), then add the new one when an effect is set.
    await tx
      .delete(schema.businessMemberPermission)
      .where(
        and(
          eq(schema.businessMemberPermission.businessMemberId, member.id),
          eq(schema.businessMemberPermission.permission, permission),
        ),
      );
    if (effect) {
      await tx.insert(schema.businessMemberPermission).values({
        businessId,
        businessMemberId: member.id,
        permission,
        effect,
      });
    }
    await revokeUnbackedInvitations(tx, businessId);
    return { ok: true };
  });
}
