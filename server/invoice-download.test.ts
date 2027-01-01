import { PGlite } from "@electric-sql/pglite";
import { PDFDocument } from "@cantoo/pdf-lib";
import { and, eq } from "drizzle-orm";
import { strFromU8, unzipSync } from "fflate";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "@/app/api/invoices/download/route";
import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import { listIssuedDocuments } from "@/modules/billing/invoice-list-file";
import { resetUsage } from "@/server/usage-limit";

import { invoiceArchive } from "./invoice-archive";
import type { AppSession } from "./session";

// The download of all invoices (#7928), through the real route on PGlite.

let signedIn: AppSession | null = null;
vi.mock("@/server/session", () => ({
  getEffectiveSession: async () => signedIn,
}));

let pglite: PGlite;
let db: Db;
let bizId = "";
let clientId = "";

const as = (id: string, impersonating = false) => {
  signedIn = {
    user: { id, name: id, email: `${id}@t.dev` },
    session: { id: `${id}-s`, userId: id },
    ...(impersonating ? { impersonation: { id: "imp-1", adminUserId: "admin" } } : {}),
  } as unknown as AppSession;
};

const get = (query: string) =>
  GET(new Request(`http://localhost/api/invoices/download?${query}`));

async function unzip(res: Response) {
  expect(res.status).toBe(200);
  return unzipSync(new Uint8Array(await res.arrayBuffer()));
}

async function addInvoice(
  businessId: string,
  forClient: string,
  values: Partial<typeof schema.invoice.$inferInsert>,
  lines: { description: string; totalMinor: number }[],
) {
  const total = lines.reduce((sum, line) => sum + line.totalMinor, 0);
  const [row] = await db
    .insert(schema.invoice)
    .values({
      businessId,
      clientId: forClient,
      status: "sent",
      currency: "EUR",
      taxTreatment: "zero_rated",
      subtotalMinor: total,
      taxMinor: 0,
      totalMinor: total,
      ...values,
    })
    .returning();
  await db.insert(schema.invoiceLine).values(
    lines.map((line, i) => ({
      businessId,
      invoiceId: row.id,
      position: i + 1,
      description: line.description,
      quantity: "1",
      unitPriceMinor: line.totalMinor,
      totalMinor: line.totalMinor,
    })),
  );
  return row.id;
}

beforeAll(async () => {
  process.env.BETTER_AUTH_SECRET ??= "test-secret-invoice-download";
  process.env.BETTER_AUTH_URL ??= "http://localhost:3000";
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  await db
    .insert(schema.user)
    .values(["olive", "mike", "nora"].map((id) => ({ id, name: id, email: `${id}@t.dev` })));
  const address = { street: "Hauptstr. 5", city: "Berlin", postcode: "10115", region: null };
  const [biz, other] = await db
    .insert(schema.business)
    .values([
      {
        name: "Biz",
        currency: "EUR",
        einvoicingEnabled: true,
        taxConfig: { vatNumber: "DE123456789" },
        postalAddress: { ...address, country: "DE" },
      },
      { name: "Other Biz", currency: "EUR" },
    ])
    .returning();
  bizId = biz.id;
  await db.insert(schema.businessMember).values([
    { businessId: bizId, userId: "olive", role: "owner" },
    { businessId: bizId, userId: "mike", role: "member" },
    { businessId: other.id, userId: "nora", role: "owner" },
  ]);
  const [lumen, bare, foreign] = await db
    .insert(schema.client)
    .values([
      {
        businessId: bizId,
        name: "Lumen, Labs",
        vatNumber: "NL812345678B01",
        postalAddress: { ...address, country: "NL" },
      },
      { businessId: bizId, name: "No Address" },
      { businessId: other.id, name: "Foreign Client" },
    ])
    .returning();
  clientId = lumen.id;

  const first = await addInvoice(
    bizId,
    clientId,
    {
      number: "2025-0001",
      year: 2025,
      issueDate: new Date("2025-12-31T00:00:00Z"),
      dueDate: new Date("2026-01-30T00:00:00Z"),
      buyerReference: "PO-1",
    },
    [
      { description: "=SUM(A1)", totalMinor: 10000 },
      { description: 'Design, "round two"', totalMinor: 2550 },
    ],
  );
  await addInvoice(
    bizId,
    bare.id,
    {
      number: "2026-0001",
      year: 2026,
      status: "void",
      issueDate: new Date("2026-01-01T00:00:00Z"),
      dueDate: new Date("2026-01-31T00:00:00Z"),
    },
    [{ description: "Hosting", totalMinor: 500 }],
  );
  await addInvoice(bizId, clientId, { status: "draft" }, [
    { description: "Draft work", totalMinor: 700 },
  ]);
  await addInvoice(
    other.id,
    foreign.id,
    { number: "2026-0001", year: 2026, issueDate: new Date("2026-01-01T00:00:00Z") },
    [{ description: "Somebody else's", totalMinor: 900 }],
  );
  const [note] = await db
    .insert(schema.creditNote)
    .values({
      businessId: bizId,
      invoiceId: first,
      clientId,
      number: "CN-2026-0001",
      year: 2026,
      issueDate: new Date("2026-02-03T15:00:00Z"),
      currency: "EUR",
      reason: "Refund",
      buyerReference: "PO-1",
      taxTreatment: "zero_rated",
      taxRatePercent: "0",
      subtotalMinor: 2550,
      taxMinor: 0,
      totalMinor: 2550,
    })
    .returning();
  const [credited] = await db
    .select({ id: schema.invoiceLine.id })
    .from(schema.invoiceLine)
    .where(and(eq(schema.invoiceLine.invoiceId, first), eq(schema.invoiceLine.position, 2)));
  await db.insert(schema.creditNoteLine).values({
    businessId: bizId,
    creditNoteId: note.id,
    invoiceLineId: credited.id,
    position: 1,
    description: "Round two",
    quantity: "1",
    unitPriceMinor: 2550,
    totalMinor: 2550,
  });
}, 60_000);

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

