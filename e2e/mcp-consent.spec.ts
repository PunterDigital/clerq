import { expect, test } from "@playwright/test";

import { DEMO_STATE } from "./env";

// #5579: an MCP client's authorization code only comes back after the user
// approves on the consent page, whatever the authorize link says, and the
// page names the app and the host it sends the user back to (from the
// database, not the link).
test.use({ storageState: DEMO_STATE });

// #7197: the last check, in the browser. Whatever the consent endpoint answers,
// the page never navigates to a script address, on Authorize or on Deny.
test("MCP connect: a script address is never opened", async ({ page, playwright, baseURL }) => {
  const client = await playwright.request.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  const callback = `${baseURL}/e2e-oauth-callback`;
  const script = "javascript:void(document.title='script ran')//";
  const register = (redirect_uris: string[]) =>
    client.post("/api/auth/mcp/register", {
      data: { redirect_uris, token_endpoint_auth_method: "none", client_name: "E2E script app" },
    });
  expect((await register([`${callback},${script}`])).status()).toBe(400);
  const registered = await register([callback]);
  const { client_id } = (await registered.json()) as { client_id: string };
  await client.dispose();

  await page.route("**/api/auth/oauth2/consent", (route) =>
    route.fulfill({ json: { redirectURI: `${script}?error=access_denied` } }),
  );
  const authorize = new URLSearchParams({
    client_id,
    redirect_uri: callback,
    response_type: "code",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
  });
  await page.goto(`/api/auth/mcp/authorize?${authorize.toString()}`);
  for (const button of ["Deny", "Authorize"]) {
    await page.getByRole("button", { name: button }).click();
    await expect(page.getByText("return address isn't allowed")).toBeVisible();
    await expect(page.getByRole("button", { name: button })).toBeEnabled();
    expect(await page.title()).not.toContain("script ran");
  }
});

test("MCP connect: consent page first, code only after Authorize", async ({
  page,
  playwright,
  baseURL,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  // A real MCP client registers without any cookies (the shared `request`
  // fixture carries the demo session, which Better Auth's origin check then
  // refuses without an Origin header).
  const client = await playwright.request.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  const callback = `${baseURL}/e2e-oauth-callback`;
  const registered = await client.post("/api/auth/mcp/register", {
    data: {
      redirect_uris: [callback],
      token_endpoint_auth_method: "none",
      client_name: "E2E MCP client",
    },
  });
  expect(registered.status(), await registered.text()).toBeLessThan(300);
  const { client_id } = (await registered.json()) as { client_id: string };
  await client.dispose();

  const authorize = new URLSearchParams({
    client_id,
    redirect_uri: callback,
    response_type: "code",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    state: "e2e-state",
    // The old behaviour: anything but prompt=consent skipped the page.
    prompt: "none",
  });
  await page.goto(`/api/auth/mcp/authorize?${authorize.toString()}`);

  await expect(page).toHaveURL(/\/oauth\/consent\?/);
  await expect(page.getByText("E2E MCP client")).toBeVisible();
  await expect(page.getByTestId("consent-redirect")).toContainText(new URL(callback).origin);
  // It names no scope, so it gets everything, and the page says that (#7240).
  const access = page.getByTestId("consent-access");
  await expect(access).toContainText("full access to your business");

  // A client_name in the link changes nothing: the name comes from the DB.
  const spoofed = new URL(page.url());
  spoofed.searchParams.set("client_name", "Claude");
  await page.goto(spoofed.toString());
  await expect(page.getByText("E2E MCP client")).toBeVisible();
  await expect(page.getByText("Claude", { exact: true })).toHaveCount(0);

  // Nor does a scope in the link: what counts is saved with the request.
  spoofed.searchParams.set("scope", "clerq:read");
  await page.goto(spoofed.toString());
  await expect(access).toContainText("full access to your business");

  // An app that asks for reading only says so, and what it learns about you.
  const readOnly = new URLSearchParams(authorize);
  readOnly.set("scope", "openid profile email clerq:read");
  await page.goto(`/api/auth/mcp/authorize?${readOnly.toString()}`);
  await expect(access).toContainText("but not change it");
  await expect(access).toContainText("your name and email address");

  await page.goto(`/api/auth/mcp/authorize?${authorize.toString()}`);
  await expect(access).toContainText("full access to your business");

  await page.getByRole("button", { name: "Authorize" }).click();
  await expect(page).toHaveURL(/\/e2e-oauth-callback\?/);
  const back = new URL(page.url());
  expect(back.searchParams.get("code")).toBeTruthy();
  expect(back.searchParams.get("state")).toBe("e2e-state");

  // A made-up code has nothing to approve.
  await page.goto("/oauth/consent?consent_code=not-a-real-code&client_id=x");
  await expect(page.getByText("This request has expired")).toBeVisible();
  await expect(page.getByRole("button", { name: "Authorize" })).toHaveCount(0);

  expect(errors).toEqual([]);
});

// #7251: a connected app shows under Settings -> Connect to AI, and
// disconnecting it there ends its access at once.
test("MCP connect: the app is listed, and Disconnect ends its access", async ({
  page,
  playwright,
  baseURL,
}) => {
  const name = `E2E disconnect ${Date.now()}`;
  const client = await playwright.request.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
  });
  const callback = `${baseURL}/e2e-oauth-callback`;
  const registered = await client.post("/api/auth/mcp/register", {
    data: { redirect_uris: [callback], token_endpoint_auth_method: "none", client_name: name },
  });
  const { client_id } = (await registered.json()) as { client_id: string };

  const authorize = new URLSearchParams({
    client_id,
    redirect_uri: callback,
    response_type: "code",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    scope: "openid offline_access clerq:read",
  });
  await page.goto(`/api/auth/mcp/authorize?${authorize.toString()}`);
  await page.getByRole("button", { name: "Authorize" }).click();
  await expect(page).toHaveURL(/\/e2e-oauth-callback\?/);
  const token = await client.post("/api/auth/mcp/token", {
    form: {
      grant_type: "authorization_code",
      code: new URL(page.url()).searchParams.get("code") ?? "",
      redirect_uri: callback,
      client_id,
      code_verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    },
  });
  expect(token.status(), await token.text()).toBe(200);
  const { access_token } = (await token.json()) as { access_token: string };
  const headers = {
    authorization: `Bearer ${access_token}`,
    accept: "application/json, text/event-stream",
  };
  const whoami = () =>
    client.post("/api/mcp", {
      headers,
      data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } },
    });
  expect((await whoami()).status()).toBe(200);
  // Its own token row, refresh token included, stays private.
  expect((await client.get("/api/auth/mcp/get-session", { headers })).status()).toBe(404);

  await page.goto("/settings/ai");
  const row = page.getByTestId("connected-app-row").filter({ hasText: name });
  await expect(row).toContainText(new URL(callback).host);
  await expect(row).toContainText("Can look, not change");
  await row.getByRole("button", { name: `Disconnect ${name}` }).click();
  await row.getByRole("button", { name: "Confirm disconnect" }).click();
  await expect(row).toHaveCount(0);

  expect((await whoami()).status()).toBe(401);
  await client.dispose();
});
