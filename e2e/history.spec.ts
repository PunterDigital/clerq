import { expect, test } from "@playwright/test";
import { Client } from "pg";

import { DEMO_EMAIL, DEMO_STATE } from "./env";

// Cards #7250 and #7889: owners see who changed what in Settings -> History;
// an admin of a business doesn't; platform admins have their own list. The demo
// account owns its own business and joins a second one as an admin here.
test.use({ storageState: DEMO_STATE });
test.describe.configure({ mode: "serial" });

const keyName = `History ${Date.now()}`;
let demoUserId = "";
let otherBusinessId = "";
let previousActiveBusiness: string | null = null;

async function withDb<T>(fn: (db: Client) => Promise<T>): Promise<T> {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    return await fn(db);
  } finally {
    await db.end();
  }
}

test.beforeAll(async () => {
  await withDb(async (db) => {
    const demo = await db.query<{ id: string }>(`select id from "user" where email = $1`, [
      DEMO_EMAIL,
    ]);
    demoUserId = demo.rows[0].id;
    const pointer = await db.query<{ business_id: string }>(
      `select business_id from user_active_business where user_id = $1`,
      [demoUserId],
    );
    previousActiveBusiness = pointer.rows[0]?.business_id ?? null;
    const biz = await db.query<{ id: string }>(
      `insert into business (name, currency) values ('History Studio', 'EUR') returning id`,
    );
    otherBusinessId = biz.rows[0].id;
    await db.query(
      `insert into business_member (business_id, user_id, role) values ($1, $2, 'admin')`,
      [otherBusinessId, demoUserId],
    );
  });
});

test.afterAll(async () => {
  await withDb(async (db) => {
    if (previousActiveBusiness) {
      await db.query(`update user_active_business set business_id = $2 where user_id = $1`, [
        demoUserId,
        previousActiveBusiness,
      ]);
    } else {
      await db.query(`delete from user_active_business where user_id = $1`, [demoUserId]);
    }
    await db.query(`delete from api_key where name = $1`, [keyName]);
    await db.query(`delete from platform_admin where user_id = $1`, [demoUserId]);
    await db.query(`delete from instance_settings`);
    await db.query(`delete from business_member where business_id = $1`, [otherBusinessId]);
    await db.query(`delete from business where id = $1`, [otherBusinessId]);
  });
});

test("an owner sees who made an API key", async ({ page }) => {
  const created = await page.request.post("/api/trpc/apiKeys.create", {
    data: { json: { name: keyName, scope: "read" } },
  });
  expect(created.status()).toBe(200);

  await page.goto("/settings");
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("link", { name: "History" })
    .click();
  await expect(page).toHaveURL(/\/settings\/history$/);
  const row = page.getByRole("listitem").filter({ hasText: keyName });
  await expect(row).toContainText(DEMO_EMAIL);
  await expect(row).toContainText(`made the API key ${keyName} (read-only)`);
});

test("an admin of a business has no history page or answer", async ({ page }) => {
  await withDb((db) =>
    db.query(
      `insert into user_active_business (user_id, business_id) values ($1, $2)
       on conflict (user_id) do update set business_id = excluded.business_id`,
      [demoUserId, otherBusinessId],
    ),
  );
  await page.goto("/settings/history");
  await expect(page).toHaveURL(/\/settings$/);
  await expect(
    page.getByRole("navigation", { name: "Settings sections" }).getByRole("link", {
      name: "History",
    }),
  ).toHaveCount(0);
  const input = encodeURIComponent(JSON.stringify({ json: {} }));
  const answer = await page.request.get(`/api/trpc/history.list?input=${input}`);
  expect(answer.status()).toBe(403);
});

test("platform admins see their own list, others don't", async ({ page }) => {
  await page.goto("/system-admin/history");
  await expect(page).not.toHaveURL(/system-admin/);

  await withDb((db) =>
    db.query(`insert into platform_admin (user_id) values ($1) on conflict do nothing`, [
      demoUserId,
    ]),
  );
  const suspended = await page.request.post("/api/trpc/admin.suspendBusiness", {
    data: { json: { businessId: otherBusinessId, reason: "E2E" } },
  });
  expect(suspended.status()).toBe(200);
  await page.goto("/system-admin/history");
  await expect(
    page.getByRole("listitem").filter({ hasText: "suspended the business History Studio: E2E" }),
  ).toBeVisible();
  await expect(page.getByText(keyName)).toHaveCount(0);

  // Update checks are theirs too, and no longer in a business's settings (#7311).
  await page.goto("/system-admin/settings");
  await expect(page.getByLabel("Check for updates")).toBeVisible();

  // So is what this install reports (#8161): the page shows the report itself.
  const report = page.getByLabel("Report", { exact: true });
  await expect(report).toContainText('"version"');
  await expect(report).not.toContainText("details");
  await page.getByLabel("Also send technical details").check();
  await expect(report).toContainText('"databaseVersion"');
  // The page shows the new choice before it is saved, and a reload would be faster than the save.
  const saved = page.waitForResponse((r) => r.url().includes("system.setTelemetryEnabled"));
  await page.getByLabel("Count this install").uncheck();
  await expect(page.getByText("Nothing is sent")).toBeVisible();
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(page.getByLabel("Count this install")).not.toBeChecked();
  await expect(page.getByLabel("Also send technical details")).toBeDisabled();
});
