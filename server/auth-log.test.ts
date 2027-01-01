import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { POST as runCron } from "@/app/api/cron/run/route";
import { POST as mcp } from "@/app/api/mcp/route";
import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import { totp } from "@/e2e/totp";
import { listAccountEvents, listEvents } from "@/modules/history/service";

import { apiRoute } from "./api/v1";
import { getAuth } from "./auth";
import { accountKey } from "./sign-in-limit";

// #7244 and #8761, through the real Better Auth handler and the real routes.

const BASE = "http://localhost:3000";
const EMAIL = "logged@example.com";
const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "another horse battery";

let pglite: PGlite;
let db: Db;
let userId = "";
let address = 0;
const jar = new Map<string, string>();
const info = vi.spyOn(console, "info").mockImplementation(() => {});

// Another address each time, so the limit per address stays out of the way.
const ip = () => `198.51.100.${address}`;

async function call(path: string, body: unknown, cookies = jar) {
  address += 1;
  const res = await getAuth().handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: {
        origin: BASE,
        "content-type": "application/json",
        "x-forwarded-for": ip(),
        cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
      },
      body: JSON.stringify(body),
    }),
  );
  for (const line of res.headers.getSetCookie()) {
    const [name, ...value] = line.split(";")[0].split("=");
    if (/max-age=0/i.test(line)) cookies.delete(name);
    else cookies.set(name, value.join("="));
  }
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const written = () => info.mock.calls.map(([line]) => String(line));
const lines = () => written().map((line) => JSON.parse(line) as Record<string, unknown>);
const ownHistory = async () =>
  (await listAccountEvents(db, userId, { page: 1, pageSize: 50 })).items;

beforeAll(async () => {
  vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-auth-log");
  vi.stubEnv("BETTER_AUTH_URL", BASE);
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
});

beforeEach(async () => {
  info.mockClear();
  await db.delete(schema.signInLimit);
});

afterAll(async () => {
  setTestDb(undefined);
  vi.unstubAllEnvs();
  info.mockRestore();
  await pglite.close();
});

describe("the sign-in log", () => {
  it("a sign-up and sign-ins, with the person, the address and the time", async () => {
    await call("/sign-up/email", { email: EMAIL, password: PASSWORD, name: "L" });
    [{ id: userId }] = await db.select().from(schema.user).where(eq(schema.user.email, EMAIL));
    expect(lines()).toEqual([
      { log: "auth", at: expect.any(String), event: "sign_up", ok: true, userId, ip: ip() },
    ]);
    await call("/sign-in/email", { email: EMAIL, password: PASSWORD });
    expect(lines()[1]).toMatchObject({ event: "sign_in", ok: true, userId, ip: ip() });
  });

  it("a refused sign-in names the account by its hash only", async () => {
    for (const email of [EMAIL, "nobody@example.com"]) {
      info.mockClear();
      const password = "a wrong password";
      expect((await call("/sign-in/email", { email, password }, new Map())).status).toBe(401);
      expect(lines()).toEqual([
        {
          log: "auth",
          at: expect.any(String),
          event: "sign_in",
          ok: false,
          reason: "INVALID_EMAIL_OR_PASSWORD",
          emailHash: accountKey(email),
          ip: ip(),
        },
      ]);
      expect(written().join()).not.toContain(email);
      expect(written().join()).not.toContain(password);
    }
  });

  it("too many tries", async () => {
    await db
      .insert(schema.signInLimit)
      .values({ key: `account:${accountKey(EMAIL)}`, usedUntil: new Date(Date.now() + 3_600_000) });
    expect(
      (await call("/sign-in/email", { email: EMAIL, password: PASSWORD }, new Map())).status,
    ).toBe(429);
    expect(lines()).toMatchObject([
      { event: "sign_in", ok: false, reason: "TOO_MANY_SIGN_IN_TRIES" },
    ]);
  });

  it("refused API keys, with no more of them than the list shows", async () => {
    const key = `clq_${"abcdefgh".repeat(5)}`;
    const headers = { authorization: `Bearer ${key}`, "x-forwarded-for": "203.0.113.9" };
    const api = apiRoute(async () => ({}));
    expect((await api(new Request(`${BASE}/api/v1/clients`, { headers }))).status).toBe(401);
    expect((await mcp(new Request(`${BASE}/api/mcp`, { method: "POST", headers }))).status).toBe(401);
    const line = {
      log: "auth",
      at: expect.any(String),
      event: "api_key",
      ok: false,
      keyPrefix: "clq_abcdefgh",
      ip: "203.0.113.9",
    };
    expect(lines()).toEqual([line, line]);

    info.mockClear();
    await api(
      new Request(`${BASE}/api/v1/clients`, { headers: { authorization: "Bearer my-password" } }),
    );
    expect(lines()).toMatchObject([{ event: "api_key", ok: false }]);
    expect(written().join()).not.toContain("my-pass");
  });

  it("a refused cron token", async () => {
    vi.stubEnv("CLERQ_CRON_TOKEN", "the-right-token");
    const res = await runCron(
      new Request(`${BASE}/api/cron/run`, {
        method: "POST",
        headers: { authorization: "Bearer the-wrong-token" },
      }),
    );
    expect(res.status).toBe(401);
    expect(lines()).toMatchObject([{ event: "cron_token", ok: false }]);
    expect(written().join()).not.toContain("wrong-token");
  });
});

