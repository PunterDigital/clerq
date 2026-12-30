import { eq } from "drizzle-orm";

import { schema, type Db } from "@/db";
import {
  applyOverrides,
  isPermission,
  isRole,
  permissionsForRole,
  sanitizePermissions,
  type Permission,
  type PermissionEffect,
  type StoredRole,
} from "@/modules/authz";

// What a member may do: their role's permissions (predefined or custom) with
// their own overrides on top. The one place that reads this from the database,
// for the request gate (server/membership.ts) as well as for the check on who
// stands behind an invitation (service.ts). Takes a transaction too.
export async function loadMemberPermissions(
  db: Db,
  member: { id: string; role: StoredRole; businessRoleId: string | null },
): Promise<{ permissions: Set<Permission>; customRoleName: string | null }> {
  // The owner wildcard is absolute: full permissions, overrides ignored.
  if (member.role === "owner") {
    return { permissions: permissionsForRole("owner"), customRoleName: null };
  }

  const overrideRows = await db
    .select({
      permission: schema.businessMemberPermission.permission,
      effect: schema.businessMemberPermission.effect,
    })
    .from(schema.businessMemberPermission)
    .where(eq(schema.businessMemberPermission.businessMemberId, member.id));
  const overrides = overrideRows.filter((row) =>
    isPermission(row.permission),
  ) as { permission: Permission; effect: PermissionEffect }[];

  // Custom role: its permissions come from the business_role row.
  if (member.role === "custom" && member.businessRoleId) {
    const [customRole] = await db
      .select({
        name: schema.businessRole.name,
        permissions: schema.businessRole.permissions,
      })
      .from(schema.businessRole)
      .where(eq(schema.businessRole.id, member.businessRoleId));
    const rolePermissions = sanitizePermissions(
      (customRole?.permissions as string[]) ?? [],
    );
    return {
      permissions: applyOverrides(new Set(rolePermissions), overrides),
      customRoleName: customRole?.name ?? null,
    };
  }

  // Predefined role. (A "custom" sentinel with no role id is treated as having
  // no base permissions - a safe default for inconsistent data.)
  const base = isRole(member.role)
    ? permissionsForRole(member.role)
    : new Set<Permission>();
  return { permissions: applyOverrides(base, overrides), customRoleName: null };
}
