import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { getDb } from "@/db";
import {
  assignableRoles,
  holdsAll,
  isPermission,
  isRole,
  PERMISSION_META,
  PERMISSION_SET,
  type Permission,
  type StoredRole,
} from "@/modules/authz";
import {
  acceptInvitation,
  createCustomRole,
  deleteCustomRole,
  getCustomRole,
  getInvitationPreview,
  getMemberRoleName,
  getPendingInvitation,
  inviteInputSchema,
  inviteMember,
  listCustomRoles,
  listMemberOverrides,
  listMembers,
  listPendingInvitations,
  removeMember,
  setMemberCustomRole,
  setMemberPermission,
  setMemberRole,
  storedRoleName,
  renewInvitationLink,
  revokeInvitation,
  updateCustomRole,
} from "@/modules/team/service";
import { recordEvent } from "@/modules/history/service";
import { actorFrom, withHistory } from "@/server/history";
import { getMembershipIn } from "@/server/membership";

import {
  authedProcedure,
  createTRPCRouter,
  isAppCaller,
  isReadOnlyCaller,
  OWNER_INVITE_IN_CLERQ_ONLY,
  permissionProcedure,
  publicProcedure,
} from "../init";

type ResolvedRole = { role: StoredRole; businessRoleId: string | null; name: string };

// Who is handing out a role: their role in the business and their resolved
// permissions (role + overrides).
type Actor = {
  businessId: string;
  businessRole: StoredRole;
  permissions: ReadonlySet<Permission>;
};

// Resolve a wire role value (a predefined role key or a custom role id) into a
// stored role the actor may hand out. Used by both `invite` and `setRole` (and
// so by MCP's invite_team_member, which calls `invite`). Only an owner may
// assign the owner role, and a non-owner may only assign a role whose
// permissions they all hold themselves (`holdsAll`, the rule createRole and
// setPermission already use): otherwise a manager could invite a second
// account as admin (#5582). Throws FORBIDDEN/NOT_FOUND on failure.
async function resolveAssignableRole(
  actor: Actor,
  value: string,
): Promise<ResolvedRole> {
  if (isRole(value)) {
    if (!assignableRoles(actor.businessRole, actor.permissions).includes(value)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          value === "owner"
            ? "Only an owner can assign the owner role"
            : `You can't assign the ${value} role - it has permissions you don't have yourself`,
      });
    }
    return { role: value, businessRoleId: null, name: storedRoleName(value, null) };
  }
  // Otherwise it must be one of the business's own custom roles.
  const custom = await getCustomRole(getDb(), actor.businessId, value);
  if (!custom) {
    throw new TRPCError({ code: "NOT_FOUND", message: "No such role" });
  }
  if (actor.businessRole !== "owner" && !holdsAll(actor.permissions, custom.permissions)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "You can't assign that role - it has permissions you don't have yourself",
    });
  }
  return { role: "custom", businessRoleId: custom.id, name: custom.name };
}

// Whether the actor may act on this member at all: change their role or their
// permissions, or remove them. Only an owner may act on an owner, and a
// non-owner only on someone whose current permissions they all hold: a custom
// role with team.manageRoles can't demote an admin (#5582), and a manager
// can't remove one (#7231).
async function canActOn(actor: Actor, userId: string): Promise<boolean> {
  if (actor.businessRole === "owner") return true;
  const target = await getMembershipIn(userId, actor.businessId);
  if (!target) return true; // Not on the team: the caller answers NOT_FOUND.
  if (target.role === "owner") return false;
  return holdsAll(actor.permissions, target.permissions);
}

async function requireCanActOn(actor: Actor, userId: string): Promise<void> {
  if (!(await canActOn(actor, userId))) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "You can't change or remove this person - they have permissions you don't have yourself",
    });
  }
}

// Editing or deleting a custom role acts on everyone who has it or will get
// it, so a non-owner must hold everything the role includes now (#7231).
async function requireCanEditRole(actor: Actor, roleId: string): Promise<void> {
  const current = await getCustomRole(getDb(), actor.businessId, roleId);
  if (!current) {
    throw new TRPCError({ code: "NOT_FOUND", message: "No such role" });
  }
  if (actor.businessRole !== "owner" && !holdsAll(actor.permissions, current.permissions)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "You can't change this role - it has permissions you don't have yourself",
    });
  }
}

// Validate a custom role's permission list: every entry must be a real
// permission, and the actor can't include a permission they don't hold
// themselves (same anti-escalation rule as granting an override).
function sanitizeRolePermissions(
  actorPermissions: ReadonlySet<Permission>,
  values: string[],
): Permission[] {
  const permissions: Permission[] = [];
  for (const value of values) {
    if (!isPermission(value)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: `Unknown permission: ${value}` });
    }
    if (!actorPermissions.has(value)) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "You can't grant a permission you don't have yourself",
      });
    }
    permissions.push(value);
  }
  return permissions;
}

