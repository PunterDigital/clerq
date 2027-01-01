import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import { removeOldEvents } from "@/modules/history/service";
import { resetUsage } from "@/server/usage-limit";

import type { AppSession } from "./session";
import { createCallerFactory } from "./trpc/init";
import { appRouter } from "./trpc/routers/_app";

// The history of roles, bank details, keys and exports (#7250, #7889), through
// the real router and routes on PGlite.

let signedIn: AppSession | null = null;
vi.mock("@/server/session", () => ({
  getEffectiveSession: async () => signedIn,
}));

const createCaller = createCallerFactory(appRouter);

let pglite: PGlite;
let db: Db;
let bizId = "";
let otherBizId = "";

const sessionOf = (id: string) =>
  ({
    user: { id, name: id, email: `${id}@t.dev` },
    session: { id: `${id}-s`, userId: id },
  }) as unknown as AppSession;

const as = (id: string) =>
  createCaller({
    headers: new Headers({ "x-forwarded-for": "203.0.113.7" }),
    session: sessionOf(id),
  });

const history = async () =>
  (await as("olive").history.list({})).items.map((item) => `${item.who} ${item.what}`);
const platformHistory = async () =>
  (await as("pia").history.platform({})).items.map((item) => `${item.who} ${item.what}`);

const OLIVE = "olive (olive@t.dev)";
const MIKE = "mike (mike@t.dev)";

beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= "test-secret-history";
  process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  const users = ["olive", "mike", "anna", "nora", "newt", "pia", "paul"];
  await db
    .insert(schema.user)
    .values(users.map((id) => ({ id, name: id, email: `${id}@t.dev` })));
  const [biz, other] = await db
    .insert(schema.business)
    .values([
      {
        name: "Biz",
        currency: "EUR",
        postalAddress: {
          street: "Hauptstr. 5",
          city: "Berlin",
          postcode: "10115",
          region: null,
          country: "DE",
        },
      },
      { name: "Other Biz", currency: "EUR" },
    ])
    .returning();
  bizId = biz.id;
  otherBizId = other.id;
  await db.insert(schema.businessMember).values([
    { businessId: bizId, userId: "olive", role: "owner" },
    { businessId: bizId, userId: "anna", role: "admin" },
    { businessId: bizId, userId: "mike", role: "member" },
    { businessId: otherBizId, userId: "nora", role: "owner" },
  ]);
  await db.insert(schema.platformAdmin).values({ userId: "pia" });
}, 60_000);

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

beforeEach(async () => {
  await db.delete(schema.securityEvent);
  resetUsage();
});

