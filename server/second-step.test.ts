import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import { totp } from "@/e2e/totp";
import { getAdminAccess } from "@/modules/platform/second-step";

import { getAuth } from "./auth";
import { createCallerFactory, type TRPCContext } from "./trpc/init";
import { appRouter } from "./trpc/routers/_app";

// #7838: the second step at sign-in, through the real Better Auth handler.

const BASE = "http://localhost:3000";
const PASSWORD = "correct horse battery";

let pglite: PGlite;
let db: Db;
let address = 0;

// A browser: keeps its cookies, and has its own address so that Better Auth's
// limit per address stays out of the way.
function browser() {
  const jar = new Map<string, string>();
  return {
    jar,
    async call(path: string, body?: unknown) {
      address += 1;
      const res = await getAuth().handler(
        new Request(`${BASE}/api/auth${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            origin: BASE,
            "content-type": "application/json",
            "x-forwarded-for": `198.51.${Math.floor(address / 250)}.${address % 250}`,
            cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      for (const line of res.headers.getSetCookie()) {
        const [name, ...value] = line.split(";")[0].split("=");
        if (value.join("=") === "" || /max-age=0/i.test(line)) jar.delete(name);
        else jar.set(name, value.join("="));
      }
      const text = await res.text();
      return {
        status: res.status,
        location: res.headers.get("location"),
        body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
      };
    },
    signedIn: () => [...jar.keys()].some((name) => name.endsWith("session_token")),
  };
}

const signIn = (b: ReturnType<typeof browser>, email: string) =>
  b.call("/sign-in/email", { email, password: PASSWORD });

async function newAccount(email: string, withSecondStep = true) {
  const b = browser();
  expect((await b.call("/sign-up/email", { email, password: PASSWORD, name: "S" })).status).toBe(200);
  const [user] = await db.select().from(schema.user).where(eq(schema.user.email, email));
  if (!withSecondStep) return { user, key: "", codes: [] as string[], browser: b };
  const { body } = await b.call("/two-factor/enable", { password: PASSWORD });
  const key = new URL(String(body.totpURI)).searchParams.get("secret")!;
  // Not on before the first right code.
  expect(await signIn(browser(), email)).toMatchObject({ body: { token: expect.any(String) } });
  expect((await b.call("/two-factor/verify-totp", { code: totp(key) })).status).toBe(200);
  return { user, key, codes: body.backupCodes as string[], browser: b };
}

beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= "test-secret-second-step";
  process.env.BETTER_AUTH_URL ??= BASE;
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
});

beforeEach(async () => {
  await db.delete(schema.signInLimit);
});

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

describe("signing in with a second step", () => {
  it("needs the code after the password", async () => {
    const { key } = await newAccount("code@example.com");
    const b = browser();
    expect((await signIn(b, "code@example.com")).body).toMatchObject({ twoFactorRedirect: true });
    expect(b.signedIn()).toBe(false);

    const wrong = totp(key) === "000000" ? "111111" : "000000";
    expect((await b.call("/two-factor/verify-totp", { code: wrong })).status).toBe(401);
    expect(b.signedIn()).toBe(false);
    expect((await b.call("/two-factor/verify-totp", { code: totp(key) })).status).toBe(200);
    expect(b.signedIn()).toBe(true);
  });

  it("takes a recovery code once", async () => {
    const { codes } = await newAccount("recovery@example.com");
    expect(codes).toHaveLength(10);
    for (const status of [200, 401]) {
      const b = browser();
      await signIn(b, "recovery@example.com");
      const res = await b.call("/two-factor/verify-backup-code", { code: codes[0] });
      expect(res.status).toBe(status);
      expect(b.signedIn()).toBe(status === 200);
    }
  });

  it("the password alone does not finish connecting an app", async () => {
    const { key } = await newAccount("app@example.com");
    const registered = await browser().call("/mcp/register", {
      redirect_uris: ["http://localhost:9999/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      client_name: "Test",
    });
    const query = new URLSearchParams({
      client_id: String(registered.body.client_id),
      redirect_uri: "http://localhost:9999/callback",
      response_type: "code",
      scope: "openid",
      state: "s",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
    });
    const b = browser();
    expect((await b.call(`/mcp/authorize?${query}`)).location).toContain("/sign-in");
    const password = await signIn(b, "app@example.com");
    expect(password.body).toMatchObject({ twoFactorRedirect: true });
    expect(`${password.location} ${JSON.stringify(password.body)}`).not.toContain("/oauth/consent");

    const code = await b.call("/two-factor/verify-totp", { code: totp(key) });
    expect(`${code.location} ${JSON.stringify(code.body)}`).toContain("/oauth/consent");
  });

  it("turning it off needs the password, and those tries are counted", async () => {
    const { browser: b, user } = await newAccount("off@example.com");
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await b.call("/two-factor/disable", { password: "wrong password" })).status);
    }
    expect(statuses[0]).toBe(400);
    expect(statuses.at(-1)).toBe(429);
    await db.delete(schema.signInLimit);
    expect((await b.call("/two-factor/disable", { password: PASSWORD })).status).toBe(200);
    expect(
      await db.select().from(schema.twoFactor).where(eq(schema.twoFactor.userId, user.id)),
    ).toEqual([]);
  });
});

describe("platform admins", () => {
  const callAs = (userId: string) =>
    createCallerFactory(appRouter)({
      headers: new Headers(),
      session: { user: { id: userId }, session: { id: "s", userId } },
    } as unknown as TRPCContext).admin;

  async function makeAdmin(userId: string, secondStepDueAt?: Date) {
    await db.insert(schema.platformAdmin).values({ userId, secondStepDueAt });
  }

  it("get two weeks, then need the second step", async () => {
    const { user } = await newAccount("admin@example.com", false);
    expect(await getAdminAccess(db, user.id)).toBeNull();
    await makeAdmin(user.id);
    const access = await getAdminAccess(db, user.id);
    expect(access?.status).toBe("due");
    const days = ((access as { dueAt: Date }).dueAt.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeCloseTo(14, 1);
    await expect(callAs(user.id).stats()).resolves.toBeTruthy();

    await db
      .update(schema.platformAdmin)
      .set({ secondStepDueAt: new Date(0) })
      .where(eq(schema.platformAdmin.userId, user.id));
    await expect(callAs(user.id).stats()).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("with a second step, or with only Google, have access", async () => {
    const { user } = await newAccount("safe-admin@example.com");
    await makeAdmin(user.id, new Date(0));
    expect(await getAdminAccess(db, user.id)).toEqual({ status: "open" });

    await db.insert(schema.user).values({ id: "g", name: "G", email: "g@example.com" });
    await db
      .insert(schema.account)
      .values({ id: "ga", accountId: "1", providerId: "google", userId: "g" });
    await makeAdmin("g", new Date(0));
    expect(await getAdminAccess(db, "g")).toEqual({ status: "open" });
  });
});
