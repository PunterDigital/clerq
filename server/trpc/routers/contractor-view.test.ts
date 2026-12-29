import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { schema, setTestDb, type Db } from "@/db";
import { createTestDatabase } from "@/db/testing";
import type { Session } from "@/server/auth";

import { createCallerFactory } from "../init";
import { appRouter } from "./_app";

// What a contractor, a member and a viewer get back for the same data (#7225).
// The pages, the REST API and MCP all answer from these procedures.

let pglite: PGlite;
let db: Db;
let clientId = "";
let projectId = "";
let taskId = "";

const createCaller = createCallerFactory(appRouter);
const as = (id: string) =>
  createCaller({
    headers: new Headers(),
    session: { user: { id }, session: {} } as unknown as Session,
  });

const NOTE = "They pay late, ask for a deposit";
const entry = (hours: number) => ({
  taskId,
  startedAt: new Date(Date.now() - 5 * 3600_000),
  durationSeconds: hours * 3600,
  billable: true,
});

beforeAll(async () => {
  ({ pglite, db } = await createTestDatabase());
  setTestDb(db);
  const people = ["owner", "member", "accountant", "contractor", "viewer"] as const;
  await db
    .insert(schema.user)
    .values(people.map((id) => ({ id, name: id, email: `${id}@t.dev` })));
  const [biz] = await db
    .insert(schema.business)
    .values({ name: "View Co", currency: "EUR" })
    .returning();
  await db
    .insert(schema.businessMember)
    .values(people.map((id) => ({ businessId: biz.id, userId: id, role: id })));

  const owner = as("owner");
  const client = await owner.clients.create({ name: "Acme", contacts: [] });
  clientId = client.id;
  const project = await owner.projects.create({
    name: "Site",
    clientId,
    defaultRateMinor: 15_000,
    defaultRateCurrency: "EUR",
    budgetMinor: 900_000,
    budgetCurrency: "EUR",
  });
  projectId = project.id;
  taskId = (await owner.tasks.create({ projectId, data: { title: "Build" } })).id;
  await owner.clients.addNote({ clientId, text: NOTE });
  await owner.clients.setMemberRate({
    clientId,
    data: {
      userId: "member",
      billRateMinor: 12_000,
      billRateCurrency: "EUR",
      internalCostMinor: 4_500,
      internalCostCurrency: "EUR",
    },
  });
  await db.insert(schema.invoice).values({
    businessId: biz.id,
    clientId,
    taxTreatment: "zero_rated",
    status: "sent",
    currency: "EUR",
    subtotalMinor: 77_700,
    totalMinor: 77_700,
    number: "INV-1",
  });
  await owner.time.logManual(entry(3));
  await as("contractor").time.logManual(entry(1));
}, 60_000);

afterAll(async () => {
  setTestDb(undefined);
  await pglite.close();
});

describe("dashboard", () => {
  it("gives a contractor no invoices, client activity or colleagues' time", async () => {
    const summary = await as("contractor").dashboard.summary();
    expect(summary).toMatchObject({
      outstanding: null,
      recentInvoices: null,
      recentActivity: null,
      projects: { active: 1, openTasks: 1 },
      unbilledSeconds: 3600,
    });
    expect(JSON.stringify(summary)).not.toMatch(/Acme|INV-1|77700|deposit/);
  });

  it("still gives them to a member, without the text of notes", async () => {
    const summary = await as("member").dashboard.summary();
    expect(summary.outstanding?.totals).toEqual([{ currency: "EUR", totalMinor: 77_700 }]);
    expect(summary.recentInvoices).toHaveLength(1);
    expect(summary.recentActivity?.map((a) => a.type)).toContain("note");
    expect(summary.unbilledSeconds).toBe(4 * 3600);
    expect(JSON.stringify(summary)).not.toContain("deposit");
    // The client page is where the note is read.
    expect(JSON.stringify(await as("member").clients.activity({ clientId }))).toContain(NOTE);
  });

  it("counts a viewer's own unbilled time only", async () => {
    const summary = await as("viewer").dashboard.summary();
    expect(summary.recentInvoices).toHaveLength(1);
    expect(summary.unbilledSeconds).toBe(0);
  });
});

