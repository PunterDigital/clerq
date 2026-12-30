import { unzipSync, strFromU8 } from "fflate";
import { describe, expect, it } from "vitest";

import {
  receiptEntryName,
  receiptsArchive,
  receiptsSummaryCsv,
  type ReceiptRow,
} from "./receipts-archive";

const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/1aHAAAAAElFTkSuQmCC";

const PNG = `data:image/png;base64,${PNG_BASE64}`;

// The whole archive for these rows and their stored receipts.
async function archiveOf(
  receipts: { row: ReceiptRow; dataUrl: string | null }[],
): Promise<Record<string, Uint8Array>> {
  const rows = receipts.map((receipt, i) => ({ ...receipt.row, id: String(i) }));
  const chunks: Uint8Array[] = [];
  for await (const chunk of receiptsArchive(rows, async (id) => receipts[Number(id)].dataUrl)) {
    chunks.push(chunk);
  }
  return unzipSync(new Uint8Array(Buffer.concat(chunks)));
}

function row(overrides: Partial<ReceiptRow> = {}): ReceiptRow {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    description: "Adobe subscription",
    amountMinor: 4999,
    currency: "EUR",
    vendor: "Adobe",
    category: "Software",
    status: "paid",
    incurredAt: new Date(2026, 6, 14), // 14 July 2026, local time
    receiptFilename: "invoice.png",
    ...overrides,
  };
}

describe("receiptEntryName", () => {
  it("prefixes the incurred date and keeps the uploaded name's stem", () => {
    expect(receiptEntryName(row(), "image/png", new Set())).toBe("2026-07-14 invoice.png");
  });

  it("derives the extension from the file's type, not the uploaded name", () => {
    const name = receiptEntryName(
      row({ receiptFilename: "scan.exe" }),
      "application/pdf",
      new Set(),
    );
    expect(name).toBe("2026-07-14 scan.pdf");
  });

  it("falls back to the description when the filename sanitises to nothing", () => {
    const name = receiptEntryName(
      row({ receiptFilename: "///" }),
      "image/png",
      new Set(),
    );
    expect(name).toBe("2026-07-14 Adobe subscription.png");
  });

  it("strips path separators and control characters from uploaded names", () => {
    const name = receiptEntryName(
      row({ receiptFilename: "../../etc:pass*wd?.png" }),
      "image/png",
      new Set(),
    );
    expect(name).not.toMatch(/[\\/:*?]/);
    expect(name.startsWith("2026-07-14 ")).toBe(true);
  });

  it("numbers colliding names instead of overwriting", () => {
    const taken = new Set<string>();
    expect(receiptEntryName(row(), "image/png", taken)).toBe("2026-07-14 invoice.png");
    expect(receiptEntryName(row(), "image/png", taken)).toBe("2026-07-14 invoice (2).png");
    expect(receiptEntryName(row(), "image/png", taken)).toBe("2026-07-14 invoice (3).png");
  });
});

describe("receiptsSummaryCsv", () => {
  it("lists one line per receipt with the amount in major units", () => {
    const csv = receiptsSummaryCsv([
      { row: row(), name: "2026-07-14 invoice.png" },
    ]);
    const [header, line] = csv.trim().split("\r\n");
    expect(header).toBe(
      "date,description,vendor,category,amount,currency,status,file",
    );
    expect(line).toBe(
      "2026-07-14,Adobe subscription,Adobe,Software,49.99,EUR,paid,2026-07-14 invoice.png",
    );
  });

  it("quotes fields containing commas and doubles embedded quotes", () => {
    const csv = receiptsSummaryCsv([
      {
        row: row({ description: 'Taxi, airport "express"', vendor: null }),
        name: "2026-07-14 invoice.png",
      },
    ]);
    expect(csv).toContain('"Taxi, airport ""express"""');
  });
});

describe("receiptsArchive", () => {
  it("produces a zip with each receipt's bytes and a summary.csv", async () => {
    const files = await archiveOf([
      { row: row(), dataUrl: PNG },
      {
        row: row({
          description: "Train ticket",
          receiptFilename: "ticket.png",
          incurredAt: new Date(2026, 6, 20),
        }),
        dataUrl: PNG,
      },
    ]);
    expect(Object.keys(files).sort()).toEqual([
      "2026-07-14 invoice.png",
      "2026-07-20 ticket.png",
      "summary.csv",
    ]);
    expect(files["2026-07-14 invoice.png"]).toEqual(
      new Uint8Array(Buffer.from(PNG_BASE64, "base64")),
    );
    const csv = strFromU8(files["summary.csv"]);
    expect(csv).toContain("2026-07-14 invoice.png");
    expect(csv).toContain("2026-07-20 ticket.png");
  });

  it("names each file after what it really is (#7276)", async () => {
    const asPng = (text: string) => `data:image/png;base64,${Buffer.from(text).toString("base64")}`;
    const files = await archiveOf([
      { row: row({ receiptFilename: "page.html" }), dataUrl: asPng("<html>") },
      { row: row({ receiptFilename: "scan.png" }), dataUrl: asPng("%PDF-1.7 ...") },
    ]);
    expect(Object.keys(files).sort()).toEqual([
      "2026-07-14 page.bin",
      "2026-07-14 scan.pdf",
      "summary.csv",
    ]);
  });

  it("skips receipts that are malformed, or removed in the meantime", async () => {
    const files = await archiveOf([
      { row: row(), dataUrl: PNG },
      { row: row({ receiptFilename: "broken.png" }), dataUrl: "not-a-data-url" },
      { row: row({ receiptFilename: "removed.png" }), dataUrl: null },
    ]);
    expect(Object.keys(files).sort()).toEqual(["2026-07-14 invoice.png", "summary.csv"]);
    expect(strFromU8(files["summary.csv"])).not.toMatch(/broken|removed/);
  });

  it("reads a receipt only when the one before it has been sent (#7282)", async () => {
    const loaded: string[] = [];
    const rows = ["a", "b", "c"].map((id) => row({ id }));
    const archive = receiptsArchive(rows, async (id) => {
      loaded.push(id);
      return PNG;
    });
    const seen = new Set<string>();
    for await (const chunk of archive) {
      expect(chunk.length).toBeGreaterThan(0);
      seen.add(loaded.join(""));
    }
    expect([...seen]).toEqual(["a", "ab", "abc"]);
  });
});