describe("changes to someone's own sign-in", () => {
  it("are logged, and kept in their own history", async () => {
    await call("/sign-in/email", { email: EMAIL, password: PASSWORD });
    const wrong = { currentPassword: "not this one", newPassword: NEW_PASSWORD };
    await call("/change-password", wrong);
    await call("/change-password", { ...wrong, currentPassword: PASSWORD });

    const { body } = await call("/two-factor/enable", { password: NEW_PASSWORD });
    const secret = new URL(String(body.totpURI)).searchParams.get("secret")!;
    const badCode = totp(secret) === "000000" ? "111111" : "000000";
    await call("/two-factor/verify-totp", { code: badCode });
    await call("/two-factor/verify-totp", { code: totp(secret) });
    // Asked again while it is on: changes nothing.
    await call("/two-factor/verify-totp", { code: totp(secret) });

    // Another browser: a wrong code, then the right one.
    const other = new Map<string, string>();
    await call("/sign-in/email", { email: EMAIL, password: NEW_PASSWORD }, other);
    await call("/two-factor/verify-totp", { code: badCode }, other);
    await call("/two-factor/verify-totp", { code: totp(secret) }, other);

    await call("/two-factor/disable", { password: NEW_PASSWORD });

    expect(lines().map(({ event, ok, userId: id }) => [event, ok, id])).toEqual([
      ["sign_in", true, userId],
      ["password_change", false, userId],
      ["password_change", true, userId],
      ["second_step_on", false, userId],
      ["second_step_on", true, userId],
      ["sign_in", true, userId],
      ["second_step", false, undefined],
      ["second_step", true, userId],
      ["second_step_off", true, userId],
    ]);
    for (const secretText of [PASSWORD, NEW_PASSWORD, secret, badCode]) {
      expect(written().join()).not.toContain(secretText);
    }

    const history = await ownHistory();
    expect(history.map(({ who, what }) => [who, what])).toEqual([
      [null, "Second step turned off"],
      [null, "Second step turned on"],
      [null, "Password changed"],
    ]);
    expect(history[0].ipAddress).toBe(ip());
    // Nobody else's business, platform admins included.
    expect((await listEvents(db, null, { page: 1, pageSize: 50 })).total).toBe(0);
    expect((await listAccountEvents(db, "someone-else", { page: 1, pageSize: 50 })).total).toBe(0);
  });

  it("a row that can't be written doesn't break the change", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await pglite.exec(
      `alter table security_event add constraint refuse check (action <> 'account.password_changed') not valid`,
    );
    try {
      const change = { currentPassword: NEW_PASSWORD, newPassword: PASSWORD };
      expect((await call("/change-password", change)).status).toBe(200);
      expect(error.mock.calls.join()).toContain("Account history failed");
    } finally {
      await pglite.exec(`alter table security_event drop constraint refuse`);
      error.mockRestore();
    }
  });
});