describe("project rate and budget", () => {
  it("are left out for a contractor", async () => {
    const project = await as("contractor").projects.get({ projectId });
    expect(project).toMatchObject({ name: "Site", clientName: "Acme" });
    for (const field of [
      "defaultRateMinor",
      "defaultRateCurrency",
      "defaultRateUnit",
      "budgetMinor",
      "budgetCurrency",
    ]) {
      expect(project).not.toHaveProperty(field);
    }
    await expect(as("contractor").reports.projectBudget({ projectId })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it.each(["owner", "member", "accountant", "viewer"])("are there for a %s", async (role) => {
    expect(await as(role).projects.get({ projectId })).toMatchObject({
      defaultRateMinor: 15_000,
      budgetMinor: 900_000,
    });
    expect(await as(role).reports.projectBudget({ projectId })).not.toBeNull();
  });
});

describe("time entries", () => {
  it("carry no client rate for a contractor, but keep it for the invoice", async () => {
    const contractor = as("contractor");
    const started = await contractor.time.start({ taskId });
    const stopped = await contractor.time.stop();
    for (const row of [started, stopped]) {
      expect(row).toMatchObject({ taskId });
      expect(row).not.toHaveProperty("rateMinor");
      expect(row).not.toHaveProperty("rateCurrency");
      expect(row).not.toHaveProperty("internalCostMinor");
    }
    const mine = await contractor.time.listMine({
      from: new Date(Date.now() - 24 * 3600_000),
      to: new Date(Date.now() + 3600_000),
    });
    expect(mine.length).toBeGreaterThan(0);
    expect(JSON.stringify([mine, await contractor.time.running()])).not.toMatch(/rate/i);
    const stored = (await as("owner").time.listForTask({ taskId })).find(
      (row) => row.id === stopped?.id,
    );
    expect(stored).toMatchObject({ rateMinor: 15_000, rateCurrency: "EUR" });
  });

  it("keep the client rate for a member", async () => {
    const [row] = await as("member").time.listForTask({ taskId });
    expect(row).toMatchObject({ rateMinor: 15_000 });
  });
});

describe("member rates", () => {
  const same = {
    userId: "member",
    billRateMinor: 12_000,
    billRateCurrency: "EUR",
  };

  it("return the internal cost only to callers who may view profit", async () => {
    const forMember = await as("member").clients.setMemberRate({ clientId, data: same });
    expect(forMember).toMatchObject({ billRateMinor: 12_000 });
    for (const field of ["internalCostMinor", "internalCostCurrency", "internalCostUnit"]) {
      expect(forMember).not.toHaveProperty(field);
    }

    // The stored cost survived that edit.
    const [listed] = await as("owner").clients.listMemberRates({ clientId });
    expect(listed).toMatchObject({ internalCostMinor: 4_500 });

    const removed = await as("member").clients.removeMemberRate({ clientId, userId: "member" });
    expect(removed).toMatchObject({ userId: "member" });
    expect(JSON.stringify(removed)).not.toContain("internalCost");

    const forOwner = await as("owner").clients.setMemberRate({
      clientId,
      data: { ...same, internalCostMinor: 4_500, internalCostCurrency: "EUR" },
    });
    expect(forOwner).toMatchObject({ internalCostMinor: 4_500, internalCostUnit: "hour" });
  });
});

describe("tracked time on the project board", () => {
  it("is the team's with time.viewAll and the caller's own without", async () => {
    const tracked = async (who: string) =>
      (await as(who).tasks.list({ projectId })).map((t) => [t.title, t.trackedSeconds]);
    const [[, team]] = await tracked("member");
    const [[title, own]] = await tracked("contractor");
    expect(team).toBeGreaterThanOrEqual(4 * 3600);
    expect(title).toBe("Build");
    expect(own).toBeGreaterThanOrEqual(3600);
    expect(own).toBeLessThan(3600 + 60);
    expect(await tracked("viewer")).toEqual([["Build", 0]]);
  });
});