// A role's or a person's permissions the way the history words them.
function permissionNames(permissions: readonly Permission[]): string {
  return permissions.map((permission) => PERMISSION_META[permission].label).join(", ");
}

const EFFECT_NAMES = { grant: "allowed", deny: "blocked" } as const;
const effectName = (effect: "grant" | "deny" | null | undefined) =>
  effect ? EFFECT_NAMES[effect] : "the role's default";

const roleNameSchema = z.string().trim().min(1).max(60);

async function getMemberOrThrow(businessId: string, userId: string) {
  const members = await listMembers(getDb(), businessId);
  const member = members.find((m) => m.userId === userId);
  if (!member) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "That person isn't on your team",
    });
  }
  return member;
}

export const teamRouter = createTRPCRouter({
  list: permissionProcedure("team.view").query(async ({ ctx }) => {
    const canInvite = ctx.permissions.has("team.invite");
    const canManageRoles = ctx.permissions.has("team.manageRoles");
    const canRemove = ctx.permissions.has("team.removeMember");

    const members = await listMembers(getDb(), ctx.businessId);
    const customRoles = await listCustomRoles(getDb(), ctx.businessId);
    const pendingInvitations = canInvite
      ? await listPendingInvitations(getDb(), ctx.businessId)
      : [];
    const overrides = canManageRoles
      ? await listMemberOverrides(getDb(), ctx.businessId)
      : [];

    // What the pickers may offer: the same rule `invite` and `setRole` enforce.
    const actor: Actor = ctx;
    const assignableCustomRoleIds = customRoles
      .filter(
        (role) =>
          ctx.businessRole === "owner" || holdsAll(ctx.permissions, role.permissions),
      )
      .map((role) => role.id);

    // Who may make a new link for an invitation: the rule `renewLink` enforces.
    const assignable = assignableRoles(ctx.businessRole, ctx.permissions);
    const readOnlyViewer = Boolean(ctx.impersonation) || isReadOnlyCaller(ctx);
    const invitations = pendingInvitations.map((invitation) => ({
      ...invitation,
      canRenewLink:
        !readOnlyViewer &&
        (invitation.role === "custom"
          ? invitation.businessRoleId !== null &&
            assignableCustomRoleIds.includes(invitation.businessRoleId)
          : assignable.includes(invitation.role)),
    }));

    const actionableUserIds: string[] = [];
    if (canManageRoles || canRemove) {
      for (const member of members) {
        if (member.userId === ctx.session.user.id) continue;
        if (await canActOn(actor, member.userId)) {
          actionableUserIds.push(member.userId);
        }
      }
    }

    return {
      members,
      customRoles,
      invitations,
      overrides,
      role: ctx.businessRole,
      permissions: [...ctx.permissions],
      canInvite,
      canManageRoles,
      assignableRoles: assignable,
      assignableCustomRoleIds,
      roleEditableUserIds: canManageRoles ? actionableUserIds : [],
      removableUserIds: canRemove ? actionableUserIds : [],
    };
  }),

  invite: permissionProcedure("team.invite")
    .input(inviteInputSchema)
    .mutation(async ({ ctx, input }) => {
      if (isAppCaller(ctx) && input.role === "owner") {
        throw new TRPCError({ code: "FORBIDDEN", message: OWNER_INVITE_IN_CLERQ_ONLY });
      }
      const resolved = await resolveAssignableRole(ctx, input.role);
      const result = await withHistory(ctx, async (tx, record) => {
        const invited = await inviteMember(tx, ctx.businessId, ctx.session.user.id, {
          email: input.email,
          role: resolved.role,
          businessRoleId: resolved.businessRoleId,
        });
        if (invited.ok) {
          await record("invitation.sent", {
            target: invited.invitation.email,
            newValue: resolved.name,
          });
        }
        return invited;
      });
      if (!result.ok) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            result.reason === "already_member"
              ? "That person is already on your team"
              : "There's already a pending invite for that email - revoke it to send a new one",
        });
      }
      return result.invitation;
    }),

  // The link joins with the invitation's role, so only someone who could hand
  // out that role gets one (#7195).
  renewLink: permissionProcedure("team.invite")
    .input(z.object({ invitationId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const invitation = await getPendingInvitation(getDb(), ctx.businessId, input.invitationId);
      if (invitation) {
        await resolveAssignableRole(ctx, invitation.businessRoleId ?? invitation.role);
      }
      const link =
        invitation &&
        (await withHistory(ctx, async (tx, record) => {
          const renewed = await renewInvitationLink(tx, ctx.businessId, invitation.id);
          if (renewed) await record("invitation.link_renewed", { target: invitation.email });
          return renewed;
        }));
      if (!link) {
        throw new TRPCError({ code: "NOT_FOUND", message: "No such pending invitation" });
      }
      return link;
    }),

  revoke: permissionProcedure("team.invite")
    .input(z.object({ invitationId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      const revoked = await withHistory(ctx, async (tx, record) => {
        const invitation = await revokeInvitation(tx, ctx.businessId, input.invitationId);
        if (invitation) await record("invitation.revoked", { target: invitation.email });
        return invitation;
      });
      if (!revoked) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "No such pending invitation",
        });
      }
      return revoked;
    }),

  removeMember: permissionProcedure("team.removeMember")
    .input(z.object({ userId: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const target = await getMemberOrThrow(ctx.businessId, input.userId);
      if (target.role === "owner" && ctx.businessRole !== "owner") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only an owner can remove another owner",
        });
      }
      await requireCanActOn(ctx, input.userId);
      const result = await withHistory(ctx, async (tx, record) => {
        const oldValue = await getMemberRoleName(tx, ctx.businessId, input.userId);
        const removed = await removeMember(tx, ctx.businessId, input.userId);
        if (removed.ok) {
          await record("member.removed", { targetUserId: input.userId, oldValue });
        }
        return removed;
      });
      if (!result.ok) {
        throw new TRPCError({
          code:
            result.reason === "last_owner" ? "PRECONDITION_FAILED" : "NOT_FOUND",
          message:
            result.reason === "last_owner"
              ? "You can't remove the last owner - make someone else an owner first"
              : "That person isn't on your team",
        });
      }
      return { ok: true };
    }),

  // Change a member's role to a predefined or custom role. `role` is a
  // predefined key or a custom role id.
  setRole: permissionProcedure("team.manageRoles")
    .input(z.object({ userId: z.string(), role: z.string().trim().min(1) }))
    .mutation(async ({ ctx, input }) => {
      if (input.userId === ctx.session.user.id) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You can't change your own role",
        });
      }
      const target = await getMemberOrThrow(ctx.businessId, input.userId);
      if (target.role === "owner" && ctx.businessRole !== "owner") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only an owner can change an owner's role",
        });
      }
      await requireCanActOn(ctx, input.userId);

      const resolved = await resolveAssignableRole(ctx, input.role);

      const result = await withHistory(ctx, async (tx, record) => {
        const oldValue = await getMemberRoleName(tx, ctx.businessId, input.userId);
        const changed =
          resolved.businessRoleId === null
            ? await setMemberRole(
                tx,
                ctx.businessId,
                input.userId,
                resolved.role as Exclude<StoredRole, "custom">,
              )
            : await setMemberCustomRole(
                tx,
                ctx.businessId,
                input.userId,
                resolved.businessRoleId,
              );
        if (changed.ok && oldValue !== resolved.name) {
          await record("member.role_changed", {
            targetUserId: input.userId,
            oldValue,
            newValue: resolved.name,
          });
        }
        return changed;
      });

      if (!result.ok) {
        if (result.reason === "last_owner") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "You can't change the last owner's role - make someone else an owner first",
          });
        }
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "That person isn't on your team",
        });
      }
      return { ok: true };
    }),

  setPermission: permissionProcedure("team.manageRoles")
    .input(
      z.object({
        userId: z.string(),
        permission: z
          .string()
          .refine(
            (value): value is Permission => PERMISSION_SET.has(value as Permission),
            "Unknown permission",
          ),
        effect: z.enum(["grant", "deny"]).nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.userId === ctx.session.user.id) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You can't change your own permissions",
        });
      }
      const target = await getMemberOrThrow(ctx.businessId, input.userId);
      if (target.role === "owner") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Owners hold every permission and can't be overridden",
        });
      }
      if (input.effect === "grant" && !ctx.permissions.has(input.permission)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "You can't grant a permission you don't have yourself",
        });
      }
      await requireCanActOn(ctx, input.userId);
      // Clearing a block can hand the permission back, now or with a later
      // role, so it follows the same rule as granting it (#7231). That holds
      // too when the current role doesn't include the permission.
      if (input.effect === null && !ctx.permissions.has(input.permission)) {
        const overrides = await listMemberOverrides(getDb(), ctx.businessId);
        const blocked = overrides.some(
          (o) =>
            o.businessMemberId === target.businessMemberId &&
            o.permission === input.permission &&
            o.effect === "deny",
        );
        if (blocked) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "You can't lift a block on a permission you don't have yourself",
          });
        }
      }
      const result = await withHistory(ctx, async (tx, record) => {
        const before = (await listMemberOverrides(tx, ctx.businessId)).find(
          (o) =>
            o.businessMemberId === target.businessMemberId &&
            o.permission === input.permission,
        );
        const changed = await setMemberPermission(
          tx,
          ctx.businessId,
          input.userId,
          input.permission,
          input.effect,
        );
        if (changed.ok && (before?.effect ?? null) !== input.effect) {
          await record("member.permission_changed", {
            targetUserId: input.userId,
            target: PERMISSION_META[input.permission].label,
            oldValue: effectName(before?.effect),
            newValue: effectName(input.effect),
          });
        }
        return changed;
      });
      if (!result.ok) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "That person isn't on your team",
        });
      }
      return { ok: true };
    }),

  // Custom role management. Creating or editing a role can only include
  // permissions the actor holds (anti-escalation), and a role still assigned
  // to someone can't be deleted.
  createRole: permissionProcedure("team.manageRoles")
    .input(z.object({ name: roleNameSchema, permissions: z.array(z.string()) }))
    .mutation(async ({ ctx, input }) => {
      const permissions = sanitizeRolePermissions(ctx.permissions, input.permissions);
      const result = await withHistory(ctx, async (tx, record) => {
        const created = await createCustomRole(tx, ctx.businessId, input.name, permissions);
        if (created.ok) {
          await record("role.created", {
            target: input.name,
            newValue: permissionNames(permissions),
          });
        }
        return created;
      });
      if (!result.ok) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "A role with that name already exists",
        });
      }
      return { id: result.id };
    }),

  updateRole: permissionProcedure("team.manageRoles")
    .input(
      z.object({
        roleId: z.string().uuid(),
        name: roleNameSchema,
        permissions: z.array(z.string()),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await requireCanEditRole(ctx, input.roleId);
      const permissions = sanitizeRolePermissions(ctx.permissions, input.permissions);
      const result = await withHistory(ctx, async (tx, record) => {
        const before = await getCustomRole(tx, ctx.businessId, input.roleId);
        const updated = await updateCustomRole(
          tx,
          ctx.businessId,
          input.roleId,
          input.name,
          permissions,
        );
        if (updated.ok && before) {
          const oldValue = `${before.name}, with ${permissionNames(before.permissions) || "no permissions"}`;
          const newValue = `${input.name}, with ${permissionNames(permissions) || "no permissions"}`;
          if (oldValue !== newValue) {
            await record("role.changed", { target: before.name, oldValue, newValue });
          }
        }
        return updated;
      });
      if (!result.ok) {
        throw new TRPCError({
          code: result.reason === "duplicate_name" ? "CONFLICT" : "NOT_FOUND",
          message:
            result.reason === "duplicate_name"
              ? "A role with that name already exists"
              : "No such role",
        });
      }
      return { ok: true };
    }),

  deleteRole: permissionProcedure("team.manageRoles")
    .input(z.object({ roleId: z.string().uuid() }))
    .mutation(async ({ ctx, input }) => {
      await requireCanEditRole(ctx, input.roleId);
      const result = await withHistory(ctx, async (tx, record) => {
        const before = await getCustomRole(tx, ctx.businessId, input.roleId);
        const deleted = await deleteCustomRole(tx, ctx.businessId, input.roleId);
        if (deleted.ok) await record("role.deleted", { target: before?.name });
        return deleted;
      });
      if (!result.ok) {
        throw new TRPCError({
          code: result.reason === "in_use" ? "PRECONDITION_FAILED" : "NOT_FOUND",
          message:
            result.reason === "in_use"
              ? "Reassign the members on this role before deleting it"
              : "No such role",
        });
      }
      return { ok: true };
    }),

  preview: publicProcedure
    .input(z.object({ token: z.string() }))
    .query(({ input }) => getInvitationPreview(getDb(), input.token)),

  accept: authedProcedure
    .input(z.object({ token: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const result = await getDb().transaction(async (tx) => {
        const accepted = await acceptInvitation(tx, userId, input.token);
        if (accepted.ok && !accepted.alreadyMember) {
          const { businessId } = accepted;
          await recordEvent(
            tx,
            actorFrom(ctx.headers, userId),
            { businessId, action: "member.joined" },
            {
              targetUserId: userId,
              newValue: await getMemberRoleName(tx, businessId, userId),
            },
          );
        }
        return accepted;
      });
      if (!result.ok) {
        const message =
          result.reason === "expired"
            ? "This invite has expired - ask for a new one"
            : "This invite is no longer valid";
        throw new TRPCError({ code: "BAD_REQUEST", message });
      }
      return result;
    }),
});
