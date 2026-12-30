import { and, eq, isNotNull, ne, sql } from "drizzle-orm";

import type { Db } from "@/db";
import { schema } from "@/db";
import { lockForBusiness } from "@/db/lock";

// How much room a business's receipts may take (#7282). Receipts live in the
// database, so without a limit one business could fill the disk for everyone.
// CLERQ_RECEIPT_STORAGE_MB sets it; without it there is no limit, which suits
// an instance that serves its own owner.

const MB = 1024 * 1024;

export function receiptStorageLimit(
  env: Record<string, string | undefined> = process.env,
): number | null {
  const megabytes = Number(env.CLERQ_RECEIPT_STORAGE_MB?.trim() || Number.NaN);
  return Number.isFinite(megabytes) && megabytes > 0 ? megabytes * MB : null;
}

export class ReceiptStorageFullError extends Error {
  constructor(limit: number) {
    const size =
      limit >= 1024 * MB
        ? `${Number((limit / (1024 * MB)).toFixed(1))} GB`
        : `${Number((limit / MB).toFixed(1))} MB`;
    super(
      `This business has used its ${size} of receipt storage. Save the expense without a receipt, or remove receipts you no longer need.`,
    );
    this.name = "ReceiptStorageFullError";
  }
}

// A receipt is stored as base64, which is a third longer than the file.
function fileBytes(base64Length: number): number {
  return Math.floor((base64Length * 3) / 4);
}

// The size of the files a business has stored, apart from one expense's.
// Postgres knows the length of a stored value without reading it.
export async function storedReceiptBytes(
  db: Db,
  businessId: string,
  exceptExpenseId?: string,
): Promise<number> {
  const { expense } = schema;
  const [row] = await db
    .select({
      total: sql<string>`coalesce(sum(octet_length(${expense.receiptDataUrl})), 0)`,
    })
    .from(expense)
    .where(
      and(
        eq(expense.businessId, businessId),
        isNotNull(expense.receiptDataUrl),
        exceptExpenseId ? ne(expense.id, exceptExpenseId) : undefined,
      ),
    );
  return fileBytes(Number(row.total));
}

// Throws when this receipt would take the business over its limit. For an
// expense that has a receipt already, one that isn't larger always fits.
export async function assertReceiptFits(
  tx: Db,
  businessId: string,
  dataUrl: string,
  expenseId?: string,
): Promise<void> {
  const limit = receiptStorageLimit();
  if (limit === null) return;
  await lockForBusiness(tx, "receipt-storage", businessId);
  const others = await storedReceiptBytes(tx, businessId, expenseId);
  if (others + fileBytes(dataUrl.length) <= limit) return;
  if (expenseId) {
    const [current] = await tx
      .select({ length: sql<number | null>`octet_length(${schema.expense.receiptDataUrl})` })
      .from(schema.expense)
      .where(
        and(eq(schema.expense.businessId, businessId), eq(schema.expense.id, expenseId)),
      );
    if (!current || Number(current.length ?? 0) >= dataUrl.length) return;
  }
  throw new ReceiptStorageFullError(limit);
}
