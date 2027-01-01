import { csvLine } from "@/lib/csv-write";
import { detectFileType, FILE_EXTENSION, type KnownFileType } from "@/lib/file-type";
import { uniqueName, zipStream, type ZipEntry } from "@/lib/zip-stream";
import { minorToMajor } from "@/modules/billing/currency";

// Builds the "all receipts for a period" zip: one file per receipt plus a
// summary.csv manifest tying each file back to its expense - the bundle a
// user hands to an accountant. Pure over the queried rows so naming and
// CSV rules are unit-testable without a database.

export type ReceiptRow = {
  id: string;
  description: string;
  amountMinor: number;
  currency: string;
  vendor: string | null;
  category: string | null;
  status: string;
  incurredAt: Date;
  receiptFilename: string | null;
};

function isoDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// Uploaded filenames are user-supplied: strip directory separators and
// characters that are unsafe in zip entries or on common filesystems, and
// keep the stem short so the date prefix stays readable.
function sanitizeStem(name: string): string {
  const stem = name
    .replace(/\.[A-Za-z0-9]{1,5}$/, "")
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  return stem.slice(0, 80).trim();
}

// "2026-07-14 adobe-invoice.pdf"; falls back to the expense description
// when the upload had no usable name. Collisions get " (2)", " (3)", ...
export function receiptEntryName(
  row: ReceiptRow,
  type: KnownFileType | null,
  taken: Set<string>,
): string {
  // The caller reads the type from the file itself; a file that is none of
  // the three doesn't get to keep its own extension (#7276).
  const ext = type ? FILE_EXTENSION[type] : "bin";
  const stem =
    sanitizeStem(row.receiptFilename ?? "") ||
    sanitizeStem(row.description) ||
    "receipt";
  return uniqueName(`${isoDate(row.incurredAt)} ${stem}`, ext, taken);
}

export function receiptsSummaryCsv(
  entries: { row: ReceiptRow; name: string }[],
): string {
  const header = [
    "date",
    "description",
    "vendor",
    "category",
    "amount",
    "currency",
    "status",
    "file",
  ];
  const lines = entries.map(({ row, name }) =>
    csvLine([
      isoDate(row.incurredAt),
      row.description,
      row.vendor ?? "",
      row.category ?? "",
      minorToMajor(row.amountMinor, row.currency),
      row.currency,
      row.status,
      name,
    ]),
  );
  return [csvLine(header), ...lines].join("");
}

// The stored data URL's base64 payload, decoded. A missing payload means a
// malformed row - skip it rather than corrupt the archive.
function receiptBytes(dataUrl: string): Uint8Array | null {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return null;
  try {
    return new Uint8Array(Buffer.from(dataUrl.slice(comma + 1), "base64"));
  } catch {
    return null;
  }
}

// The zip, piece by piece. `load` reads one receipt at a time (#7282). A receipt
// that was removed since the rows were read is left out.
export function receiptsArchive(
  rows: readonly ReceiptRow[],
  load: (expenseId: string) => Promise<string | null>,
): AsyncGenerator<Uint8Array, void, void> {
  return zipStream(receiptFiles(rows, load));
}

async function* receiptFiles(
  rows: readonly ReceiptRow[],
  load: (expenseId: string) => Promise<string | null>,
): AsyncGenerator<ZipEntry, void, void> {
  const taken = new Set<string>();
  const entries: { row: ReceiptRow; name: string }[] = [];
  for (const row of rows) {
    const dataUrl = await load(row.id);
    const bytes = dataUrl ? receiptBytes(dataUrl) : null;
    if (!bytes) continue;
    const name = receiptEntryName(row, detectFileType(bytes), taken);
    entries.push({ row, name });
    yield { name, bytes };
  }
  yield {
    name: "summary.csv",
    bytes: new TextEncoder().encode(receiptsSummaryCsv(entries)),
    compress: true,
  };
}
