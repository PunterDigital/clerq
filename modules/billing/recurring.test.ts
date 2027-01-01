import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { schema, type Db } from "@/db";
import { createClient } from "@/modules/clients/service";
import { createTestDatabase } from "@/db/testing";

import {
  createSchedule,
  deleteSchedule,
  generateNow,
  getSchedule,
  listGeneratedInvoices,
  listSchedules,
  MAX_ACTIVE_SCHEDULES,
  MAX_INVOICES_PER_BUSINESS_PER_RUN,
  runDueSchedules,
  SCHEDULE_RUN_FAILED,
  ScheduleLimitError,
  setScheduleStatus,
  startsTooLongAgo,
  updateSchedule,
  type ScheduleInput,
} from "./recurring";

const utc = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

let pglite: PGlite;
let db: Db;
let businessA: { id: string };
let businessB: { id: string };
let clientA: { id: string };
let clientB: { id: string };
const userA = "user-a";

function scheduleInput(
  clientId: string,
  overrides: Partial<ScheduleInput> = {},
): ScheduleInput {
  return {
    clientId,
    name: "Monthly retainer",
    currency: "EUR",
    taxTreatment: "zero_rated",
    frequency: "monthly",
    interval: 1,
    startDate: utc("2026-01-15"),
    netTermsDays: 14,
    autoIssue: false,
    lines: [{ description: "Retainer", amountMinor: 120000 }],
    ...overrides,
  };
}

async function invoicesFor(scheduleId: string, businessId: string) {
  return listGeneratedInvoices(db, businessId, scheduleId);
}

beforeAll(async () => {
  ({ pglite, db } = await createTestDatabase());

  [businessA] = await db
    .insert(schema.business)
    .values({ name: "Alpha Studio", currency: "EUR" })
    .returning();
  [businessB] = await db
    .insert(schema.business)
    .values({ name: "Beta Works", currency: "EUR" })
    .returning();
  await db
    .insert(schema.user)
    .values([{ id: userA, name: "Ada", email: "ada@alpha.test" }]);
  clientA = await createClient(db, businessA.id, userA, {
    name: "Alpha client",
    contacts: [],
  });
  clientB = await createClient(db, businessB.id, userA, {
    name: "Beta client",
    contacts: [],
  });
});

afterAll(async () => {
  await pglite.close();
});

describe("createSchedule", () => {
  it("stores the template and anchors the next run to the start date", async () => {
    const created = await createSchedule(db, businessA.id, scheduleInput(clientA.id));
    expect(created).not.toBeNull();
    expect(created?.nextRunAt).toEqual(utc("2026-01-15"));
    expect(created?.anchorDay).toBe(15);
    expect(created?.status).toBe("active");

    const full = await getSchedule(db, businessA.id, created!.id);
    expect(full?.lines).toHaveLength(1);
    expect(full?.lines[0].amountMinor).toBe(120000);
  });

  it("refuses a client from another business", async () => {
    expect(
      await createSchedule(db, businessA.id, scheduleInput(clientB.id)),
    ).toBeNull();
  });
});

describe("generateNow", () => {
  it("creates one draft dated at the occurrence, due after net terms", async () => {
    const s = await createSchedule(db, businessA.id, scheduleInput(clientA.id));
    const result = await generateNow(db, businessA.id, s!.id, utc("2026-01-20"));
    expect(result).toEqual({ generated: 1, issued: false, error: null });

    const invoices = await invoicesFor(s!.id, businessA.id);
    expect(invoices).toHaveLength(1);
    expect(invoices[0].status).toBe("draft");
    expect(invoices[0].totalMinor).toBe(120000);
    expect(invoices[0].issueDate).toEqual(utc("2026-01-15"));
    // 14 net days after the 15th.
    expect(invoices[0].dueDate).toEqual(utc("2026-01-29"));

    // The schedule advanced to the following month.
    const after = await getSchedule(db, businessA.id, s!.id);
    expect(after?.nextRunAt).toEqual(utc("2026-02-15"));
    expect(after?.generatedCount).toBe(1);

    // The generated invoice carries the fixed line.
    const [inv] = invoices;
    const lines = await db
      .select()
      .from(schema.invoiceLine)
      .where(eq(schema.invoiceLine.invoiceId, inv.id));
    expect(lines).toHaveLength(1);
    expect(lines[0].description).toBe("Retainer");
    expect(lines[0].totalMinor).toBe(120000);
  });

  it("won't generate for another business", async () => {
    const s = await createSchedule(db, businessA.id, scheduleInput(clientA.id));
    expect(await generateNow(db, businessB.id, s!.id, utc("2026-01-20"))).toBeNull();
  });
});