beforeEach(async () => {
  resetUsage();
  as("olive");
  await db.update(schema.invoice).set({ einvoiceSentAt: null });
});

describe("who may download", () => {
  it("only people who may export, as themselves", async () => {
    as("mike");
    expect((await get("format=csv")).status).toBe(403);
    as("olive", true);
    expect((await get("format=csv")).status).toBe(403);
    as("olive");
    expect((await get("format=csv")).status).toBe(200);
  }, 60_000);

  it("only their own business", async () => {
    as("nora");
    const csv = await (await get("format=csv")).text();
    expect(csv).toContain("Somebody else's");
    expect(csv).not.toContain("Lumen");
  });

  it("10 times in 10 minutes; asking first doesn't count", async () => {
    for (let i = 0; i < 12; i += 1) {
      expect((await get("format=csv&check=1")).status).toBe(204);
    }
    for (let i = 0; i < 10; i += 1) {
      expect((await get("format=csv")).status).toBe(200);
    }
    expect((await get("format=csv&check=1")).status).toBe(429);
    expect((await get("format=csv")).status).toBe(429);
  });
});

describe("what it says no to", () => {
  it("explains a wrong request", async () => {
    expect((await get("format=doc")).status).toBe(400);
    expect((await get("format=csv&from=2026-02-31")).status).toBe(400);
    const swapped = await get("format=csv&from=2026-02-02&to=2026-02-01");
    expect(swapped.status).toBe(400);
    expect(await swapped.text()).toBe("The first day is after the last one");
    expect((await get("format=pdf&from=2030-01-01")).status).toBe(404);
  });

  it("offers no XML while e-invoicing is off", async () => {
    as("nora");
    expect((await get("format=xml")).status).toBe(409);
  });
});

describe("the CSV", () => {
  it("has a row per line, credit notes as negative amounts, and no drafts", async () => {
    const res = await get("format=csv");
    expect(res.headers.get("content-type")).toContain("text/csv");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const rows = new TextDecoder().decode(bytes).trimEnd().split("\r\n");
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatch(/^type,number,issue_date,/);
    expect(rows[1]).toBe(
      `invoice,2025-0001,2025-12-31,2026-01-30,${rows[1].split(",")[4]},"Lumen, Labs",NL812345678B01,,EUR,1,'=SUM(A1),1,100.00,100.00,zero_rated,0,125.50,0.00,125.50`,
    );
    expect(rows[2]).toContain('"Design, ""round two""",1,25.50,25.50');
    expect(rows[3]).toMatch(/^invoice,2026-0001,2026-01-01,2026-01-31,void,No Address/);
    expect(rows[4]).toBe(
      'credit note,CN-2026-0001,2026-02-03,,issued,"Lumen, Labs",NL812345678B01,2025-0001,EUR,1,Round two,1,25.50,-25.50,zero_rated,0,-25.50,0.00,-25.50',
    );
  });

  it("keeps to the period, both days included", async () => {
    const day = await (await get("format=csv&from=2026-01-01&to=2026-02-03")).text();
    expect(day).not.toContain("2025-12-31");
    expect(day).toContain("2026-0001");
    expect(day).toContain("CN-2026-0001");
    const before = await (await get("format=csv&to=2025-12-31")).text();
    expect(before.trimEnd().split("\r\n")).toHaveLength(3);
  });
});

describe("the zips", () => {
  it("holds a readable PDF of every document", async () => {
    const res = await get("format=pdf&to=2026-12-31");
    expect(res.headers.get("content-disposition")).toContain(
      "invoices-pdf-start-to-2026-12-31.zip",
    );
    const files = await unzip(res);
    expect(Object.keys(files).sort()).toEqual([
      "credit-note-CN-2026-0001.pdf",
      "invoice-2025-0001.pdf",
      "invoice-2026-0001.pdf",
    ]);
    const doc = await PDFDocument.load(files["invoice-2025-0001.pdf"]);
    expect(doc.getPageCount()).toBe(1);
  }, 60_000);

  it("names what can't become XML, and marks what went out as sent", async () => {
    const files = await unzip(await get("format=xml"));
    expect(Object.keys(files).sort()).toEqual([
      "credit-note-CN-2026-0001.xml",
      "invoice-2025-0001.xml",
      "not-included.txt",
    ]);
    expect(strFromU8(files["invoice-2025-0001.xml"])).toContain("<cbc:ID>2025-0001</cbc:ID>");
    const list = strFromU8(files["not-included.txt"]);
    expect(list).toContain("1 of 3 documents");
    expect(list).toMatch(/Invoice 2026-0001 \(No Address\): .+/);

    const sent = await db
      .select({ number: schema.invoice.number, at: schema.invoice.einvoiceSentAt })
      .from(schema.invoice)
      .where(eq(schema.invoice.businessId, bizId));
    expect(sent.filter((row) => row.at).map((row) => row.number)).toEqual(["2025-0001"]);
  }, 60_000);

  it("stops at its size limit and names the rest", async () => {
    const chunks: Uint8Array[] = [];
    const documents = await listIssuedDocuments(db, bizId);
    for await (const chunk of invoiceArchive(db, bizId, documents, {
      format: "xml",
      markSent: false,
      maxBytes: 10,
    })) {
      chunks.push(chunk);
    }
    const files = unzipSync(new Uint8Array(Buffer.concat(chunks)));
    expect(Object.keys(files)).toEqual(["not-included.txt"]);
    expect(strFromU8(files["not-included.txt"])).toContain("download a shorter period");
  });
});