describe("what a business's history records", () => {
  it("roles and permissions, old and new", async () => {
    const olive = as("olive");
    await olive.team.setRole({ userId: "mike", role: "admin" });
    await olive.team.setRole({ userId: "mike", role: "admin" }); // no change, no row
    await olive.team.setRole({ userId: "mike", role: "member" });
    await olive.team.setPermission({
      userId: "mike",
      permission: "data.export",
      effect: "grant",
    });
    await olive.team.setPermission({ userId: "mike", permission: "data.export", effect: null });
    const seen = await history();
    expect(seen).toHaveLength(4);
    expect(seen[0]).toMatch(/for mike \(mike@t\.dev\) from allowed to the role's default$/);
    expect(seen[1]).toMatch(/from the role's default to allowed$/);
    expect(seen[2]).toBe(`${OLIVE} changed the role of ${MIKE} from Admin to Member`);
    expect(seen[3]).toBe(`${OLIVE} changed the role of ${MIKE} from Member to Admin`);
  });

  it("custom roles", async () => {
    const olive = as("olive");
    const { id } = await olive.team.createRole({ name: "Clerk", permissions: ["clients.view"] });
    await olive.team.updateRole({ roleId: id, name: "Clerk", permissions: [] });
    await olive.team.deleteRole({ roleId: id });
    const seen = await history();
    expect(seen).toHaveLength(3);
    expect(seen[0]).toBe(`${OLIVE} deleted the role Clerk`);
    expect(seen[1]).toContain("Now: Clerk, with no permissions");
    expect(seen[2]).toContain("made the role Clerk with: ");
  });

  it("invitations, joining and removal", async () => {
    const olive = as("olive");
    const invite = await olive.team.invite({ email: "newt@t.dev", role: "viewer" });
    await as("newt").team.accept({ token: invite.token });
    await olive.team.removeMember({ userId: "newt" });
    const second = await olive.team.invite({ email: "x@t.dev", role: "viewer" });
    const renewed = await olive.team.renewLink({ invitationId: second.id });
    await olive.team.revoke({ invitationId: second.id });
    expect(await history()).toEqual([
      `${OLIVE} withdrew the invitation of x@t.dev`,
      `${OLIVE} made a new link for the invitation of x@t.dev`,
      `${OLIVE} invited x@t.dev as Viewer`,
      `${OLIVE} removed newt (newt@t.dev), who was Viewer`,
      "newt (newt@t.dev) joined the team as Viewer",
      `${OLIVE} invited newt@t.dev as Viewer`,
    ]);
    const stored = JSON.stringify(await db.select().from(schema.securityEvent));
    expect(stored).not.toContain(invite.token);
    expect(stored).not.toContain(renewed.token);
  });

  it("bank details, only their last four characters", async () => {
    const olive = as("olive");
    await olive.business.updateEinvoicing({
      enabled: true,
      iban: "DE89370400440532013000",
      bic: "COBADEFFXXX",
    });
    await olive.business.updateEinvoicing({ enabled: true, iban: "DE89370400440532013000" });
    await olive.business.updateEinvoicing({ enabled: true, iban: null });
    expect(await history()).toEqual([
      `${OLIVE} changed the IBAN from ...3000 to nothing`,
      `${OLIVE} changed the BIC from nothing to ...FXXX`,
      `${OLIVE} changed the IBAN from nothing to ...3000`,
    ]);
    expect(JSON.stringify(await db.select().from(schema.securityEvent))).not.toContain("3704");
  });

  it("API keys by name, never the key", async () => {
    const olive = as("olive");
    const { id, key } = await olive.apiKeys.create({ name: "Backup", scope: "read" });
    await olive.apiKeys.revoke({ keyId: id });
    expect(await history()).toEqual([
      `${OLIVE} turned off the API key Backup`,
      `${OLIVE} made the API key Backup (read-only)`,
    ]);
    expect(JSON.stringify(await db.select().from(schema.securityEvent))).not.toContain(
      key.slice(0, 12),
    );
  });

  it("every kind of export, with the address it went to", async () => {
    const headers = { "x-forwarded-for": "203.0.113.7" };
    signedIn = sessionOf("anna");
    const all = await import("@/app/api/export/route");
    expect(
      (await all.GET(new Request("http://localhost/api/export", { headers }))).status,
    ).toBe(200);
    await as("anna").dataExport.everything();
    // Nothing to download and nobody told: no row.
    const invoices = await import("@/app/api/invoices/download/route");
    const none = await invoices.GET(
      new Request("http://localhost/api/invoices/download?format=csv", { headers }),
    );
    expect(none.status).toBe(404);

    const { items } = await as("olive").history.list({});
    expect(items.map((item) => `${item.who} ${item.what}`)).toEqual([
      "anna (anna@t.dev) downloaded all data (JSON)",
      "anna (anna@t.dev) downloaded all data (JSON)",
    ]);
    expect(items[0].ipAddress).toBe("203.0.113.7");
  }, 60_000);

  it("nothing when the change is refused", async () => {
    await expect(as("olive").team.removeMember({ userId: "nora" })).rejects.toThrow();
    await expect(as("mike").apiKeys.create({ name: "No", scope: "read" })).rejects.toThrow();
    await expect(as("anna").team.setRole({ userId: "olive", role: "member" })).rejects.toThrow();
    expect(await history()).toEqual([]);
  });

  it("keeps the change and its row together", async () => {
    // A row that can't be written takes the change with it.
    await pglite.exec(
      `alter table security_event add constraint refuse check (action <> 'api_key.created')`,
    );
    try {
      await expect(
        as("olive").apiKeys.create({ name: "Ghost", scope: "read" }),
      ).rejects.toThrow();
    } finally {
      await pglite.exec(`alter table security_event drop constraint refuse`);
    }
    const keys = await as("olive").apiKeys.list();
    expect(keys.map((key) => key.name)).not.toContain("Ghost");
  });
});

describe("what the platform admins' history records", () => {
  it("admin rights and suspensions, apart from any business", async () => {
    const pia = as("pia");
    await pia.admin.grantAdmin({ userId: "paul" });
    await pia.admin.revokeAdmin({ userId: "paul" });
    await pia.admin.suspendUser({ userId: "newt", reason: "Spam" });
    await pia.admin.reactivateUser({ userId: "newt" });
    await pia.admin.suspendBusiness({ businessId: otherBizId });
    await pia.admin.reactivateBusiness({ businessId: otherBizId });
    const PIA = "pia (pia@t.dev)";
    expect(await platformHistory()).toEqual([
      `${PIA} lifted the suspension of the business Other Biz`,
      `${PIA} suspended the business Other Biz`,
      `${PIA} lifted the suspension of newt (newt@t.dev)`,
      `${PIA} suspended newt (newt@t.dev): Spam`,
      `${PIA} removed paul (paul@t.dev) as a platform admin`,
      `${PIA} made paul (paul@t.dev) a platform admin`,
    ]);
    expect(await history()).toEqual([]);
    expect((await as("nora").history.list({})).total).toBe(0);
  });
});

describe("who sees it, and for how long", () => {
  it("owners see their own business only, admins and members nothing", async () => {
    await as("olive").apiKeys.create({ name: "Mine", scope: "read" });
    expect((await as("olive").history.list({})).total).toBe(1);
    expect((await as("nora").history.list({})).total).toBe(0);
    for (const id of ["anna", "mike"]) {
      await expect(as(id).history.list({})).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await expect(as("olive").history.platform({})).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("gives it out page by page, newest first", async () => {
    for (const name of ["One", "Two", "Three"]) {
      await as("olive").apiKeys.create({ name, scope: "read" });
    }
    const page = await as("olive").history.list({ page: 2, pageSize: 2 });
    expect(page.total).toBe(3);
    expect(page.items.map((item) => item.what)).toEqual(["made the API key One (read-only)"]);
  });

  it("stays readable when an account is gone", async () => {
    await db.insert(schema.user).values({ id: "gone", name: "Gone", email: "gone@t.dev" });
    await db.insert(schema.securityEvent).values({
      businessId: bizId,
      actorUserId: "gone",
      action: "api_key.revoked",
      target: "Old",
    });
    await db.delete(schema.user).where(eq(schema.user.id, "gone"));
    expect(await history()).toEqual(["a deleted account turned off the API key Old"]);
  });

  it("is removed after two years", async () => {
    const now = new Date("2029-03-02T00:00:00Z");
    await db.insert(schema.securityEvent).values(
      ["2027-03-01T23:59:00Z", "2027-03-02T00:01:00Z"].map((at, i) => ({
        businessId: bizId,
        actorUserId: "olive",
        action: "api_key.revoked",
        target: `K${i}`,
        createdAt: new Date(at),
      })),
    );
    await removeOldEvents(db, now);
    expect(await history()).toEqual([`${OLIVE} turned off the API key K1`]);
  });
});
