/* Concurrency proof for billing time (#7238): fills several drafts of one client
   at the same moment, over a real connection pool, and asserts that every hour
   ends up on exactly one of them. PGlite has a single connection, so the unit
   tests can't show this. Runs in CI against the Postgres service and locally
   with: pnpm exec tsx --env-file-if-exists=.env scripts/check-billing-concurrency.ts */

import { eq } from "drizzle-orm";

import { getDb, schema } from "@/db";
import { assertDemoDatabase } from "@/db/demo-guard";
import { generateLinesFromUnbilledTime } from "@/modules/billing/generate";
import { createDraftInvoice } from "@/modules/billing/invoices";

const DRAFTS = 5;
const ENTRIES = 40;
const ROUNDS = 5;
const RATE_MINOR = 6000;

async function main() {
  assertDemoDatabase();
  const db = getDb();
  const userId = `billing-check-${process.pid}`;
  await db
    .insert(schema.user)
    .values({ id: userId, name: "Race User", email: `${userId}@check.test` });
  const [business] = await db
    .insert(schema.business)
    .values({ name: `Billing Check ${process.pid}`, currency: "EUR" })
    .returning();

  for (let round = 1; round <= ROUNDS; round++) {
    const [client] = await db
      .insert(schema.client)
      .values({ businessId: business.id, name: `Race Client ${round}`, contacts: [] })
      .returning();
    const [project] = await db
      .insert(schema.project)
      .values({ businessId: business.id, clientId: client.id, name: "Race" })
      .returning();
    const [task] = await db
      .insert(schema.task)
      .values({ businessId: business.id, projectId: project.id, title: "Race" })
      .returning();
    const start = Date.parse("2026-01-05T09:00:00Z");
    await db.insert(schema.timeEntry).values(
      Array.from({ length: ENTRIES }, (_, i) => ({
        businessId: business.id,
        taskId: task.id,
        userId,
        startedAt: new Date(start + i * 3_600_000),
        endedAt: new Date(start + (i + 1) * 3_600_000),
        durationSeconds: 3600,
        billable: true,
        rateMinor: RATE_MINOR,
        rateCurrency: "EUR",
      })),
    );

    const drafts: { id: string }[] = [];
    for (let i = 0; i < DRAFTS; i++) {
      const draft = await createDraftInvoice(db, business.id, {
        clientId: client.id,
        currency: "EUR",
        taxTreatment: "zero_rated",
      });
      if (!draft) throw new Error("draft creation failed");
      drafts.push(draft);
    }

    const results = await Promise.all(
      drafts.map((draft, i) =>
        generateLinesFromUnbilledTime(db, business.id, {
          invoiceId: draft.id,
          grouping: "person_rate",
          // Half of them as "regenerate", which takes another path.
          replace: i % 2 === 1,
        }),
      ),
    );

    const filled = results.filter((result) => result.ok).length;
    const invoices = await db
      .select({ totalMinor: schema.invoice.totalMinor })
      .from(schema.invoice)
      .where(eq(schema.invoice.clientId, client.id));
    const billed = invoices.reduce((sum, invoice) => sum + invoice.totalMinor, 0);
    const expected = ENTRIES * RATE_MINOR;
    if (filled !== 1 || billed !== expected) {
      throw new Error(
        `round ${round}: ${filled} drafts were filled and ${billed} billed, expected 1 and ${expected}`,
      );
    }
  }
  console.log(`OK: ${DRAFTS} drafts filled at once billed the same ${ENTRIES} hours once`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error("Concurrency check failed:", error);
    process.exit(1);
  });
