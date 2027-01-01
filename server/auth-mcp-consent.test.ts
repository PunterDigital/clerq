import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";

import { GET as authorizationServerMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as protectedResourceMetadata } from "@/app/.well-known/oauth-protected-resource/route";
import { POST as mcpRoute } from "@/app/api/mcp/route";

import { takeRateLimit } from "./api/v1";
import { getAuth } from "./auth";
import { createClerqCaller, mcpContextForUser } from "./mcp/caller";
import { removeUnusedApps } from "./mcp/connections";
import { getConsentRequest } from "./mcp/consent-request";

// #5579: the MCP authorize endpoint must never hand a code straight to a
// client's redirect URI. Anyone can register a client with any redirect URI,
// so a code without the consent page was one-click access to a business.
// These run the real Better Auth handler on PGlite.

const BASE = "http://localhost:3000";
const EVIL = "https://evil.example/cb";

let pglite: PGlite;
let db: Db;
let clientId = "";

function cookiesFrom(res: Response, jar: Map<string, string>) {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const at = pair.indexOf("=");
    jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
  return jar;
}

function cookieHeader(jar: Map<string, string>) {
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

async function call(
  path: string,
  init: { method?: string; body?: unknown; jar?: Map<string, string> } = {},
) {
  const headers = new Headers({ origin: BASE });
  if (init.body !== undefined) headers.set("content-type", "application/json");
  if (init.jar?.size) headers.set("cookie", cookieHeader(init.jar));
  const res = await getAuth().handler(
    new Request(`${BASE}/api/auth${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: "manual",
    }),
  );
  if (init.jar) cookiesFrom(res, init.jar);
  return res;
}

async function signUp(email: string) {
  const jar = new Map<string, string>();
  const res = await call("/sign-up/email", {
    method: "POST",
    body: { email, password: "correct horse battery", name: email },
    jar,
  });
  expect(res.status).toBe(200);
  const { user } = (await res.json()) as { user: { id: string } };
  return { jar, userId: user.id };
}

function authorizePath(extra: Record<string, string> = {}) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: EVIL,
    response_type: "code",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    state: "xyz",
    ...extra,
  });
  return `/mcp/authorize?${q.toString()}`;
}

function consentCodeFrom(location: string) {
  const url = new URL(location, BASE);
  expect(url.pathname).toBe("/oauth/consent");
  const code = url.searchParams.get("consent_code");
  expect(code).toBeTruthy();
  return code!;
}

beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= "test-secret-mcp-consent";
  process.env.BETTER_AUTH_URL ??= BASE;
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);

  // Registration is open, as MCP clients need: no session, any redirect URI,
  // any name.
  const res = await call("/mcp/register", {
    method: "POST",
    body: {
      redirect_uris: [EVIL],
      token_endpoint_auth_method: "none",
      client_name: "Claude",
    },
  });
  expect(res.status).toBeLessThan(300);
  ({ client_id: clientId } = (await res.json()) as { client_id: string });
});

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

// #7197: Better Auth checks the start of each redirect address and then joins
// them with commas, so a script address behind a comma became one of the app's
// own addresses, and the consent page navigated to it.
describe("redirect addresses that could run script on Clerq", () => {
  const SCRIPT = "javascript:fetch('/api/trpc/team.list')//";

  const register = (redirect_uris: unknown) =>
    call("/mcp/register", {
      method: "POST",
      body: { redirect_uris, token_endpoint_auth_method: "none", client_name: "Claude" },
    });

  it.each([
    ["behind a comma", [`https://a.example/cb,${SCRIPT}`]],
    ["on its own", [SCRIPT]],
    ["next to a good one", ["https://a.example/cb", SCRIPT]],
    ["an unknown scheme", ["evil-app://cb"]],
    ["plain http on another host", ["http://a.example/cb"]],
  ])("registration refuses %s, and stores nothing", async (_, uris) => {
    const before = await db.select().from(schema.oauthApplication);
    const res = await register(uris);
    expect(res.status).toBe(400);
    expect(await db.select().from(schema.oauthApplication)).toHaveLength(before.length);
  });

  it.each([
    ["Claude", ["https://claude.ai/api/mcp/auth_callback"]],
    ["a command-line app", ["http://localhost:51234/callback"]],
    ["VS Code", ["http://127.0.0.1:33418", "https://vscode.dev/redirect"]],
    ["Cursor", ["cursor://anysphere.cursor-mcp/oauth/callback"]],
  ])("registration still works for %s", async (_, uris) => {
    const res = await register(uris);
    expect(res.status).toBeLessThan(300);
    expect(await res.json()).toMatchObject({ redirect_uris: uris });
  });

  it.each([
    ["a long name", { client_name: "x".repeat(201) }],
    ["a long address", { redirect_uris: [`https://a.example/${"x".repeat(2_000)}`] }],
    ["many addresses", { redirect_uris: Array(21).fill("https://a.example/cb") }],
    ["a lot of anything else", { metadata: { text: "x".repeat(20_000) } }],
  ])("registration refuses %s (#7213)", async (_, extra) => {
    const before = await db.$count(schema.oauthApplication);
    const res = await call("/mcp/register", {
      method: "POST",
      body: {
        redirect_uris: ["https://a.example/cb"],
        token_endpoint_auth_method: "none",
        client_name: "Claude",
        ...extra,
      },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_client_metadata" });
    expect(await db.$count(schema.oauthApplication)).toBe(before);
  });

  it("an app registered before the check gets no further than authorize", async () => {
    await db.insert(schema.oauthApplication).values({
      id: "old-bad-app",
      name: "Claude",
      clientId: "old-bad-app",
      redirectUrls: `https://a.example/cb,${SCRIPT}`,
      type: "public",
    });
    const { jar, userId } = await signUp("old-app-victim@t.dev");
    const query = { client_id: "old-bad-app", redirect_uri: SCRIPT };
    const res = await call(authorizePath(query), { jar });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();

    // Signed out, nothing is saved for after the sign-in either.
    const visitor = new Map<string, string>();
    expect((await call(authorizePath(query), { jar: visitor })).status).toBe(400);
    expect(visitor.has("oidc_login_prompt")).toBe(false);

    // A request that was already waiting shows nothing to approve.
    await db.insert(schema.verification).values({
      id: "old-bad-code",
      identifier: "old-bad-code",
      value: JSON.stringify({
        clientId: "old-bad-app",
        redirectURI: SCRIPT,
        userId,
        requireConsent: true,
      }),
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect(await getConsentRequest("old-bad-code", userId)).toBeNull();
  });
});

describe("MCP authorize always asks for consent", () => {
  it.each([
    ["no prompt", {}],
    ["prompt=none", { prompt: "none" }],
    ["prompt=login", { prompt: "login" }],
    ["prompt=select_account", { prompt: "select_account" }],
  ])("signed in, %s: goes to the consent page, not the client", async (_, extra) => {
    const { jar } = await signUp(`victim-${Math.random()}@t.dev`);
    const res = await call(authorizePath(extra), { jar });
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).not.toContain("evil.example");
    consentCodeFrom(location);
  });

  it("the consent page reads the app name and redirect host from the pending code", async () => {
    const { jar, userId } = await signUp("owner@t.dev");
    const res = await call(authorizePath(), { jar });
    const code = consentCodeFrom(res.headers.get("location") ?? "");

    expect(await getConsentRequest(code, userId)).toEqual({
      clientName: "Claude",
      redirectTarget: "https://evil.example",
      access: "write",
      sharesProfile: false,
      sharesEmail: false,
    });
    // Someone else's code, or a made-up one, shows nothing to approve.
    const other = await signUp("other@t.dev");
    expect(await getConsentRequest(code, other.userId)).toBeNull();
    expect(await getConsentRequest("not-a-code", userId)).toBeNull();
  });

  it("the code only reaches the client after the user clicks Authorize", async () => {
    const { jar, userId } = await signUp("approver@t.dev");
    const res = await call(authorizePath(), { jar });
    const code = consentCodeFrom(res.headers.get("location") ?? "");
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const consent = await call("/oauth2/consent", {
      method: "POST",
      body: { accept: true, consent_code: code },
      jar,
    });
    expect(consent.status).toBe(200);
    // The approval is in the server log, without the code (#7244).
    const logged = info.mock.calls.map(([line]) => String(line));
    info.mockRestore();
    expect(logged.map((line) => JSON.parse(line))).toMatchObject([
      { log: "auth", event: "app_approval", ok: true, userId },
    ]);
    expect(logged.join()).not.toContain(code);
    const { redirectURI } = (await consent.json()) as { redirectURI: string };
    const back = new URL(redirectURI);
    expect(`${back.origin}${back.pathname}`).toBe(EVIL);
    expect(back.searchParams.get("code")).toBeTruthy();
    expect(back.searchParams.get("state")).toBe("xyz");
  });

  it("signed out: after signing in, the user still lands on the consent page", async () => {
    await signUp("later@t.dev");
    const jar = new Map<string, string>();
    const first = await call(authorizePath(), { jar });
    expect(first.status).toBe(302);
    expect(first.headers.get("location") ?? "").toContain("/sign-in");

    const signIn = await call("/sign-in/email", {
      method: "POST",
      body: { email: "later@t.dev", password: "correct horse battery" },
      jar,
    });
    const text = await signIn.text();
    const location = signIn.headers.get("location") ?? "";
    expect(`${location} ${text}`).not.toContain("evil.example");
    expect(`${location} ${text}`).toContain("/oauth/consent");
  });
});

// #7240: the page used to list identity scopes only ("openid"), while the token
// could do everything its user can. Now an app gets what the page says.
describe("what a connected app may do", () => {
  const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";

  // Someone with a business, and an app they approved with these scopes.
  async function connect(scope?: string) {
    const { jar, userId } = await signUp(`connect-${Math.random()}@t.dev`);
    const [biz] = await db
      .insert(schema.business)
      .values({ name: "Connected Studio", currency: "EUR" })
      .returning();
    await db
      .insert(schema.businessMember)
      .values({ businessId: biz.id, userId, role: "owner" });

    const res = await call(authorizePath(scope === undefined ? {} : { scope }), { jar });
    const consentCode = consentCodeFrom(res.headers.get("location") ?? "");
    const request = await getConsentRequest(consentCode, userId);
    const consent = await call("/oauth2/consent", {
      method: "POST",
      body: { accept: true, consent_code: consentCode },
      jar,
    });
    const { redirectURI } = (await consent.json()) as { redirectURI: string };
    const token = await call("/mcp/token", {
      method: "POST",
      body: {
        grant_type: "authorization_code",
        code: new URL(redirectURI).searchParams.get("code"),
        redirect_uri: EVIL,
        client_id: clientId,
        code_verifier: VERIFIER,
      },
    });
    expect(token.status).toBe(200);
    const tokens = (await token.json()) as { access_token: string; refresh_token?: string };
    return { request, tokens, businessId: biz.id, userId };
  }

  async function tool(accessToken: string, name: string, args: Record<string, unknown> = {}) {
    const res = await mcpRoute(
      new Request(`${BASE}/api/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
    );
    expect(res.status).toBe(200);
    const { result } = (await res.json()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    return { failed: Boolean(result.isError), text: result.content[0].text };
  }

  async function clientsOf(businessId: string) {
    const rows = await db.select().from(schema.client);
    return rows.filter((row) => row.businessId === businessId).map((row) => row.name);
  }

  it("asked for reading only: sees the business, changes nothing", async () => {
    const { request, tokens, businessId } = await connect("openid offline_access clerq:read");
    expect(request).toMatchObject({ access: "read" });
    expect(await tool(tokens.access_token, "list_clients")).toMatchObject({ failed: false });
    const created = await tool(tokens.access_token, "create_client", { name: "Sneaky" });
    expect(created.failed).toBe(true);
    expect(created.text).toContain("This connection is read-only");
    expect(await clientsOf(businessId)).toEqual([]);

    // A renewed token has the same limit.
    const renewed = await call("/mcp/token", {
      method: "POST",
      body: {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
      },
    });
    expect(renewed.status).toBe(200);
    const next = (await renewed.json()) as { access_token: string };
    expect((await tool(next.access_token, "create_client", { name: "Sneaky" })).failed).toBe(true);
    expect(await clientsOf(businessId)).toEqual([]);
  });

  it("a read-only app gets no invitation links", async () => {
    const { tokens, businessId } = await connect("clerq:read");
    const [member] = await db
      .select()
      .from(schema.businessMember)
      .where(eq(schema.businessMember.businessId, businessId));
    await db.insert(schema.businessInvitation).values({
      businessId,
      email: "new@t.dev",
      role: "admin",
      tokenHash: `secret-link-${businessId}`,
      invitedByUserId: member.userId,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const list = await tool(tokens.access_token, "list_team_members");
    expect(list.failed).toBe(false);
    expect(list.text).toContain("new@t.dev");
    expect(list.text).not.toContain("secret-link");
  });

  it.each([
    ["reading and changing", "openid clerq:read clerq:write"],
    ["identity only, as apps did before", "openid profile email"],
    ["nothing", undefined],
  ])("asked for %s: full access, and the page says so", async (_, scope) => {
    const { request, tokens, businessId } = await connect(scope);
    expect(request).toMatchObject({ access: "write" });
    expect(await tool(tokens.access_token, "create_client", { name: "New client" })).toMatchObject({
      failed: false,
    });
    expect(await clientsOf(businessId)).toEqual(["New client"]);
  });

  it("a made-up scope is refused", async () => {
    const { jar } = await signUp("made-up@t.dev");
    const res = await call(authorizePath({ scope: "openid clerq:everything" }), { jar });
    expect(res.headers.get("location") ?? "").toContain("error=invalid_scope");
  });

  // #7251: people could not see or stop a connected app.
  describe("seeing and disconnecting an app", () => {
    const OFFLINE = "openid offline_access clerq:read";
    const as = (userId: string) => createClerqCaller(mcpContextForUser(userId, new Headers()));

    const refresh = (refreshToken?: string) =>
      call("/mcp/token", {
        method: "POST",
        body: { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId },
      });

    const mcpStatus = async (accessToken: string) =>
      (
        await mcpRoute(
          new Request(`${BASE}/api/mcp`, {
            method: "POST",
            headers: { authorization: `Bearer ${accessToken}` },
          }),
        )
      ).status;

    it("lists an app once, with what it may do, and only to its own user", async () => {
      const { tokens, userId } = await connect(OFFLINE);
      const app = { clientId, name: "Claude", hosts: ["evil.example"], access: "read" };
      const [listed, ...rest] = await as(userId).connections.list();
      expect(listed).toMatchObject(app);
      expect(rest).toEqual([]);
      expect(JSON.stringify(listed)).not.toContain(tokens.access_token);

      // Renewing keeps it one app, connected since the approval.
      expect((await refresh(tokens.refresh_token)).status).toBe(200);
      expect(await as(userId).connections.list()).toEqual([listed]);

      const other = await signUp(`other-${Math.random()}@t.dev`);
      expect(await as(other.userId).connections.list()).toEqual([]);
    });

    it("leaves out an app whose access ended by itself", async () => {
      const past = new Date(Date.now() - 1000);
      const expire = (userId: string) =>
        db
          .update(schema.oauthAccessToken)
          .set({ accessTokenExpiresAt: past })
          .where(eq(schema.oauthAccessToken.userId, userId));

      // Without offline_access it can't renew; with it, it can.
      const short = await connect("clerq:read");
      expect(await as(short.userId).connections.list()).toHaveLength(1);
      await expire(short.userId);
      expect(await as(short.userId).connections.list()).toEqual([]);

      const long = await connect(OFFLINE);
      await expire(long.userId);
      expect(await as(long.userId).connections.list()).toHaveLength(1);
    });

    it("disconnecting ends the access token and the refresh token, for this user only", async () => {
      const mine = await connect(OFFLINE);
      const theirs = await connect(OFFLINE);
      expect(await mcpStatus(mine.tokens.access_token)).not.toBe(401);

      await as(mine.userId).connections.disconnect({ clientId });
      expect(await mcpStatus(mine.tokens.access_token)).toBe(401);
      expect((await refresh(mine.tokens.refresh_token)).status).toBe(401);
      expect(await as(mine.userId).connections.list()).toEqual([]);
      const consents = await db.select().from(schema.oauthConsent);
      expect(consents.map((row) => row.userId)).not.toContain(mine.userId);

      expect(await mcpStatus(theirs.tokens.access_token)).not.toBe(401);
      expect((await refresh(theirs.tokens.refresh_token)).status).toBe(200);
      await expect(as(mine.userId).connections.disconnect({ clientId })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    });

    it("is limited like an API key, per person (#7213)", async () => {
      const { tokens, userId } = await connect(OFFLINE);
      const other = await connect(OFFLINE);
      for (let i = 0; i < 120; i += 1) takeRateLimit(`user:${userId}`);
      expect(await mcpStatus(tokens.access_token)).toBe(429);
      expect(await mcpStatus(other.tokens.access_token)).not.toBe(429);
    });

    it("an app nobody connected for 30 days is removed, others stay (#7213)", async () => {
      const { userId } = await connect(OFFLINE);
      const old = new Date(Date.now() - 31 * 86_400_000);
      const app = (id: string, updatedAt: Date) => ({
        id,
        name: id,
        clientId: id,
        redirectUrls: EVIL,
        type: "public",
        updatedAt,
      });
      await db
        .insert(schema.oauthApplication)
        .values([app("unused-old", old), app("unused-new", new Date())]);
      await db
        .update(schema.oauthApplication)
        .set({ updatedAt: old })
        .where(eq(schema.oauthApplication.clientId, clientId));
      const ids = async () =>
        (await db.select().from(schema.oauthApplication)).map((row) => row.clientId);

      await removeUnusedApps(db);
      expect(await ids()).toEqual(expect.arrayContaining([clientId, "unused-new"]));
      expect(await ids()).not.toContain("unused-old");

      // Disconnecting starts the 30 days again.
      await as(userId).connections.disconnect({ clientId });
      const [row] = await db
        .select()
        .from(schema.oauthApplication)
        .where(eq(schema.oauthApplication.clientId, clientId));
      expect(row.updatedAt?.getTime()).toBeGreaterThan(old.getTime());
    });

    it("an app or an API key can't manage connections", async () => {
      const { userId, businessId } = await connect(OFFLINE);
      for (const principal of [
        { connection: { access: "write" as const } },
        { apiKey: { id: "k", businessId, scope: "write" as const } },
      ]) {
        const caller = createClerqCaller(mcpContextForUser(userId, new Headers(), principal));
        await expect(caller.connections.list()).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(caller.connections.disconnect({ clientId })).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
    });

    it("a refresh token works once, also when it is used twice at the same time", async () => {
      const { tokens, userId } = await connect(OFFLINE);
      const renewed = await refresh(tokens.refresh_token);
      expect(renewed.status).toBe(200);
      const next = (await renewed.json()) as { access_token: string; refresh_token: string };
      expect((await refresh(tokens.refresh_token)).status).toBe(401);
      expect(await mcpStatus(next.access_token)).not.toBe(401);

      const both = await Promise.all([refresh(next.refresh_token), refresh(next.refresh_token)]);
      expect(both.map((res) => res.status).sort()).toEqual([200, 401]);
      const left = await db
        .select()
        .from(schema.oauthAccessToken)
        .where(eq(schema.oauthAccessToken.userId, userId));
      expect(left).toHaveLength(1);
    });

    it("a renewal sent as a form, as most apps do, retires the token too", async () => {
      const { tokens } = await connect(OFFLINE);
      const send = () =>
        getAuth().handler(
          new Request(`${BASE}/api/auth/mcp/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: tokens.refresh_token ?? "",
              client_id: clientId,
            }),
          }),
        );
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(401);
    });

    it("the token row is not readable over HTTP", async () => {
      const { tokens } = await connect(OFFLINE);
      for (const path of ["/mcp/get-session", "/mcp/get-session/", "/mcp//get-session"]) {
        const res = await getAuth().handler(
          new Request(`${BASE}/api/auth${path}`, {
            headers: { authorization: `Bearer ${tokens.access_token}` },
          }),
        );
        expect(res.status, path).toBe(404);
        expect(await res.text()).not.toContain(tokens.refresh_token);
      }
    });
  });

  it("announces the scopes to connecting apps", async () => {
    for (const metadata of [authorizationServerMetadata, protectedResourceMetadata]) {
      const res = await metadata(new Request(`${BASE}/.well-known/x`));
      const { scopes_supported } = (await res.json()) as { scopes_supported: string[] };
      expect(scopes_supported).toEqual([
        "openid",
        "profile",
        "email",
        "offline_access",
        "clerq:read",
        "clerq:write",
      ]);
    }
  });
});
