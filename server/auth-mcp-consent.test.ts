import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";

import { getAuth } from "./auth";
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
      redirectHost: "evil.example",
    });
    // Someone else's code, or a made-up one, shows nothing to approve.
    const other = await signUp("other@t.dev");
    expect(await getConsentRequest(code, other.userId)).toBeNull();
    expect(await getConsentRequest("not-a-code", userId)).toBeNull();
  });

  it("the code only reaches the client after the user clicks Authorize", async () => {
    const { jar } = await signUp("approver@t.dev");
    const res = await call(authorizePath(), { jar });
    const code = consentCodeFrom(res.headers.get("location") ?? "");

    const consent = await call("/oauth2/consent", {
      method: "POST",
      body: { accept: true, consent_code: code },
      jar,
    });
    expect(consent.status).toBe(200);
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
