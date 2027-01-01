import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";

import { createCallerFactory, type TRPCContext } from "../init";
import { appRouter } from "./_app";

// #7209: someone sees and ends only their own sessions, and only from a browser.

let pglite: PGlite;
let db: Db;

const LATER = new Date(Date.now() + 86_400_000);

function context(userId: string, sessionId: string, extra: Partial<TRPCContext> = {}) {
  return {
    headers: new Headers(),
    session: {
      user: { id: userId, email: `${userId}@example.com`, emailVerified: true },
      session: { id: sessionId, userId },
    },
    ...extra,
  } as unknown as TRPCContext;
}

const callerFor = (...args: Parameters<typeof context>) =>
  createCallerFactory(appRouter)(context(...args)).account;

beforeAll(async () => {
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  await db.insert(schema.user).values(
    ["ann", "ben"].map((id) => ({ id, name: id, email: `${id}@example.com` })),
  );
  await db.insert(schema.account).values([
    { id: "a1", accountId: "ann", providerId: "credential", userId: "ann", password: "hash" },
    { id: "b1", accountId: "g-1", providerId: "google", userId: "ben" },
  ]);
});

beforeEach(async () => {
  await db.delete(schema.session);
  await db.insert(schema.session).values(
    [
      { id: "ann-here", userId: "ann", expiresAt: LATER },
      { id: "ann-phone", userId: "ann", expiresAt: LATER },
      { id: "ann-old", userId: "ann", expiresAt: new Date(0) },
      { id: "ben-here", userId: "ben", expiresAt: LATER },
    ].map((row) => ({ ...row, token: `secret-${row.id}` })),
  );
});

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

const sessionIds = async () =>
  (await db.select({ id: schema.session.id }).from(schema.session)).map((s) => s.id).sort();

describe("account", () => {
  it("lists someone's own running sessions, this one first, without the token", async () => {
    const overview = await callerFor("ann", "ann-here").overview();
    expect(overview.sessions.map((s) => [s.id, s.isCurrent])).toEqual([
      ["ann-here", true],
      ["ann-phone", false],
    ]);
    expect(JSON.stringify(overview)).not.toContain("secret-");
  });

  it("knows who has a password", async () => {
    expect((await callerFor("ann", "ann-here").overview()).hasPassword).toBe(true);
    expect((await callerFor("ben", "ben-here").overview()).hasPassword).toBe(false);
  });

  it("ends one session, but not someone else's and not this one", async () => {
    const ann = callerFor("ann", "ann-here");
    await ann.endSession({ sessionId: "ann-phone" });
    await ann.endSession({ sessionId: "ben-here" });
    // Only the one that was theirs is in the history.
    expect((await ann.history({})).items).toMatchObject([
      { who: null, what: expect.stringMatching(/^Session ended: /) },
    ]);
    expect((await callerFor("ben", "ben-here").history({})).total).toBe(0);
    await expect(ann.endSession({ sessionId: "ann-here" })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(await sessionIds()).toEqual(["ann-here", "ann-old", "ben-here"]);
  });

  it("ends every other session", async () => {
    await callerFor("ann", "ann-here").endOtherSessions();
    const left = await db.select().from(schema.session).where(eq(schema.session.userId, "ann"));
    expect(left.map((s) => s.id)).toEqual(["ann-here"]);
    expect(await sessionIds()).toContain("ben-here");
  });

  it.each([
    ["a connected app", { connection: { clientId: "app" } }],
    ["an API key", { apiKey: { id: "key", scope: "write" } }],
    ["an admin viewing as the user", { impersonation: { id: "visit" } }],
  ])("refuses %s", async (_, extra) => {
    const caller = callerFor("ann", "ann-here", extra as unknown as Partial<TRPCContext>);
    await expect(caller.overview()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.endOtherSessions()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await sessionIds()).toContain("ann-phone");
  });
});
