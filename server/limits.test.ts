import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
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
let clientId = "";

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
  const [client] = await db
    .insert(schema.client)
    .values({ businessId: bizId, name: "Client" })
    .returning();
  clientId = client.id;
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

describe("recurring invoices (#7288)", () => {
  const daysAgo = (n: number) => {
    const day = new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
    return new Date(`${day}T00:00:00Z`);
  };
  const body = (startDate: Date) => ({
    clientId,
    name: "Retainer",
    currency: "EUR",
    taxTreatment: "zero_rated" as const,
    frequency: "monthly" as const,
    interval: 1,
    startDate,
    netTermsDays: 14,
    autoIssue: false,
    lines: [{ description: "Retainer", amountMajor: "100" }],
  });

  it("can start at most a year back, but an older schedule stays editable", async () => {
    const olive = callerFor("olive");
    const tooOld = { code: "BAD_REQUEST", message: "The start date can be at most a year ago" };
    await expect(olive.recurring.create(body(daysAgo(400)))).rejects.toMatchObject(tooOld);

    const schedule = await olive.recurring.create(body(daysAgo(300)));
    const longAgo = daysAgo(900);
    await expect(
      olive.recurring.update({ scheduleId: schedule.id, data: body(longAgo) }),
    ).rejects.toMatchObject(tooOld);

    await db
      .update(schema.invoiceSchedule)
      .set({ startDate: longAgo })
      .where(eq(schema.invoiceSchedule.id, schedule.id));
    const renamed = await olive.recurring.update({
      scheduleId: schedule.id,
      data: { ...body(longAgo), name: "Renamed" },
    });
    expect(renamed.name).toBe("Renamed");
  });

  it("says so when a business has 200 active schedules", async () => {
    const values = body(daysAgo(0));
    await db.insert(schema.invoiceSchedule).values(
      Array.from({ length: 200 }, () => ({
        ...values,
        businessId: bizId,
        nextRunAt: values.startDate,
      })),
    );
    await expect(
      callerFor("olive").recurring.create(body(daysAgo(0))),
    ).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("200 active recurring invoices"),
    });
  });
});
