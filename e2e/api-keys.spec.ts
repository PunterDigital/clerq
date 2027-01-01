import { expect, test, type Page } from "@playwright/test";

import { DEMO_STATE } from "./env";

// The tests share one page, signed in with the session e2e/auth.setup.ts
// saved: Better Auth allows 3 sign-ins per 10 seconds per IP in production
// builds, and the smoke spec signs in twice right after.
test.describe.configure({ mode: "serial" });

let page: Page;
const errors: string[] = [];

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage({ storageState: DEMO_STATE });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await expect(page).not.toHaveURL(/\/sign-in/);
});

test.afterAll(async () => {
  await page.close();
});

test.afterEach(() => {
  expect(errors).toEqual([]);
});

test("API keys: create one, use it, revoke it", async ({ request }) => {
  await page.goto("/settings");
  await page.getByRole("link", { name: "API", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/api$/);

  const name = `E2E key ${Date.now()}`;
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Access").selectOption("write");
  await page.getByLabel("Stops working").selectOption({ label: "After 90 days" });
  await page.getByRole("button", { name: "Create key" }).click();

  const shown = page.getByTestId("new-api-key");
  await expect(shown).toBeVisible();
  const key = (await shown.textContent())?.trim() ?? "";
  expect(key).toMatch(/^clq_[A-Za-z0-9_-]{40,}$/);

  const row = page.getByTestId("api-key-row").filter({ hasText: name });
  await expect(row).toContainText("Read and write");
  await expect(row).toContainText("never used");
  await expect(row).toContainText("works until");
  await expect(row).toContainText(key.slice(0, 12));

  // Use it: the health endpoint answers as the demo business.
  const ok = await request.get("/api/v1/health", {
    headers: { authorization: `Bearer ${key}` },
  });
  expect(ok.status()).toBe(200);
  const body = await ok.json();
  expect(body).toMatchObject({ status: "ok", key: { name, scope: "write" } });
  expect(body.business.name).toBeTruthy();

  // Without a key, or on a path with no endpoint, the API answers in JSON.
  const anon = await request.get("/api/v1/health");
  expect(anon.status()).toBe(401);
  expect(await anon.json()).toMatchObject({ error: { code: "unauthorized" } });
  const missing = await request.get("/api/v1/nope", {
    headers: { authorization: `Bearer ${key}` },
  });
  expect(missing.status()).toBe(404);

  // After a reload the key is gone from the page, and the use is recorded.
  await page.reload();
  await expect(page.getByTestId("new-api-key")).toHaveCount(0);
  await expect(page.getByText(key)).toHaveCount(0);
  await expect(row).toContainText("last used");

  // Revoke it: the next request is refused.
  await row.getByRole("button", { name: "Revoke" }).click();
  await row.getByRole("button", { name: "Confirm revoke" }).click();
  await page.getByText(/Revoked and ended keys/).click();
  await expect(row).toContainText("revoked");
  await expect(row.getByRole("button", { name: "Revoke" })).toHaveCount(0);

  const revoked = await request.get("/api/v1/health", {
    headers: { authorization: `Bearer ${key}` },
  });
  expect(revoked.status()).toBe(401);
});

test("API docs: linked from Settings, and list what the OpenAPI document lists", async ({
  request,
}) => {
  await page.goto("/settings/api");
  await page.getByRole("link", { name: "API documentation" }).click();
  await expect(page).toHaveURL(/\/settings\/api\/docs$/);
  await expect(page.getByText("API documentation", { exact: true })).toBeVisible();
  for (const section of ["Authentication", "Pagination", "Rate limits", "Errors"]) {
    await expect(page.getByText(section, { exact: true })).toBeVisible();
  }

  // The OpenAPI document needs no key, and describes the same endpoints.
  const res = await request.get("/api/v1/openapi.json");
  expect(res.status()).toBe(200);
  const doc = await res.json();
  expect(doc.openapi).toBe("3.1.0");
  const operations = Object.values(doc.paths as Record<string, object>).reduce(
    (n: number, methods) => n + Object.keys(methods).length,
    0,
  );
  const endpoints = page.getByTestId("api-endpoint");
  await expect(endpoints).toHaveCount(operations);
  const issue = endpoints.filter({ hasText: "/invoices/{invoiceId}/issue" });
  await expect(issue).toContainText("Issue a draft");
  await expect(issue).toContainText("409 when");
  const createClient = endpoints.filter({ hasText: "Create a client" });
  await expect(createClient).toContainText("name");
  await expect(createClient).toContainText("required");

  // Its link on the page opens the same document.
  await expect(page.getByRole("link", { name: "OpenAPI document" })).toHaveAttribute(
    "href",
    "/api/v1/openapi.json",
  );
});

async function createKey(scope: "read" | "write"): Promise<string> {
  await page.goto("/settings/api");
  await page.getByLabel("Name").fill(`E2E ${scope} ${Date.now()}`);
  await page.getByLabel("Access").selectOption(scope);
  await page.getByRole("button", { name: "Create key" }).click();
  const shown = page.getByTestId("new-api-key");
  await expect(shown).toBeVisible();
  return (await shown.textContent())?.trim() ?? "";
}

test("REST API: clients, projects and tasks made with a key show up in the app", async ({
  request,
}) => {
  const writeKey = await createKey("write");
  const readKey = await createKey("read");
  const as = (key: string) => ({ authorization: `Bearer ${key}` });
  const stamp = Date.now();

  const client = await request.post("/api/v1/clients", {
    headers: as(writeKey),
    data: { name: `API client ${stamp}`, contacts: [{ name: "Jo API" }] },
  });
  expect(client.status()).toBe(201);
  const clientId = (await client.json()).id;

  const renamed = await request.patch(`/api/v1/clients/${clientId}`, {
    headers: as(writeKey),
    data: { name: `API client renamed ${stamp}` },
  });
  expect(renamed.status()).toBe(200);
  expect(await renamed.json()).toMatchObject({ contacts: [{ name: "Jo API" }] });

  const project = await request.post("/api/v1/projects", {
    headers: as(writeKey),
    data: { name: `API project ${stamp}`, clientId, dueDate: "2027-01-15" },
  });
  expect(project.status()).toBe(201);
  const projectId = (await project.json()).id;

  const task = await request.post("/api/v1/tasks", {
    headers: as(writeKey),
    data: { projectId, title: `API task ${stamp}`, estimateMinutes: 45 },
  });
  expect(task.status()).toBe(201);
  const taskId = (await task.json()).id;
  const status = await request.post(`/api/v1/tasks/${taskId}/status`, {
    headers: as(writeKey),
    data: { status: "in_progress" },
  });
  expect(await status.json()).toMatchObject({ status: "in_progress" });

  // A read-only key can list but not write.
  const listed = await request.get(`/api/v1/tasks?projectId=${projectId}`, {
    headers: as(readKey),
  });
  expect((await listed.json()).data).toEqual([
    expect.objectContaining({ id: taskId, title: `API task ${stamp}` }),
  ]);
  const refused = await request.post("/api/v1/clients", {
    headers: as(readKey),
    data: { name: "Nope" },
  });
  expect(refused.status()).toBe(403);

  // The app shows what the API made.
  await page.goto(`/clients/${clientId}`);
  await expect(page.getByText(`API client renamed ${stamp}`).first()).toBeVisible();
  await page.goto(`/projects/${projectId}`);
  await expect(page.getByText(`API project ${stamp}`).first()).toBeVisible();
  await expect(page.getByText(`API task ${stamp}`).first()).toBeVisible();

  // Deleting through the API removes it from the project page.
  const deleted = await request.delete(`/api/v1/tasks/${taskId}`, {
    headers: as(writeKey),
  });
  expect(deleted.status()).toBe(200);
  await page.reload();
  await expect(page.getByText(`API task ${stamp}`)).toHaveCount(0);
});

test("REST API: a timer started with a key runs in the app, and manual time is logged", async ({
  request,
}) => {
  const key = await createKey("write");
  const as = { authorization: `Bearer ${key}` };
  const stamp = Date.now();

  const client = await request.post("/api/v1/clients", {
    headers: as,
    data: { name: `Timer client ${stamp}` },
  });
  const project = await request.post("/api/v1/projects", {
    headers: as,
    data: { name: `Timer project ${stamp}`, clientId: (await client.json()).id },
  });
  const projectId = (await project.json()).id;
  const task = await request.post("/api/v1/tasks", {
    headers: as,
    data: { projectId, title: `Timer task ${stamp}` },
  });
  const taskId = (await task.json()).id;

  const started = await request.post("/api/v1/timer/start", {
    headers: as,
    data: { taskId },
  });
  expect(started.status()).toBe(201);
  const running = await request.get("/api/v1/timer", { headers: as });
  expect((await running.json()).timer).toMatchObject({ taskId });

  // The key acts as the demo user, so the app shows that user's timer running.
  // The header's running-timer widget has a "Stop timer" button too: look in
  // the task's card.
  await page.goto(`/projects/${projectId}`);
  const card = page.getByRole("button", { name: new RegExp(`^Timer task ${stamp}`) });
  await expect(card.getByLabel("Stop timer")).toBeVisible();

  const stopped = await request.post("/api/v1/timer/stop", { headers: as });
  expect((await stopped.json()).entry).toMatchObject({ taskId });
  await page.reload();
  await expect(card.getByLabel("Start timer on this task")).toBeVisible();

  const logged = await request.post("/api/v1/time-entries", {
    headers: as,
    data: { taskId, startedAt: "2026-01-05T09:00:00Z", durationSeconds: 5400, note: "From the API" },
  });
  expect(logged.status()).toBe(201);
  const entryId = (await logged.json()).id;
  const january = await request.get("/api/v1/time-entries?from=2026-01-05&to=2026-01-06", {
    headers: as,
  });
  expect((await january.json()).data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: entryId, note: "From the API", taskTitle: `Timer task ${stamp}` }),
    ]),
  );
  const removed = await request.delete(`/api/v1/time-entries/${entryId}`, { headers: as });
  expect(removed.status()).toBe(200);
});

