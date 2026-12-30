import { crc32, deflateSync } from "node:zlib";

import { expect, test } from "@playwright/test";
import { Client } from "pg";

import { DEMO_EMAIL, DEMO_STATE } from "./env";

// A logo from the settings page to the invoice PDF (#7276): the form makes a
// large picture smaller, the server refuses a file that isn't a picture.
test.use({ storageState: DEMO_STATE });

function chunk(type: string, body: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, "latin1"), body]);
  const out = Buffer.alloc(typed.length + 8);
  out.writeUInt32BE(body.length, 0);
  typed.copy(out, 4);
  out.writeUInt32BE(crc32(typed), typed.length + 4);
  return out;
}

function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc(height * (1 + width * 3)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function anInvoiceId(): Promise<string> {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const { rows } = await db.query(
      `select i.id from invoice i
         join business_member m on m.business_id = i.business_id
         join "user" u on u.id = m.user_id
        where u.email = $1 limit 1`,
      [DEMO_EMAIL],
    );
    return rows[0].id;
  } finally {
    await db.end();
  }
}

test("a large logo is made smaller, saved and printed; a fake one is refused", async ({ page }) => {
  await page.goto("/settings/branding");
  const picker = page.getByLabel("Logo", { exact: true });
  const preview = page.getByRole("img", { name: "Logo preview" });
  const save = page.getByRole("button", { name: "Save branding" });

  await picker.setInputFiles({ name: "fake.png", mimeType: "image/png", buffer: Buffer.from("hi") });
  await expect(page.getByText("Could not read that file")).toBeVisible();

  await picker.setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: png(3000, 600) });
  await expect(preview).toBeVisible();
  await save.click();
  await expect(page.getByText("Branding saved")).toBeVisible();

  await page.reload();
  await expect
    .poll(() => preview.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]))
    .toEqual([2000, 400]);

  const pdf = await page.request.get(`/api/invoices/${await anInvoiceId()}/pdf`);
  expect(pdf.status()).toBe(200);
  expect((await pdf.body()).includes("/Subtype /Image")).toBe(true);

  // Put it back for the other specs.
  await page.getByRole("button", { name: "Remove logo" }).click();
  await save.click();
  await expect(page.getByText("Branding saved")).toBeVisible();
});
