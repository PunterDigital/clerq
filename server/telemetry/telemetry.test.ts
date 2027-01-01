import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import { resetUsage, takeUse, telemetryLimits } from "@/server/usage-limit";

import { getInstallTotals, removeOldInstalls, saveReport } from "./receive";
import { reportSchema, userRange, type Report } from "./report";
import {
  getTelemetryOverview,
  getTelemetrySettings,
  sendDueReport,
  setTelemetryDetails,
  setTelemetryEnabled,
} from "./send";

// The daily report of an install (#8161): what goes out, when, and what the
// other side keeps of it.

const { instanceSettings, telemetryInstall } = schema;
const CLOUD = "https://app.useclerq.net";

let pglite: PGlite;
let db: Db;

beforeAll(async () => {
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  await db.insert(schema.user).values({ id: "u1", name: "Jane Doe", email: "jane@example.com" });
  await db.insert(schema.business).values({ name: "Jane's Studio", currency: "EUR" });
}, 60_000);

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

beforeEach(async () => {
  vi.stubEnv("CLERQ_VERSION", "1.12.0");
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3000");
  vi.stubEnv("CLERQ_TELEMETRY", "");
  await db.delete(instanceSettings);
  await db.delete(telemetryInstall);
  resetUsage();
});

afterEach(() => vi.unstubAllEnvs());

function sink(answer: () => Promise<Response> = async () => new Response(null, { status: 204 })) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer();
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

// The first sweep only makes the number; a day later the first report is due.
async function makeDue(deps: { fetch: typeof fetch }) {
  expect(await sendDueReport(db, deps)).toBe("not due");
  await db.update(instanceSettings).set({ telemetryNextAt: sql`now() - interval '1 minute'` });
}

