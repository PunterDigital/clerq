import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { Client } from "pg";

import { DEMO_EMAIL, DEMO_STATE } from "./env";

// A contractor's dashboard and project page (#7225): no invoices, client
// activity or colleagues' hours. As in team-roles.spec.ts, the demo account
// joins a second business for this spec only.
test.use({ storageState: DEMO_STATE });

const ownerId = `e2e-view-owner-${randomUUID().slice(0, 8)}`;
let demoUserId = "";
let businessId = "";
let projectId = "";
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
    const insert = async (sql: string, values: unknown[]) =>
      (await db.query<{ id: string }>(`${sql} returning id`, values)).rows[0].id;

    const demo = await db.query<{ id: string }>(`select id from "user" where email = $1`, [
      DEMO_EMAIL,
    ]);
    demoUserId = demo.rows[0].id;
    const pointer = await db.query<{ business_id: string }>(
      `select business_id from user_active_business where user_id = $1`,
      [demoUserId],
    );
    previousActiveBusiness = pointer.rows[0]?.business_id ?? null;

    businessId = await insert(
      `insert into business (name, currency) values ('View Studio', 'EUR')`,
      [],
    );
    await db.query(
      `insert into "user" (id, name, email, email_verified) values ($1, 'Vic Owner', $2, true)`,
      [ownerId, `${ownerId}@clerq.test`],
    );
    await db.query(
      `insert into business_member (business_id, user_id, role) values ($1, $2, 'owner'), ($1, $3, 'contractor')`,
      [businessId, ownerId, demoUserId],
    );
    const clientId = await insert(`insert into client (business_id, name) values ($1, $2)`, [
      businessId,
      "Hidden Harbour",
    ]);
    projectId = await insert(
      `insert into project (business_id, client_id, name, default_rate_minor, default_rate_currency, budget_minor, budget_currency)
       values ($1, $2, 'Lighthouse', 98700, 'EUR', 6543200, 'EUR')`,
      [businessId, clientId],
    );
    const taskId = await insert(
      `insert into task (business_id, project_id, title) values ($1, $2, 'Paint the tower')`,
      [businessId, projectId],
    );
    await db.query(
      `insert into time_entry (business_id, task_id, user_id, started_at, ended_at, duration_seconds, billable)
       values ($1, $2, $3, now() - interval '9 hours', now() - interval '2 hours', 25200, true),
              ($1, $2, $4, now() - interval '3 hours', now() - interval '2 hours', 3600, true)`,
      [businessId, taskId, ownerId, demoUserId],
    );
    await db.query(
      `insert into activity (business_id, client_id, user_id, type, payload) values ($1, $2, $3, 'note', $4)`,
      [businessId, clientId, ownerId, JSON.stringify({ text: "secret note text" })],
    );
    await db.query(
      `insert into user_active_business (user_id, business_id) values ($1, $2)
       on conflict (user_id) do update set business_id = excluded.business_id`,
      [demoUserId, businessId],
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
    for (const table of ["time_entry", "activity", "task", "project", "client", "business_member"]) {
      await db.query(`delete from ${table} where business_id = $1`, [businessId]);
    }
    await db.query(`delete from business where id = $1`, [businessId]);
    await db.query(`delete from "user" where id = $1`, [ownerId]);
  });
});

test("a contractor sees their own work, not the business's money", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto("/");
  await expect(page.getByText("Hours this week")).toBeVisible();
  await expect(page.getByText("Unbilled time")).toBeVisible();
  await expect(page.getByText("Not invoiced yet")).toBeVisible();
  await expect(page.getByText("Outstanding")).toHaveCount(0);
  await expect(page.getByText("Recent invoices")).toHaveCount(0);
  await expect(page.getByText("Recent activity")).toHaveCount(0);

  const summary = await page.request.get("/api/trpc/dashboard.summary");
  expect(summary.status()).toBe(200);
  expect(await summary.text()).not.toMatch(/Hidden Harbour|secret note/);

  await page.goto(`/projects/${projectId}`);
  await expect(page.getByRole("heading", { name: "Lighthouse" })).toBeVisible();
  // One hour of their own, not the eight hours of the team.
  await expect(page.getByTitle("Tracked time")).toHaveText("1:00");
  expect(await page.content()).not.toMatch(/98700|6543200/);

  const input = encodeURIComponent(JSON.stringify({ json: { projectId } }));
  const project = await page.request.get(`/api/trpc/projects.get?input=${input}`);
  expect(project.status()).toBe(200);
  expect(await project.text()).not.toMatch(/98700|6543200/);
  const budget = await page.request.get(`/api/trpc/reports.projectBudget?input=${input}`);
  expect(budget.status()).toBe(403);

  expect(errors).toEqual([]);
});
