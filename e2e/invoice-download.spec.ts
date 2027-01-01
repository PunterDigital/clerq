import { readFileSync } from "node:fs";

import { expect, test, type Page } from "@playwright/test";
import { unzipSync } from "fflate";
import { Client } from "pg";

import { DEMO_EMAIL, DEMO_STATE } from "./env";

// Card #7928: all invoices of a period as a zip of PDFs or as one CSV. The
// invoice is inserted already issued, in a year no other spec uses.
test.use({ storageState: DEMO_STATE });

const stamp = Date.now();
const number = `2097-${stamp}`;
let clientId = "";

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
    const biz = await db.query<{ id: string }>(
      `select m.business_id as id from business_member m
         join "user" u on u.id = m.user_id where u.email = $1 limit 1`,
      [DEMO_EMAIL],
    );
    const businessId = biz.rows[0].id;
    const client = await db.query<{ id: string }>(
      `insert into client (business_id, name) values ($1, $2) returning id`,
      [businessId, `Download ${stamp}`],
    );
    clientId = client.rows[0].id;
    const invoice = await db.query<{ id: string }>(
      `insert into invoice (business_id, client_id, status, number, year, currency, issue_date,
         due_date, tax_treatment, tax_rate_percent, subtotal_minor, tax_minor, total_minor)
       values ($1, $2, 'sent', $3, 2097, 'EUR', '2097-03-04', '2097-04-03', 'zero_rated', '0',
         12500, 0, 12500)
       returning id`,
      [businessId, clientId, number],
    );
    await db.query(
      `insert into invoice_line (business_id, invoice_id, position, description, quantity,
         unit_price_minor, total_minor)
       values ($1, $2, 1, 'Archive work', '1', 12500, 12500)`,
      [businessId, invoice.rows[0].id],
    );
  });
});

test.afterAll(async () => {
  await withDb(async (db) => {
    await db.query(`delete from invoice where client_id = $1`, [clientId]);
    await db.query(`delete from activity where client_id = $1`, [clientId]);
    await db.query(`delete from client where id = $1`, [clientId]);
  });
});

async function download(page: Page, format: string) {
  await page.getByLabel("Format").selectOption(format);
  const waiting = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download all invoices" }).click();
  const file = await waiting;
  return { name: file.suggestedFilename(), bytes: readFileSync((await file.path()) as string) };
}

test("downloads the invoices of a period, and says when there are none", async ({ page }) => {
  await page.goto("/settings/data");
  // Dates filled in before the page is ready are not in the request.
  await expect(async () => {
    await page.getByLabel("Issued from").fill("2097-01-01");
    await page.getByLabel("Issued up to").fill("2097-01-31");
    await page.getByRole("button", { name: "Download all invoices" }).click();
    await expect(page.getByText("No invoices were issued in this period")).toBeVisible({
      timeout: 3_000,
    });
  }).toPass();

  await page.getByLabel("Issued up to").fill("2097-12-31");
  const zip = await download(page, "pdf");
  expect(zip.name).toBe("invoices-pdf-2097-01-01-to-2097-12-31.zip");
  const files = unzipSync(new Uint8Array(zip.bytes));
  expect(Object.keys(files)).toEqual([`invoice-${number}.pdf`]);
  expect(Buffer.from(files[`invoice-${number}.pdf`]).subarray(0, 5).toString()).toBe("%PDF-");
  await expect(page.getByText("No invoices were issued in this period")).toHaveCount(0);

  const csv = await download(page, "csv");
  expect(csv.name).toBe("invoices-csv-2097-01-01-to-2097-12-31.csv");
  expect(csv.bytes.toString("utf8")).toContain(`invoice,${number},2097-03-04,2097-04-03`);
});
