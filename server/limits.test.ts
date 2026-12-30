import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import type { AppSession } from "@/server/session";

import type { Session } from "./auth";
import { createCallerFactory } from "./trpc/init";
import { appRouter } from "./trpc/routers/_app";
import { resetUsage } from "./usage-limit";

// The limits per person and per business, through the real router and download
// routes on PGlite. The browser session is stubbed.

let signedIn: AppSession | null = null;
vi.mock("@/server/session", () => ({
  getEffectiveSession: async () => signedIn,
}));

const createCaller = createCallerFactory(appRouter);

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/1aHAAAAAElFTkSuQmCC";

let pglite: PGlite;
let db: Db;
let bizId = "";

function sessionFor(userId: string): Session {
  return {
    user: { id: userId, name: userId, email: `${userId}@t.dev` },
    session: { id: `${userId}-session`, userId },
  } as unknown as Session;
}

const callerFor = (userId: string) =>
  createCaller({ headers: new Headers(), session: sessionFor(userId) });

beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= "test-secret-limits";
  process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  await db
    .insert(schema.user)
    .values(["olive", "mike"].map((id) => ({ id, name: id, email: `${id}@t.dev` })));
  const [biz] = await db
    .insert(schema.business)
    .values({ name: "Biz", currency: "EUR" })
    .returning();
  bizId = biz.id;
  await db.insert(schema.businessMember).values([
    { businessId: bizId, userId: "olive", role: "owner" },
    { businessId: bizId, userId: "mike", role: "member" },
  ]);
}, 60_000);

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

beforeEach(() => {
  signedIn = null;
  resetUsage();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("receipt scans (#7307)", () => {
  it("stops one person after 30 scans, without calling the paid service again", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "test-key");
    const service = vi.fn(async () =>
      Response.json({ choices: [{ message: { content: '{"description":"Taxi"}' } }] }),
    );
    vi.stubGlobal("fetch", service);
    const image = { dataUrl: PNG, mimeType: "image/png" as const };

    const olive = callerFor("olive");
    for (let i = 0; i < 30; i += 1) await olive.expenses.scanReceipt(image);
    await expect(olive.expenses.scanReceipt(image)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: expect.stringContaining("you can scan again in 10 minutes"),
    });
    expect(service).toHaveBeenCalledTimes(30);

    expect((await callerFor("mike").expenses.scanReceipt(image)).description).toBe("Taxi");
  }, 30_000);
});
