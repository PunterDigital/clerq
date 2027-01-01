import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import { MAX_BATCH_SIZE, MAX_LIST_ROWS } from "@/lib/limits";
import type { AppSession } from "@/server/session";

import type { Session } from "./auth";
import { createCallerFactory } from "./trpc/init";
import { appRouter } from "./trpc/routers/_app";
import { creditNoteInputSchema, lineInputSchema } from "./trpc/routers/invoices";
import { requestLimits, resetUsage, takeUse } from "./usage-limit";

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

describe("new expenses (#8354)", () => {
  const taxi = {
    description: "Taxi",
    amountMinor: 1000,
    currency: "EUR",
    incurredAt: new Date("2026-03-10T00:00:00Z"),
    receipt: null,
  };

  it("stops one person after 300 in an hour, also when they arrive together", async () => {
    const olive = callerFor("olive");
    const results = await Promise.allSettled(
      Array.from({ length: 310 }, () => olive.expenses.create(taxi)),
    );
    const refused = results.filter((r) => r.status === "rejected");
    expect(refused).toHaveLength(10);
    expect(refused[0].reason).toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: expect.stringContaining("you can add more in 1 hour"),
    });
    expect(await db.$count(schema.expense)).toBe(300);

    // An API key of the same person counts along, a colleague doesn't.
    const key = createCaller({
      headers: new Headers(),
      session: sessionFor("olive"),
      apiKey: { id: "key", businessId: bizId, scope: "write" },
    });
    await expect(key.expenses.create(taxi)).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    expect((await callerFor("mike").expenses.create(taxi)).description).toBe("Taxi");
    await db.delete(schema.expense);
  }, 60_000);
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

describe("receipt storage and bulk downloads (#7282)", () => {
  // A PNG of this many bytes, as far as its first bytes tell.
  const png = (bytes: number) => {
    const file = Buffer.alloc(bytes);
    Buffer.from(PNG.split(",")[1], "base64").copy(file);
    return {
      dataUrl: `data:image/png;base64,${file.toString("base64")}`,
      filename: "receipt.png",
      mimeType: "image/png" as const,
    };
  };
  const expense = (receipt: ReturnType<typeof png> | null) => ({
    description: "Taxi",
    amountMinor: 1000,
    currency: "EUR",
    incurredAt: new Date("2026-03-10T00:00:00Z"),
    receipt,
  });
  const receiptsRequest = () =>
    new Request(
      "http://localhost/api/expenses/receipts?from=2026-03-01T00:00:00Z&to=2026-04-01T00:00:00Z",
    );

  beforeEach(async () => {
    await db.delete(schema.expense);
  });

  it("refuses a receipt above the limit, and keeps everything that is there", async () => {
    vi.stubEnv("CLERQ_RECEIPT_STORAGE_MB", "1");
    const { expenses } = callerFor("olive");
    const first = await expenses.create(expense(png(600_000)));
    const full = {
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("used its 1 MB of receipt storage"),
    };
    await expect(expenses.create(expense(png(600_000)))).rejects.toMatchObject(full);

    // Without a receipt, or with one that fits, it saves as usual.
    const second = await expenses.create(expense(null));
    const update = (expenseId: string, receipt: ReturnType<typeof png>) =>
      expenses.update({ expenseId, data: expense(receipt) });
    await expect(update(second.id, png(600_000))).rejects.toMatchObject(full);
    await update(second.id, png(400_000));
    // Its own old receipt doesn't count when it is replaced.
    await update(first.id, png(500_000));
    expect(await expenses.list()).toHaveLength(2);

    // A lower limit later on never gets in the way of a smaller receipt.
    vi.stubEnv("CLERQ_RECEIPT_STORAGE_MB", "0.1");
    await update(first.id, png(450_000));
    await expect(update(first.id, png(470_000))).rejects.toMatchObject({ code: full.code });
  }, 30_000);

  it("has no limit without the setting", async () => {
    vi.stubEnv("CLERQ_RECEIPT_STORAGE_MB", "");
    const { expenses } = callerFor("olive");
    for (let i = 0; i < 3; i += 1) await expenses.create(expense(png(1_000_000)));
    expect(await expenses.list()).toHaveLength(3);
  }, 30_000);

  it("sends the zip and the full export, up to a number of times in 10 minutes", async () => {
    await callerFor("olive").expenses.create(expense(png(2_000)));
    signedIn = sessionFor("olive");
    const receipts = await import("@/app/api/expenses/receipts/route");
    const everything = await import("@/app/api/export/route");

    const zip = await receipts.GET(receiptsRequest());
    expect(zip.status).toBe(200);
    const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    expect(Object.keys(files)).toEqual([expect.stringMatching(/ receipt\.png$/), "summary.csv"]);
    expect(strFromU8(files["summary.csv"])).toContain("Taxi");

    const json = await everything.GET(new Request("http://localhost/api/export"));
    expect(json.headers.get("content-disposition")).toMatch(/clerq-export-biz-.*\.json/);
    const data = (await json.json()) as { businessId: string; data: { expenses: unknown[] } };
    expect(data.businessId).toBe(bizId);
    expect(data.data.expenses).toHaveLength(1);

    for (let i = 1; i < 5; i += 1) {
      const res = await everything.GET(new Request("http://localhost/api/export"));
      expect(res.status).toBe(200);
      await res.body?.cancel();
    }
    const refused = await everything.GET(new Request("http://localhost/api/export"));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    await expect(callerFor("olive").dataExport.everything()).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
    });
    // Receipts have their own count.
    const again = await receipts.GET(receiptsRequest());
    expect(again.status).toBe(200);
    await again.body?.cancel();
  }, 30_000);
});

