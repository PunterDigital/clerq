import { randomUUID } from "node:crypto";

import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import type { StoredRole } from "@/modules/authz";
import type { Session } from "@/server/auth";

import { createCallerFactory } from "../init";
import { appRouter } from "./_app";

// #7236: an invitation is only as good as the person who sent it. Someone who
// expected to be removed could keep a link with their own role and come back
// with it. The real router runs on PGlite.

const createCaller = createCallerFactory(appRouter);

let pglite: PGlite;
let db: Db;
let businessId = "";
let owner = "";
let sender = "";

function as(userId: string) {
  return createCaller({
    headers: new Headers(),
    session: { user: { id: userId }, session: {} } as unknown as Session,
  });
}

async function addUser(label: string) {
  const id = `${label}-${randomUUID()}`;
  await db.insert(schema.user).values({ id, name: label, email: `${id}@t.dev` });
  return id;
}

async function join(userId: string, role: StoredRole, businessRoleId: string | null = null) {
  await db.insert(schema.businessMember).values({ businessId, userId, role, businessRoleId });
}

async function invite(from: string, role = "manager") {
  const email = `invitee-${randomUUID()}@t.dev`;
  const { id, token } = await as(from).team.invite({ email, role });
  return { id, token };
}

async function statusOf(id: string) {
  const [row] = await db
    .select({ status: schema.businessInvitation.status })
    .from(schema.businessInvitation)
    .where(eq(schema.businessInvitation.id, id));
  return row.status;
}

async function expectDead(invitation: { id: string; token: string }) {
  expect(await statusOf(invitation.id)).toBe("revoked");
  await expect(as(await addUser("late")).team.accept({ token: invitation.token })).rejects.toThrow(
    "This invite is no longer valid",
  );
}

async function expectAlive(invitation: { id: string; token: string }) {
  expect(await statusOf(invitation.id)).toBe("pending");
  expect(await as(owner).team.preview({ token: invitation.token })).toMatchObject({ valid: true });
}

beforeAll(async () => {
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
});

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

// A fresh business each time: the owner, and a manager who sends invitations.
beforeEach(async () => {
  const [biz] = await db
    .insert(schema.business)
    .values({ name: "Inviter Studio", currency: "EUR" })
    .returning();
  businessId = biz.id;
  owner = await addUser("owner");
  sender = await addUser("sender");
  await join(owner, "owner");
  await join(sender, "manager");
});

describe("invitations of someone who may no longer invite (#7236)", () => {
  it("a removed person can't come back with their own invitation", async () => {
    const own = await invite(sender);
    const fromOwner = await invite(owner);
    await as(owner).team.removeMember({ userId: sender });

    await expect(as(sender).team.accept({ token: own.token })).rejects.toThrow(
      "This invite is no longer valid",
    );
    const membership = await db
      .select()
      .from(schema.businessMember)
      .where(
        and(
          eq(schema.businessMember.businessId, businessId),
          eq(schema.businessMember.userId, sender),
        ),
      );
    expect(membership).toEqual([]);
    await expectDead(own);
    // The accept page says so before anyone signs in.
    expect(await as(owner).team.preview({ token: own.token })).toMatchObject({
      status: "revoked",
      valid: false,
    });
    // Other people's invitations are left alone.
    await expectAlive(fromOwner);
    expect((await as(owner).team.list()).invitations.map((i) => i.id)).toEqual([fromOwner.id]);
  });

  it("a role change that takes the right to invite away ends their invitations", async () => {
    const invitation = await invite(sender, "member");
    await as(owner).team.setRole({ userId: sender, role: "member" });
    await expectDead(invitation);
    // Getting the right back doesn't bring the old link back.
    await as(owner).team.setRole({ userId: sender, role: "manager" });
    await expectDead(invitation);
  });

  it("so does a block on inviting, but not a block on something else", async () => {
    const invitation = await invite(sender, "contractor");
    await as(owner).team.setPermission({
      userId: sender,
      permission: "clients.archive",
      effect: "deny",
    });
    await expectAlive(invitation);
    await as(owner).team.setPermission({
      userId: sender,
      permission: "team.invite",
      effect: "deny",
    });
    await expectDead(invitation);
  });

  it("only the invitations above the new role end after a demotion", async () => {
    await as(owner).team.setRole({ userId: sender, role: "admin" });
    const admin = await invite(sender, "admin");
    const member = await invite(sender, "member");
    await as(owner).team.setRole({ userId: sender, role: "manager" });
    await expectDead(admin);
    await expectAlive(member);
  });

  it("custom roles: moving to one, or editing one, follows the same rule", async () => {
    const permissions = ["team.view", "team.invite", "clients.view"];
    const role = await as(owner).team.createRole({ name: "Inviters", permissions });
    const small = await as(owner).team.createRole({
      name: "Clients only",
      permissions: ["clients.view"],
    });
    const member = await invite(sender, "member");
    const custom = await invite(sender, small.id);
    await as(owner).team.setRole({ userId: sender, role: role.id });
    await expectDead(member);
    await expectAlive(custom);

    await as(owner).team.updateRole({
      roleId: role.id,
      name: "Inviters",
      permissions: ["team.view", "clients.view"],
    });
    await expectDead(custom);
  });

  it("an owner who becomes a manager can't leave an owner invitation behind", async () => {
    const second = await addUser("second-owner");
    await join(second, "owner");
    const invitation = await invite(second, "owner");
    await as(owner).team.setRole({ userId: second, role: "manager" });
    await expectDead(invitation);
  });

  it("accepting refuses an invitation from before this rule, still marked pending", async () => {
    const invitation = await invite(sender);
    // The way a removal left things until now: the membership gone, the
    // invitation untouched.
    await db.delete(schema.businessMember).where(eq(schema.businessMember.userId, sender));
    expect(await statusOf(invitation.id)).toBe("pending");
    expect(await as(owner).team.preview({ token: invitation.token })).toMatchObject({
      status: "revoked",
      valid: false,
    });
    await expect(as(sender).team.accept({ token: invitation.token })).rejects.toThrow(
      "This invite is no longer valid",
    );
  });

  it("an invitation from someone who still may invite works as before", async () => {
    const invitation = await invite(sender, "manager");
    const joiner = await addUser("joiner");
    expect(await as(joiner).team.accept({ token: invitation.token })).toMatchObject({
      ok: true,
      businessId,
      alreadyMember: false,
    });
    expect(await statusOf(invitation.id)).toBe("accepted");
  });
});