describe("runDueSchedules", () => {
  it("bills nothing before the first occurrence", async () => {
    const s = await createSchedule(
      db,
      businessA.id,
      scheduleInput(clientA.id, { startDate: utc("2026-06-01") }),
    );
    await runDueSchedules(db, utc("2026-05-01"));
    expect(await invoicesFor(s!.id, businessA.id)).toHaveLength(0);
    const after = await getSchedule(db, businessA.id, s!.id);
    expect(after?.nextRunAt).toEqual(utc("2026-06-01"));
  });

  it("catches up every occurrence owed up to now, then stops ahead of it", async () => {
    const s = await createSchedule(
      db,
      businessA.id,
      scheduleInput(clientA.id, { startDate: utc("2026-01-15") }),
    );
    // Jan 15, Feb 15, Mar 15 are all due by Mar 20; Apr 15 is not.
    await runDueSchedules(db, utc("2026-03-20"));
    expect(await invoicesFor(s!.id, businessA.id)).toHaveLength(3);
    const after = await getSchedule(db, businessA.id, s!.id);
    expect(after?.nextRunAt).toEqual(utc("2026-04-15"));
    expect(after?.generatedCount).toBe(3);

    // A second sweep at the same instant is a no-op (idempotent).
    await runDueSchedules(db, utc("2026-03-20"));
    expect(await invoicesFor(s!.id, businessA.id)).toHaveLength(3);
  });

  it("stops at an occurrence limit and ends the schedule", async () => {
    const s = await createSchedule(
      db,
      businessA.id,
      scheduleInput(clientA.id, {
        startDate: utc("2026-01-15"),
        occurrenceLimit: 2,
      }),
    );
    await runDueSchedules(db, utc("2026-06-20"));
    expect(await invoicesFor(s!.id, businessA.id)).toHaveLength(2);
    const after = await getSchedule(db, businessA.id, s!.id);
    expect(after?.status).toBe("ended");
  });

  it("stops once the next occurrence passes the end date", async () => {
    const s = await createSchedule(
      db,
      businessA.id,
      scheduleInput(clientA.id, {
        startDate: utc("2026-01-15"),
        endDate: utc("2026-02-20"),
      }),
    );
    await runDueSchedules(db, utc("2026-06-20"));
    // Jan 15 and Feb 15 fall on/before the end date; Mar 15 would not.
    expect(await invoicesFor(s!.id, businessA.id)).toHaveLength(2);
    expect((await getSchedule(db, businessA.id, s!.id))?.status).toBe("ended");
  });

  it("auto-issues generated drafts when the schedule says so", async () => {
    const s = await createSchedule(
      db,
      businessA.id,
      scheduleInput(clientA.id, {
        startDate: utc("2026-01-15"),
        occurrenceLimit: 1,
        autoIssue: true,
      }),
    );
    await runDueSchedules(db, utc("2026-01-20"));
    const invoices = await invoicesFor(s!.id, businessA.id);
    expect(invoices).toHaveLength(1);
    expect(invoices[0].status).toBe("sent");
    expect(invoices[0].number).toBeTruthy();
  });

  it("leaves an un-issuable draft and flags the schedule (fail loud)", async () => {
    // Reverse charge can't issue without both VAT numbers - the invoice stays
    // a draft and the schedule records why.
    const s = await createSchedule(
      db,
      businessA.id,
      scheduleInput(clientA.id, {
        startDate: utc("2026-01-15"),
        occurrenceLimit: 1,
        autoIssue: true,
        taxTreatment: "reverse_charge",
      }),
    );
    await runDueSchedules(db, utc("2026-01-20"));
    const invoices = await invoicesFor(s!.id, businessA.id);
    expect(invoices).toHaveLength(1);
    expect(invoices[0].status).toBe("draft");
    const after = await getSchedule(db, businessA.id, s!.id);
    expect(after?.lastError).toBeTruthy();
  });

  it("keeps an unexpected error in the log, and a plain sentence on the schedule (#7261)", async () => {
    const s = await createSchedule(
      db,
      businessA.id,
      scheduleInput(clientA.id, { startDate: utc("2026-01-15"), occurrenceLimit: 1 }),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await pglite.exec(
      `alter table invoice add constraint refuse check (schedule_id <> '${s!.id}')`,
    );
    try {
      const summary = await runDueSchedules(db, utc("2026-01-20"));
      expect(summary.errors).toBe(1);
      const failed = await getSchedule(db, businessA.id, s!.id);
      expect(failed?.lastError).toBe(SCHEDULE_RUN_FAILED);
      expect(log.mock.calls[0][0]).toContain(`Recurring invoice ${s!.id} failed`);
      expect(log.mock.calls[0][0]).toContain("constraint=refuse");
    } finally {
      await pglite.exec("alter table invoice drop constraint refuse");
      log.mockRestore();
    }
    // The next sweep makes the invoice after all and clears the sentence.
    await runDueSchedules(db, utc("2026-01-20"));
    expect(await invoicesFor(s!.id, businessA.id)).toHaveLength(1);
    expect((await getSchedule(db, businessA.id, s!.id))?.lastError).toBeNull();
  });
});

describe("a sweep shared by every business (#7288)", () => {
  async function newBusiness(name: string) {
    const [biz] = await db
      .insert(schema.business)
      .values({ name, currency: "EUR" })
      .returning();
    const client = await createClient(db, biz.id, userA, { name, contacts: [] });
    return { id: biz.id, clientId: client.id };
  }

  async function addSchedules(
    biz: { id: string; clientId: string },
    n: number,
    overrides: Partial<ScheduleInput> = {},
  ) {
    const input = scheduleInput(biz.clientId, overrides);
    return db
      .insert(schema.invoiceSchedule)
      .values(
        Array.from({ length: n }, () => ({
          ...input,
          businessId: biz.id,
          nextRunAt: input.startDate,
          anchorDay: input.frequency === "weekly" ? null : 15,
        })),
      )
      .returning();
  }

  const invoicesOf = (businessId: string) =>
    db
      .select({ id: schema.invoice.id, seq: schema.invoice.createdAt })
      .from(schema.invoice)
      .where(eq(schema.invoice.businessId, businessId))
      .orderBy(schema.invoice.createdAt);

  it("gives each business a turn, and rolls the rest over to the next sweep", async () => {
    const big = await newBusiness("Big backlog");
    const small = await newBusiness("One retainer");
    // Weekly since January: more than 200 due together, and all older than the
    // other business's single retainer.
    await addSchedules(big, 6, { frequency: "weekly", startDate: utc("2026-01-01") });
    await addSchedules(small, 1, { startDate: utc("2026-12-15") });
    const now = utc("2026-12-20");

    await runDueSchedules(db, now);
    const [first] = await invoicesOf(small.id);
    const afterOne = await invoicesOf(big.id);
    expect(afterOne).toHaveLength(MAX_INVOICES_PER_BUSINESS_PER_RUN);
    expect(afterOne.filter((inv) => inv.seq < first.seq)).toHaveLength(10);
    // Every schedule of the big one moved, not only the first.
    const schedules = await listSchedules(db, big.id);
    expect(schedules.every((s) => s.generatedCount > 0)).toBe(true);

    // 51 weeks each from January 1 to December 17.
    await runDueSchedules(db, now);
    expect(await invoicesOf(big.id)).toHaveLength(6 * 51);
    expect(await invoicesOf(small.id)).toHaveLength(1);
  }, 60_000);

  it("generates nothing for a suspended business", async () => {
    const biz = await newBusiness("Suspended");
    await addSchedules(biz, 1);
    await db
      .insert(schema.businessSuspension)
      .values({ businessId: biz.id, suspendedAt: utc("2026-01-10") });
    await runDueSchedules(db, utc("2026-03-20"));
    expect(await invoicesOf(biz.id)).toHaveLength(0);

    await db
      .delete(schema.businessSuspension)
      .where(eq(schema.businessSuspension.businessId, biz.id));
    await runDueSchedules(db, utc("2026-03-20"));
    expect(await invoicesOf(biz.id)).toHaveLength(3);
  });

  it("allows 200 active schedules; ones that already run above that keep running", async () => {
    const biz = await newBusiness("Many");
    const rows = await addSchedules(biz, MAX_ACTIVE_SCHEDULES + 5, {
      startDate: utc("2030-01-15"),
    });
    const input = scheduleInput(biz.clientId, { startDate: utc("2030-01-15") });
    await expect(createSchedule(db, biz.id, input)).rejects.toBeInstanceOf(ScheduleLimitError);
    expect((await listSchedules(db, biz.id)).every((s) => s.status === "active")).toBe(true);

    // Pausing always works; resuming needs room.
    await setScheduleStatus(db, biz.id, rows[0].id, "paused");
    await expect(
      setScheduleStatus(db, biz.id, rows[0].id, "active"),
    ).rejects.toBeInstanceOf(ScheduleLimitError);
    for (const row of rows.slice(1, 6)) await setScheduleStatus(db, biz.id, row.id, "ended");
    expect((await setScheduleStatus(db, biz.id, rows[0].id, "active"))?.status).toBe("active");
    await expect(createSchedule(db, biz.id, input)).rejects.toBeInstanceOf(ScheduleLimitError);
  }, 30_000);

  it("takes a start date up to a year back", () => {
    const now = new Date("2026-12-31T15:00:00Z");
    expect(startsTooLongAgo(utc("2025-12-31"), now)).toBe(false);
    expect(startsTooLongAgo(utc("2025-12-01"), now)).toBe(true);
    expect(startsTooLongAgo(utc("2027-06-01"), now)).toBe(false);
  });
});

describe("pause and resume", () => {
  it("resuming skips the occurrences missed while paused", async () => {
    const s = await createSchedule(
      db,
      businessA.id,
      scheduleInput(clientA.id, { startDate: utc("2026-01-15") }),
    );
    await setScheduleStatus(db, businessA.id, s!.id, "paused");
    // Resume in March: Jan/Feb/Mar occurrences are skipped, not back-billed.
    const resumed = await setScheduleStatus(
      db,
      businessA.id,
      s!.id,
      "active",
      utc("2026-03-20"),
    );
    expect(resumed?.status).toBe("active");
    expect(resumed?.nextRunAt).toEqual(utc("2026-04-15"));

    await runDueSchedules(db, utc("2026-03-25"));
    expect(await invoicesFor(s!.id, businessA.id)).toHaveLength(0);
  });

  it("won't reactivate an ended schedule", async () => {
    const s = await createSchedule(
      db,
      businessA.id,
      scheduleInput(clientA.id, { occurrenceLimit: 1 }),
    );
    await runDueSchedules(db, utc("2026-06-20"));
    expect((await getSchedule(db, businessA.id, s!.id))?.status).toBe("ended");
    expect(
      await setScheduleStatus(db, businessA.id, s!.id, "active", utc("2026-07-01")),
    ).toBeNull();
  });
});

describe("updateSchedule", () => {
  it("replaces lines and re-pins next run when nothing has generated yet", async () => {
    const s = await createSchedule(db, businessA.id, scheduleInput(clientA.id));
    const updated = await updateSchedule(
      db,
      businessA.id,
      s!.id,
      scheduleInput(clientA.id, {
        name: "Bigger retainer",
        startDate: utc("2026-02-01"),
        lines: [
          { description: "Retainer", amountMinor: 150000 },
          { description: "Hosting", amountMinor: 5000 },
        ],
      }),
    );
    expect(updated?.name).toBe("Bigger retainer");
    expect(updated?.nextRunAt).toEqual(utc("2026-02-01"));
    const full = await getSchedule(db, businessA.id, s!.id);
    expect(full?.lines).toHaveLength(2);
  });
});

describe("deleteSchedule", () => {
  it("removes the schedule but keeps the invoices it produced", async () => {
    const s = await createSchedule(db, businessA.id, scheduleInput(clientA.id));
    await generateNow(db, businessA.id, s!.id, utc("2026-01-20"));
    const [invoice] = await invoicesFor(s!.id, businessA.id);

    expect(await deleteSchedule(db, businessA.id, s!.id)).toEqual({ id: s!.id });
    expect(await getSchedule(db, businessA.id, s!.id)).toBeNull();

    // The invoice survives, detached from the deleted schedule.
    const [survivor] = await db
      .select()
      .from(schema.invoice)
      .where(
        and(
          eq(schema.invoice.businessId, businessA.id),
          eq(schema.invoice.id, invoice.id),
        ),
      );
    expect(survivor).toBeDefined();
    expect(survivor.scheduleId).toBeNull();
  });
});

describe("listSchedules", () => {
  it("scopes to the business and sums the template total", async () => {
    const listA = await listSchedules(db, businessA.id);
    expect(listA.length).toBeGreaterThan(0);
    for (const row of listA) {
      expect(row.clientName).toBe("Alpha client");
      expect(row.subtotalMinor).toBeGreaterThan(0);
    }
    // Business B never created a schedule.
    expect(await listSchedules(db, businessB.id)).toHaveLength(0);
  });
});