test("REST API: an invoice made and issued with a key shows in the app, and its PDF link works", async ({
  request,
}) => {
  const key = await createKey("write");
  const as = { authorization: `Bearer ${key}` };
  const stamp = Date.now();

  const client = await request.post("/api/v1/clients", {
    headers: as,
    data: { name: `Invoice client ${stamp}` },
  });
  const clientId = (await client.json()).id;
  const draft = await request.post("/api/v1/invoices", {
    headers: as,
    data: { clientId, currency: "EUR", taxTreatment: "zero_rated" },
  });
  expect(draft.status()).toBe(201);
  const invoiceId = (await draft.json()).id;
  const line = await request.post(`/api/v1/invoices/${invoiceId}/lines`, {
    headers: as,
    data: { description: `API line ${stamp}`, amountMajor: "1234.50" },
  });
  expect(line.status()).toBe(201);
  const issued = await request.post(`/api/v1/invoices/${invoiceId}/issue`, { headers: as });
  expect(issued.status()).toBe(200);
  const { number } = await issued.json();
  expect(number).toBeTruthy();

  // An issued invoice can only be voided, not deleted.
  const deleted = await request.delete(`/api/v1/invoices/${invoiceId}`, { headers: as });
  expect(deleted.status()).toBe(409);

  await page.goto(`/invoices/${invoiceId}`);
  await expect(page.getByText(number).first()).toBeVisible();
  await expect(page.getByText(`API line ${stamp}`).first()).toBeVisible();

  // The signed link downloads the PDF without a key or a login.
  const link = await request.get(`/api/v1/invoices/${invoiceId}/pdf-link`, { headers: as });
  const { url } = await link.json();
  const pdf = await request.get(url);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toContain("application/pdf");

  // A recurring invoice made with the key shows on its page in the app.
  const schedule = await request.post("/api/v1/recurring-invoices", {
    headers: as,
    data: {
      clientId,
      name: `API retainer ${stamp}`,
      currency: "EUR",
      taxTreatment: "zero_rated",
      frequency: "monthly",
      interval: 1,
      startDate: "2027-03-01",
      netTermsDays: 30,
      autoIssue: false,
      lines: [{ description: "Retainer", amountMajor: "800" }],
    },
  });
  expect(schedule.status()).toBe(201);
  const scheduleId = (await schedule.json()).id;
  await page.goto(`/invoices/recurring/${scheduleId}`);
  await expect(page.getByText(`API retainer ${stamp}`).first()).toBeVisible();
  const removed = await request.delete(`/api/v1/recurring-invoices/${scheduleId}`, { headers: as });
  expect(removed.status()).toBe(200);
});

