import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";

import { getAuth } from "./auth";
import { clientIpOptions, SIGN_IN_BURST, takeSignInTry } from "./sign-in-limit";

// #7263: password tries are limited per account. These run the real Better Auth
// handler on PGlite, with another IP address for every request.

const BASE = "http://localhost:3000";
const OWNER = "owner@example.com";
const OTHER = "other@example.com";
const PASSWORD = "correct horse battery";

let pglite: PGlite;
let db: Db;
let address = 0;

function post(path: string, body: unknown, cookie = "") {
  address += 1;
  return getAuth().handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: "POST",
      headers: {
        origin: BASE,
        "content-type": "application/json",
        "x-forwarded-for": `198.51.100.${address % 250}`,
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

const signIn = (email: string, password: string, cookie?: string) =>
  post("/sign-in/email", { email, password }, cookie);

function deviceCookie(res: Response) {
  const line = res.headers.getSetCookie().find((c) => c.includes("known_device="));
  return line?.split(";")[0] ?? "";
}

async function useUp(email: string) {
  const answers = await Promise.all(
    Array.from({ length: SIGN_IN_BURST + 5 }, () => signIn(email, "wrong password")),
  );
  return answers.map((res) => res.status);
}

beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= "test-secret-sign-in-limit";
  process.env.BETTER_AUTH_URL ??= BASE;
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  for (const email of [OWNER, OTHER]) {
    const res = await post("/sign-up/email", { email, password: PASSWORD, name: email });
    expect(res.status).toBe(200);
  }
}, 60_000);

beforeEach(async () => {
  await db.delete(schema.signInLimit);
});

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

describe("password tries per account", () => {
  it("lets ten tries through, also when they arrive together from many addresses", async () => {
    const statuses = await useUp(OWNER);
    expect(statuses.filter((s) => s === 401)).toHaveLength(SIGN_IN_BURST);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);

    // The right password waits too, or the answer would confirm a guess.
    const res = await signIn(OWNER, PASSWORD);
    expect(res.status).toBe(429);
    const wait = Number(res.headers.get("retry-after"));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60);
    expect(((await res.json()) as { message: string }).message).toContain(`${wait} second`);
  });

  it("counts one address however it is written, and other accounts on their own", async () => {
    await useUp(OWNER);
    expect((await signIn("OWNER@Example.com", PASSWORD)).status).toBe(429);
    expect((await signIn(OTHER, PASSWORD)).status).toBe(200);
  });

  it("answers the same for an address without an account", async () => {
    const statuses = await useUp("nobody@example.com");
    expect(statuses.filter((s) => s === 401)).toHaveLength(SIGN_IN_BURST);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
  });

  it("allows one more try each minute", async () => {
    await useUp(OWNER);
    await db
      .update(schema.signInLimit)
      .set({ usedUntil: sql`${schema.signInLimit.usedUntil} - interval '1 minute'` });
    expect((await signIn(OWNER, "wrong password")).status).toBe(401);
    expect((await signIn(OWNER, "wrong password")).status).toBe(429);
  });

  it("forgets earlier mistakes after a correct password", async () => {
    for (let i = 0; i < 3; i++) await signIn(OWNER, "wrong password");
    expect((await signIn(OWNER, PASSWORD)).status).toBe(200);
    expect(await db.select().from(schema.signInLimit)).toHaveLength(0);
  });

  it("keeps a browser that signed in before out of a stranger's count", async () => {
    const cookie = deviceCookie(await signIn(OWNER, PASSWORD));
    expect(cookie).not.toBe("");
    await useUp(OWNER);
    expect((await signIn(OWNER, PASSWORD)).status).toBe(429);
    expect((await signIn(OWNER, PASSWORD, cookie)).status).toBe(200);

    // It has a limit of its own.
    for (let i = 0; i < SIGN_IN_BURST; i++) await signIn(OWNER, "wrong password", cookie);
    expect((await signIn(OWNER, PASSWORD, cookie)).status).toBe(429);
  });

  it("gives no extra tries for another account's cookie or a changed one", async () => {
    const cookie = deviceCookie(await signIn(OTHER, PASSWORD));
    await useUp(OWNER);
    expect((await signIn(OWNER, PASSWORD, cookie)).status).toBe(429);

    const own = deviceCookie(await signIn(OTHER, PASSWORD));
    await useUp(OTHER);
    const [name, value] = own.split("=");
    const changed = `${name}=${value.startsWith("a") ? "b" : "a"}${value.slice(1)}`;
    expect((await signIn(OTHER, PASSWORD, changed)).status).toBe(429);
  });

  it("counts tries at the current password too (#7209)", async () => {
    const res = await signIn(OTHER, PASSWORD);
    const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const change = (currentPassword: string) =>
      post(
        "/change-password",
        { currentPassword, newPassword: PASSWORD, revokeOtherSessions: true },
        cookie,
      );
    const statuses = await Promise.all(
      Array.from({ length: SIGN_IN_BURST + 3 }, async () => (await change("wrong password")).status),
    );
    expect(statuses.filter((s) => s === 400)).toHaveLength(SIGN_IN_BURST);
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
    expect((await change(PASSWORD)).status).toBe(429);

    await db.delete(schema.signInLimit);
    await change("wrong password");
    expect((await change(PASSWORD)).status).toBe(200);
    expect(await db.select().from(schema.signInLimit)).toHaveLength(0);
  });

  it("stores no address, and removes rows that have run out", async () => {
    await signIn(OWNER, "wrong password");
    const [row] = await db.select().from(schema.signInLimit);
    expect(row.key).not.toContain("owner");
    await db
      .update(schema.signInLimit)
      .set({ usedUntil: sql`now() - interval '1 second'` })
      .where(eq(schema.signInLimit.key, row.key));
    expect(await takeSignInTry(db, "another")).toBe(0);
    const left = await db.select().from(schema.signInLimit);
    expect(left.map((r) => r.key)).toEqual(["another"]);
  });
});

describe("clientIpOptions", () => {
  it("changes nothing when the settings are missing or empty", () => {
    expect(clientIpOptions({})).toEqual({});
    expect(clientIpOptions({ CLERQ_TRUSTED_PROXIES: "", CLERQ_CLIENT_IP_HEADER: "" })).toEqual({});
  });

  it("reads the proxies and the header", () => {
    expect(
      clientIpOptions({
        CLERQ_TRUSTED_PROXIES: "10.0.0.0/24, 192.0.2.10,",
        CLERQ_CLIENT_IP_HEADER: " X-Real-IP ",
      }),
    ).toEqual({ trustedProxies: ["10.0.0.0/24", "192.0.2.10"], ipAddressHeaders: ["x-real-ip"] });
  });
});
