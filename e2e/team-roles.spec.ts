import { createHash, randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";
import { Client } from "pg";

import { DEMO_EMAIL, DEMO_STATE } from "./env";

// Role escalation (#5582): a manager may only invite people as a role whose
// permissions they all hold themselves. Before, the invite picker offered
// Admin to a manager, and accepting that invite from a second account gave
// them every permission. The demo account joins a second business as a
// manager for this spec only (its own business stays untouched), and the
// active-business pointer is put back afterwards.
test.use({ storageState: DEMO_STATE });

const tag = randomUUID().slice(0, 8);
const ownerId = `e2e-roles-owner-${tag}`;
const adminId = `e2e-roles-admin-${tag}`;
const leaverId = `e2e-roles-leaver-${tag}`;
let demoUserId = "";
let businessId = "";
let previousActiveBusiness: string | null = null;

// The database holds only the hash of the token in an invitation link (#7233).
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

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
      `insert into business (name, currency) values ('Roles Studio', 'EUR') returning id`,
    );
    businessId = biz.rows[0].id;
    for (const [id, name] of [
      [ownerId, "Rhea Owner"],
      [adminId, "Ari Admin"],
      [leaverId, "Lee Leaver"],
    ]) {
      await db.query(
        `insert into "user" (id, name, email, email_verified) values ($1, $2, $3, true)`,
        [id, name, `${id}@clerq.test`],
      );
    }
    await db.query(
      `insert into business_member (business_id, user_id, role) values ($1, $2, 'owner'), ($1, $3, 'admin'), ($1, $4, 'manager')`,
      [businessId, ownerId, adminId, demoUserId],
    );
    await db.query(
      `insert into business_role (business_id, name, permissions) values ($1, 'Clients only', $2), ($1, 'Keys and profit', $3)`,
      [
        businessId,
        JSON.stringify(["clients.view"]),
        JSON.stringify(["clients.view", "apiKeys.manage", "reports.viewProfit"]),
      ],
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
    await db.query(`delete from business_invitation where business_id = $1`, [businessId]);
    await db.query(`delete from business_member_permission where business_id = $1`, [businessId]);
    await db.query(`delete from activity where business_id = $1`, [businessId]);
    await db.query(`delete from client where business_id = $1`, [businessId]);
    await db.query(`delete from business_member where business_id = $1`, [businessId]);
    await db.query(`delete from business_role where business_id = $1`, [businessId]);
    await db.query(`delete from business where id = $1`, [businessId]);
    await db.query(`delete from "user" where id = any($1)`, [[ownerId, adminId, leaverId]]);
  });
});