test("MCP: an assistant reads and changes the business settings, and Settings shows it", async ({
  request,
}) => {
  const key = await createKey("write");
  let id = 0;
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await request.post("/api/mcp", {
      headers: {
        authorization: `Bearer ${key}`,
        accept: "application/json, text/event-stream",
      },
      data: { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } },
    });
    expect(res.status()).toBe(200);
    const body = await res.json();
    const text: string = body.result.content[0].text;
    return { isError: body.result.isError === true, text, json: body.result.isError ? null : JSON.parse(text) };
  };

  const before = await tool("get_business_settings");
  expect(before.isError).toBe(false);
  expect(before.json.name).toBeTruthy();
  expect(before.json).not.toHaveProperty("logoDataUrl");

  // Only the footer changes; the name and VAT number stay as they were.
  const footer = `Thanks from MCP ${Date.now()}`;
  const after = await tool("update_branding", { footerNote: footer });
  expect(after.json).toMatchObject({
    footerNote: footer,
    name: before.json.name,
    vatNumber: before.json.vatNumber,
    brandColor: before.json.brandColor,
  });

  await page.goto("/settings/branding");
  await expect(page.getByLabel("Invoice footer")).toHaveValue(footer);

  // A bad value comes back as a readable tool error.
  const bad = await tool("update_business_settings", { standardRatePct: "lots" });
  expect(bad.isError).toBe(true);
  expect(bad.text).toMatch(/plain number/i);

  // Bank details are for people in Clerq (#7278).
  const bank = await tool("update_einvoicing_settings", { iban: "DE89370400440532013000" });
  expect(bank.isError).toBe(true);
  expect(bank.text).toContain("can't change bank details");
  expect((await tool("get_business_settings")).json.iban).toBe(before.json.iban);

  // Put the footer back for the other specs.
  await tool("update_branding", { footerNote: before.json.footerNote });
});

test("REST API: an expense made with a key shows in the app, and can be marked paid", async ({
  request,
}) => {
  const key = await createKey("write");
  const as = { authorization: `Bearer ${key}` };
  const description = `API expense ${Date.now()}`;

  const made = await request.post("/api/v1/expenses", {
    headers: as,
    data: { description, amountMinor: 1999, currency: "EUR", incurredAt: "2026-10-20", vendor: "API vendor" },
  });
  expect(made.status()).toBe(201);
  const expenseId = (await made.json()).id;
  const paid = await request.post(`/api/v1/expenses/${expenseId}/status`, {
    headers: as,
    data: { status: "paid" },
  });
  expect(await paid.json()).toMatchObject({ status: "paid" });
  const listed = await request.get("/api/v1/expenses?status=paid&from=2026-10-20&to=2026-10-21", {
    headers: as,
  });
  expect((await listed.json()).data).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: expenseId, description })]),
  );

  await page.goto("/expenses");
  await expect(page.getByText(description).first()).toBeVisible();

  const removed = await request.delete(`/api/v1/expenses/${expenseId}`, { headers: as });
  expect(removed.status()).toBe(200);
  await page.reload();
  await expect(page.getByText(description)).toHaveCount(0);
});