describe("requests, batches and lengths (#7213)", () => {
  const trpc = async (path: string, input: unknown, batch = false) => {
    const { GET } = await import("@/app/api/trpc/[trpc]/route");
    const query = new URLSearchParams({ input: JSON.stringify(input) });
    if (batch) query.set("batch", "1");
    return GET(new Request(`http://localhost/api/trpc/${path}?${query}`));
  };

  it("answers 429 after 600 requests in a minute, per person", async () => {
    signedIn = sessionFor("olive");
    expect((await trpc("clients.list", { json: {} })).status).toBe(200);
    for (let i = 1; i < 600; i += 1) takeUse(requestLimits("trpc", "olive"));

    const refused = await trpc("clients.list", { json: {} });
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("Too many requests - try again in 1 minute");

    signedIn = sessionFor("mike");
    expect((await trpc("clients.list", { json: {} })).status).toBe(200);
  });

  it("takes a batch of up to 20 calls", async () => {
    signedIn = sessionFor("olive");
    const batch = (size: number) =>
      trpc(
        Array.from({ length: size }, () => "clients.list").join(","),
        Object.fromEntries(Array.from({ length: size }, (_, i) => [i, { json: {} }])),
        true,
      );
    expect((await batch(MAX_BATCH_SIZE)).status).toBe(200);
    expect((await batch(MAX_BATCH_SIZE + 1)).status).toBe(400);
  });

  it("answers 429 after 120 files in a minute", async () => {
    signedIn = sessionFor("olive");
    const receipts = await import("@/app/api/expenses/receipts/route");
    for (let i = 0; i < 120; i += 1) takeUse(requestLimits("file", "olive"));
    const refused = await receipts.GET(new Request("http://localhost/api/expenses/receipts"));
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("refuses searches, amounts and lines longer than anyone types", async () => {
    const olive = callerFor("olive");
    const search = "x".repeat(201);
    const invoiceId = crypto.randomUUID();
    const badRequest = { code: "BAD_REQUEST" };
    await expect(olive.clients.list({ search })).rejects.toMatchObject(badRequest);
    await expect(olive.expenses.list({ search })).rejects.toMatchObject(badRequest);
    await expect(olive.invoices.list({ search })).rejects.toMatchObject(badRequest);
    await expect(olive.projects.list({ search })).rejects.toMatchObject(badRequest);
    await expect(olive.tasks.search({ search })).rejects.toMatchObject(badRequest);
    expect(await olive.clients.list({ search: "x".repeat(200) })).toEqual([]);

    const line = (description: string, amountMajor: string) =>
      lineInputSchema.safeParse({ description, amountMajor }).success;
    expect(line("x".repeat(10_000), "1500.00")).toBe(true);
    expect(line("x".repeat(10_001), "1500.00")).toBe(false);
    expect(line("Work", "1".repeat(41))).toBe(false);
    expect(
      creditNoteInputSchema.safeParse({
        invoiceId,
        lines: [{ invoiceLineId: crypto.randomUUID(), amountMajor: "1".repeat(41) }],
      }).success,
    ).toBe(false);
  });

  it("a list answers with at most 10,000 rows", async () => {
    await db.execute(sql`
      insert into client (business_id, name)
      select ${bizId}::uuid, 'Many ' || n from generate_series(1, ${MAX_LIST_ROWS + 5}) n
    `);
    expect(await callerFor("olive").clients.list({ search: "Many" })).toHaveLength(MAX_LIST_ROWS);
  }, 30_000);
});