test("a manager's invite picker only offers roles within their own permissions", async ({
  page,
  browser,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto("/settings/team");
  await expect(page.getByText("Invite a team member")).toBeVisible();
  await expect(page.getByText("Ari Admin")).toBeVisible();

  const picker = page.getByLabel("Role", { exact: true });
  const options = await picker.locator("option").allTextContents();
  expect(options).toEqual(["Manager", "Member", "Contractor", "Viewer", "Clients only"]);
  await expect(picker).toHaveValue("member");

  // A manager has no team.manageRoles, so member rows show badges, not pickers.
  await expect(page.locator("select")).toHaveCount(1);

  // Inviting within the manager's own set still works.
  const inviteEmail = `e2e-roles-invitee-${tag}@clerq.test`;
  await page.getByLabel("Email").fill(inviteEmail);
  await picker.selectOption({ label: "Clients only" });
  await page.getByRole("button", { name: "Create invite" }).click();
  await expect(page.getByText(inviteEmail, { exact: true })).toBeVisible();
  await expect(page.getByText(/Clients only . expires/)).toBeVisible();

  // The link shows once (#7233). A new one replaces it.
  const link = page.getByTestId("invite-link");
  const first = (await link.textContent())!;
  await page.getByRole("button", { name: "Done" }).click();
  await expect(link).toHaveCount(0);
  await page.getByRole("button", { name: "New link" }).click();
  await expect(link).toBeVisible();
  const second = (await link.textContent())!;
  expect(second).not.toBe(first);
  const guest = await browser.newPage();
  await guest.goto(first);
  await expect(guest.getByText("Invite not found")).toBeVisible();
  await guest.goto(second);
  await expect(guest.getByText("Join Roles Studio").first()).toBeVisible();
  await guest.close();

  // An invitation the owner made for an admin (#7195): the manager sees it,
  // but gets no link to join with it, on the page or from the server.
  const adminToken = `e2e-admin-token-${tag}`;
  const adminInvitee = `e2e-roles-newadmin-${tag}@clerq.test`;
  await withDb((db) =>
    db.query(
      `insert into business_invitation (business_id, email, role, token, invited_by_user_id, expires_at)
       values ($1, $2, 'admin', $3, $4, now() + interval '7 days')`,
      [businessId, adminInvitee, hash(adminToken), ownerId],
    ),
  );
  await page.reload();
  await expect(page.getByText(adminInvitee)).toBeVisible();
  await expect(page.getByRole("button", { name: "New link" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Revoke" })).toHaveCount(2);
  expect(await page.content()).not.toContain(adminToken);
  const list = await page.request.get("/api/trpc/team.list");
  expect(list.status()).toBe(200);
  expect(await list.text()).toContain(adminInvitee);
  expect(await list.text()).not.toContain(adminToken);

  // Nor may a manager remove someone above them (#7231): no button, and the
  // server refuses the call.
  await expect(page.getByRole("button", { name: "Remove", exact: true })).toHaveCount(0);
  const removal = await page.request.post("/api/trpc/team.removeMember", {
    data: { json: { userId: adminId } },
  });
  expect(removal.status()).toBe(403);
  expect(await removal.text()).toContain("permissions you don't have yourself");

  // The server refuses what the picker no longer offers.
  const forged = await page.request.post("/api/trpc/team.invite", {
    data: { json: { email: `e2e-roles-forged-${tag}@clerq.test`, role: "admin" } },
  });
  expect(forged.status()).toBe(403);
  expect(await forged.text()).toContain("permissions you don't have yourself");

  expect(errors).toEqual([]);
});

// #7236: removing someone ends the invitations they sent, so a link they kept
// doesn't bring them back.
test("a removed person's own invitation no longer works", async ({ page }) => {
  const token = `e2e-leaver-token-${tag}`;
  const invitee = `e2e-roles-comeback-${tag}@clerq.test`;
  await withDb(async (db) => {
    await db.query(
      `insert into business_member (business_id, user_id, role) values ($1, $2, 'member')`,
      [businessId, leaverId],
    );
    await db.query(
      `insert into business_member_permission (business_id, business_member_id, permission, effect)
       select business_id, id, 'team.invite', 'grant' from business_member
       where business_id = $1 and user_id = $2`,
      [businessId, leaverId],
    );
    await db.query(
      `insert into business_invitation (business_id, email, role, token, invited_by_user_id, expires_at)
       values ($1, $2, 'member', $3, $4, now() + interval '7 days')`,
      [businessId, invitee, hash(token), leaverId],
    );
  });

  await page.goto(`/invite/${token}`);
  await expect(page.getByText("Join Roles Studio").first()).toBeVisible();

  await page.goto("/settings/team");
  await expect(page.getByText(invitee)).toBeVisible();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByText("Lee Leaver")).toHaveCount(0);
  await expect(page.getByText(invitee)).toHaveCount(0);

  await page.goto(`/invite/${token}`);
  await expect(page.getByText("This invite was revoked.")).toBeVisible();
  const accept = await page.request.post("/api/trpc/team.accept", { data: { json: { token } } });
  expect(accept.status()).toBe(400);
  expect(await accept.text()).toContain("no longer valid");
});

// #7231: a block on one permission also holds in the forms that reach the
// same effect another way.
test("forms leave out what a blocked permission guards", async ({ page }) => {
  await page.goto("/clients/new");
  await expect(page.getByLabel("Overall budget (optional)")).toBeVisible();

  await withDb((db) =>
    db.query(
      `insert into business_member_permission (business_id, business_member_id, permission, effect)
       select business_id, id, p, 'deny' from business_member,
         unnest(array['clients.manageRates', 'invoices.issue']) as p
       where business_id = $1 and user_id = $2`,
      [businessId, demoUserId],
    ),
  );

  await page.reload();
  await expect(page.getByLabel("Name", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Overall budget (optional)")).toHaveCount(0);
  await expect(page.getByLabel(/^Default .* rate$/)).toHaveCount(0);
  await page.getByLabel("Name", { exact: true }).fill("Unpriced client");
  await page.getByRole("button", { name: "Add client" }).click();
  await expect(page.getByRole("heading", { name: "Unpriced client" })).toBeVisible();

  await page.goto("/invoices/recurring/new");
  await expect(page.getByLabel(/Issue automatically when generated/)).toBeDisabled();
  await expect(page.getByText("Your role can't issue invoices")).toBeVisible();
});