describe("sending", () => {
  it("sends a random number and the version, and nothing else", async () => {
    const { calls, fetch } = sink();
    await makeDue({ fetch });
    expect(calls).toHaveLength(0);
    expect(await sendDueReport(db, { fetch })).toBe("sent");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${CLOUD}/api/telemetry`);
    expect(calls[0].init.headers).toEqual({ "content-type": "application/json" });
    const body = JSON.parse(String(calls[0].init.body));
    expect(Object.keys(body).sort()).toEqual(["installId", "version"]);
    expect(body.version).toBe("1.12.0");
    expect(body.installId).toBe((await getTelemetrySettings(db)).installId);
  });

  it("adds exactly these details once they are switched on", async () => {
    const { calls, fetch } = sink();
    await setTelemetryDetails(db, true);
    await makeDue({ fetch });
    await sendDueReport(db, { fetch });
    const text = String(calls[0].init.body);
    const body = JSON.parse(text);
    expect(Object.keys(body).sort()).toEqual(["details", "installId", "version"]);
    expect(Object.keys(body.details).sort()).toEqual([
      "architecture",
      "databaseVersion",
      "os",
      "serverType",
      "users",
    ]);
    expect(body.details.users).toBe("1");
    expect(text).not.toMatch(/jane|studio|localhost/i);
    // What the settings page shows, and what the other side accepts.
    const shown = await getTelemetryOverview(db);
    expect({ ...shown.basic, details: shown.extra }).toEqual(body);
    expect(reportSchema.parse(body)).toEqual(body);
  });

  it("reports once a day, also from two servers at the same time", async () => {
    const { calls, fetch } = sink();
    await makeDue({ fetch });
    await Promise.all([sendDueReport(db, { fetch }), sendDueReport(db, { fetch })]);
    expect(await sendDueReport(db, { fetch })).toBe("not due");
    expect(calls).toHaveLength(1);
  });

  it("keeps quiet when the address can't be reached, and waits a day", async () => {
    const log = vi.spyOn(console, "error");
    const { calls, fetch } = sink(async () => {
      throw new Error("offline");
    });
    await makeDue({ fetch });
    expect(await sendDueReport(db, { fetch })).toBe("failed");
    expect(await sendDueReport(db, { fetch })).toBe("not due");
    expect(calls).toHaveLength(1);
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    ["the environment says so", () => vi.stubEnv("CLERQ_TELEMETRY", "0")],
    ["the build has no release version", () => vi.stubEnv("CLERQ_VERSION", "")],
    ["this is the managed cloud", () => vi.stubEnv("BETTER_AUTH_URL", CLOUD)],
    ["the setting is off", () => setTelemetryEnabled(db, false)],
  ])("sends nothing when %s", async (_, turnOff) => {
    const { calls, fetch } = sink();
    await makeDue({ fetch });
    await turnOff();
    expect(await sendDueReport(db, { fetch })).toBe("off");
    expect(calls).toHaveLength(0);
  });

  it("forgets the number when it is switched off", async () => {
    const { fetch } = sink();
    await makeDue({ fetch });
    const before = (await getTelemetrySettings(db)).installId;
    await setTelemetryEnabled(db, false);
    expect((await getTelemetrySettings(db)).installId).toBeNull();
    await setTelemetryEnabled(db, true);
    expect(await sendDueReport(db, { fetch })).toBe("not due");
    const after = (await getTelemetrySettings(db)).installId;
    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
  });
});

describe("receiving", () => {
  const post = async (body: string, ip: string) => {
    const { POST } = await import("@/app/api/telemetry/route");
    return POST(
      new Request(`${CLOUD}/api/telemetry`, {
        method: "POST",
        headers: { "x-forwarded-for": ip },
        body,
      }),
    );
  };
  const report = (over: Partial<Report> = {}): Report => ({
    installId: crypto.randomUUID(),
    version: "1.12.0",
    ...over,
  });
  const details: Report["details"] = {
    os: "linux",
    architecture: "x64",
    serverType: "docker",
    databaseVersion: "17",
    users: "2-5",
  };

  it("exists on the managed cloud only", async () => {
    expect((await post(JSON.stringify(report()), "203.0.113.1")).status).toBe(404);
    vi.stubEnv("BETTER_AUTH_URL", CLOUD);
    expect((await post(JSON.stringify(report()), "203.0.113.1")).status).toBe(204);
  });

  it("takes what an install sends, and keeps no address", async () => {
    const { calls, fetch } = sink();
    await setTelemetryDetails(db, true);
    await makeDue({ fetch });
    await sendDueReport(db, { fetch });
    vi.stubEnv("BETTER_AUTH_URL", CLOUD);
    expect((await post(String(calls[0].init.body), "203.0.113.2")).status).toBe(204);
    const rows = await db.select().from(telemetryInstall);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]).sort()).toEqual([
      "architecture",
      "databaseVersion",
      "firstSeenOn",
      "installId",
      "lastSeenOn",
      "os",
      "serverType",
      "users",
      "version",
    ]);
    expect(JSON.stringify(rows)).not.toContain("203.0.113.2");
  });

  it("refuses anything that isn't a report", async () => {
    vi.stubEnv("BETTER_AUTH_URL", CLOUD);
    for (const body of [
      "",
      "not json",
      JSON.stringify({ ...report(), installId: "1" }),
      JSON.stringify({ ...report(), version: "<script>" }),
      JSON.stringify({ ...report(), details: { ...details, os: "Jane's computer" } }),
      JSON.stringify({ ...report(), filler: "x".repeat(5_000) }),
    ]) {
      expect((await post(body, "203.0.113.3")).status).toBe(400);
    }
    expect(await db.$count(telemetryInstall)).toBe(0);
  });

  it("limits how often one sender can report", async () => {
    vi.stubEnv("BETTER_AUTH_URL", CLOUD);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i += 1) {
      statuses.push((await post(JSON.stringify(report()), "203.0.113.4")).status);
    }
    expect(statuses.filter((status) => status === 204)).toHaveLength(20);
    expect(statuses[20]).toBe(429);
    expect((await post(JSON.stringify(report()), "203.0.113.5")).status).toBe(204);
  });

  it("lets a sender report again an hour later", () => {
    const now = Date.now();
    for (let i = 0; i < 20; i += 1) expect(takeUse(telemetryLimits("a"), now)).toBe(0);
    expect(takeUse(telemetryLimits("a"), now)).toBe(3600);
    expect(takeUse(telemetryLimits("a"), now + 60 * 60 * 1000)).toBe(0);
  });

  it("has room for a limited number of new installs a day", async () => {
    await db.execute(
      sql`insert into telemetry_install (install_id, version) select gen_random_uuid(), '1.0.0' from generate_series(1, 500)`,
    );
    expect(await saveReport(db, report())).toBe(false);
    const [known] = await db.select().from(telemetryInstall).limit(1);
    expect(await saveReport(db, report({ installId: known.installId }))).toBe(true);
  });

  it("counts an install once and drops details it no longer sends", async () => {
    const mine = report({ details });
    await saveReport(db, mine);
    await saveReport(db, { installId: mine.installId, version: "1.13.0" });
    const rows = await db.select().from(telemetryInstall);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ version: "1.13.0", os: null, users: null });
  });

  it("totals the last seven days and removes installs after 90", async () => {
    const [active, quiet, gone] = [report({ details }), report(), report()];
    for (const r of [active, quiet, gone]) await saveReport(db, r);
    const age = (r: Report, days: number) =>
      db
        .update(telemetryInstall)
        .set({ lastSeenOn: sql`current_date - ${days}::int` })
        .where(eq(telemetryInstall.installId, r.installId));
    await age(quiet, 7);
    await age(gone, 91);
    const totals = await getInstallTotals(db);
    expect(totals.total).toBe(1);
    expect(totals.groups.find((g) => g.label === "Operating system")?.rows).toEqual([
      { value: "linux", installs: 1 },
    ]);
    await removeOldInstalls(db);
    expect(await db.$count(telemetryInstall)).toBe(2);
  });
});

it("names a range, never the number of users", () => {
  expect([0, 1, 2, 5, 6, 20, 21, 100, 101].map(userRange)).toEqual([
    "1", "1", "2-5", "2-5", "6-20", "6-20", "21-100", "21-100", "more than 100",
  ]);
});
