import { crc32, deflateSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { buildInvoicePdfData } from "@/modules/billing/pdf-data";

import { buildInvoicePdf } from "./invoice-document";
import { cleanLogo, NEW_LOGO_LIMITS, STORED_LOGO_LIMITS } from "./logo-image";

// The broken files here are only ever given to cleanLogo, never straight to
// the PDF libraries.

function chunk(type: string, body: Buffer): Buffer {
  const name = Buffer.from(type, "latin1");
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(body.length, 0);
  name.copy(out, 4);
  body.copy(out, 8);
  out.writeUInt32BE(crc32(Buffer.concat([name, body])), 8 + body.length);
  return out;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function ihdr(width: number, height: number, depth = 8, colour = 2, interlace = 0): Buffer {
  const body = Buffer.alloc(13);
  body.writeUInt32BE(width, 0);
  body.writeUInt32BE(height, 4);
  body.set([depth, colour, 0, 0, interlace], 8);
  return chunk("IHDR", body);
}

const IEND = chunk("IEND", Buffer.alloc(0));
const png = (...chunks: Buffer[]) => Buffer.concat([SIGNATURE, ...chunks, IEND]);
const pngUrl = (bytes: Buffer) => `data:image/png;base64,${bytes.toString("base64")}`;
const jpegUrl = (bytes: Buffer) => `data:image/jpeg;base64,${bytes.toString("base64")}`;
const bytesOf = (dataUrl: string) =>
  Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");

// A plain RGB picture, every row unfiltered.
const rgbRows = (width: number, height: number) => Buffer.alloc(height * (1 + width * 3));
const rgbPng = (width: number, height: number, ...extra: Buffer[]) =>
  png(ihdr(width, height), ...extra, chunk("IDAT", deflateSync(rgbRows(width, height))));

const refused = (dataUrl: string, limits = NEW_LOGO_LIMITS) => {
  const result = cleanLogo(dataUrl, limits);
  expect(result.ok).toBe(false);
  return result.ok ? "" : result.message;
};
const cleaned = (dataUrl: string, limits = NEW_LOGO_LIMITS) => {
  const result = cleanLogo(dataUrl, limits);
  if (!result.ok) throw new Error(result.message);
  return bytesOf(result.dataUrl);
};

describe("PNG logos", () => {
  it("keeps the picture and drops what isn't drawn", () => {
    const text = chunk("tEXt", Buffer.from("Comment\0hello"));
    expect(cleaned(pngUrl(rgbPng(20, 10, text)))).toEqual(rgbPng(20, 10));
    // Nothing after the end of the picture either.
    expect(cleaned(pngUrl(Buffer.concat([rgbPng(20, 10), Buffer.from("tail")])))).toEqual(
      rgbPng(20, 10),
    );
  });

  it("accepts indexed, transparent and interlaced files", () => {
    const indexed = png(
      ihdr(3, 2, 2, 3),
      chunk("PLTE", Buffer.alloc(9)),
      chunk("tRNS", Buffer.from([0, 255])),
      chunk("IDAT", deflateSync(Buffer.alloc(2 * 2))),
    );
    expect(cleaned(pngUrl(indexed))).toEqual(indexed);
    // 5x5 RGBA in Adam7: passes of 1x1, 1x1, 2x1, 1x2, 3x1, 2x3 and 5x2.
    const passes = [[1, 1], [1, 1], [2, 1], [1, 2], [3, 1], [2, 3], [5, 2]];
    const size = passes.reduce((sum, [w, h]) => sum + h * (1 + w * 4), 0);
    const adam7 = png(ihdr(5, 5, 8, 6, 1), chunk("IDAT", deflateSync(Buffer.alloc(size))));
    expect(cleaned(pngUrl(adam7))).toEqual(adam7);
  });

  it("refuses more than 2000 pixels a side, by the header alone", () => {
    expect(cleaned(pngUrl(rgbPng(2000, 1))).length).toBeGreaterThan(0);
    expect(refused(pngUrl(rgbPng(2001, 1)))).toMatch(/2000 x 2000/);
    expect(refused(pngUrl(png(ihdr(50_000, 50_000), chunk("IDAT", Buffer.alloc(9)))))).toMatch(
      /too large/,
    );
    // A stored logo may be larger, but not without end.
    expect(cleaned(pngUrl(rgbPng(3000, 10)), STORED_LOGO_LIMITS).length).toBeGreaterThan(0);
    expect(
      refused(pngUrl(png(ihdr(16_000, 16_000), chunk("IDAT", Buffer.alloc(9)))), STORED_LOGO_LIMITS),
    ).toMatch(/too large/);
  });

  it("refuses a small file that unpacks to far more than its header says", () => {
    const bomb = png(ihdr(1, 1), chunk("IDAT", deflateSync(Buffer.alloc(50 * 1024 * 1024))));
    expect(bomb.length).toBeLessThan(100_000);
    refused(pngUrl(bomb));
  });

  it("refuses broken files", () => {
    const rows = rgbRows(4, 4);
    const wrongFilter = Buffer.from(rows);
    wrongFilter[13] = 9;
    const idat = (raw: Buffer) => chunk("IDAT", deflateSync(raw));
    for (const bytes of [
      png(ihdr(4, 4), idat(wrongFilter)),
      png(ihdr(4, 4), idat(rows.subarray(1))), // a byte short
      png(ihdr(4, 4)), // no picture
      png(idat(rows), ihdr(4, 4)), // picture before the header
      png(ihdr(4, 4), ihdr(1, 1), idat(rows)),
      png(ihdr(0, 4), idat(rows)),
      png(ihdr(4, 4, 3), idat(rows)), // no such depth
      png(ihdr(4, 4, 8, 3), idat(Buffer.alloc(20))), // colours without a palette
      png(ihdr(4, 4), chunk("IDAT", Buffer.from("not packed"))),
      rgbPng(4, 4).subarray(0, 60), // cut off
      SIGNATURE,
    ]) {
      refused(pngUrl(bytes));
    }
  });
});

// 24 x 12 pixels, made with sharp: EXIF with orientation 6 (turned a quarter).
const JPEG = Buffer.from("/9j/4QC8RXhpZgAASUkqAAgAAAAGABIBAwABAAAABgAAABoBBQABAAAAVgAAABsBBQABAAAAXgAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAGmHBAABAAAAZgAAAAAAAAA4YwAA6AMAADhjAADoAwAABgAAkAcABAAAADAyMTABkQcABAAAAAECAwAAoAcABAAAADAxMDABoAMAAQAAAP//AAACoAQAAQAAABgAAAADoAQAAQAAAAwAAAAAAAAA/+IB8ElDQ19QUk9GSUxFAAEBAAAB4GxjbXMEIAAAbW50clJHQiBYWVogB+IAAwAUAAkADgAdYWNzcE1TRlQAAAAAc2F3c2N0cmwAAAAAAAAAAAAAAAAAAPbWAAEAAAAA0y1oYW5keem/Vlo+AbaDI4VVRvdPqgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAKZGVzYwAAAPwAAAAkY3BydAAAASAAAAAid3RwdAAAAUQAAAAUY2hhZAAAAVgAAAAsclhZWgAAAYQAAAAUZ1hZWgAAAZgAAAAUYlhZWgAAAawAAAAUclRSQwAAAcAAAAAgZ1RSQwAAAcAAAAAgYlRSQwAAAcAAAAAgbWx1YwAAAAAAAAABAAAADGVuVVMAAAAIAAAAHABzAFIARwBCbWx1YwAAAAAAAAABAAAADGVuVVMAAAAGAAAAHABDAEMAMAAAWFlaIAAAAAAAAPbWAAEAAAAA0y1zZjMyAAAAAAABDD8AAAXd///zJgAAB5AAAP2S///7of///aIAAAPcAADAcVhZWiAAAAAAAABvoAAAOPIAAAOPWFlaIAAAAAAAAGKWAAC3iQAAGNpYWVogAAAAAAAAJKAAAA+FAAC2xHBhcmEAAAAAAAMAAAACZmkAAPKnAAANWQAAE9AAAApb/9sAQwANCQoLCggNCwoLDg4NDxMgFRMSEhMnHB4XIC4pMTAuKS0sMzpKPjM2RjcsLUBXQUZMTlJTUjI+WmFaUGBKUVJP/9sAQwEODg4TERMmFRUmTzUtNU9PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09P/8AAEQgADAAYAwEiAAIRAQMRAf/EABUAAQEAAAAAAAAAAAAAAAAAAAAE/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABYBAQEBAAAAAAAAAAAAAAAAAAADBf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIwFmCAA/9k=", "base64");

const segment = (marker: number, body: Buffer) => {
  const head = Buffer.from([0xff, marker, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
};
const withSegment = (jpeg: Buffer, extra: Buffer) =>
  Buffer.concat([jpeg.subarray(0, 2), extra, jpeg.subarray(2)]);

describe("JPEG logos", () => {
  it("replaces the EXIF data with the orientation alone", () => {
    const out = cleaned(jpegUrl(JPEG));
    expect(out.length).toBeLessThan(JPEG.length);
    const exif = out.indexOf("Exif\0\0", 0, "latin1");
    expect(out.indexOf("Exif\0\0", exif + 1, "latin1")).toBe(-1);
    expect(out.readUInt16BE(exif - 2)).toBe(34);
    expect(out.readUInt16BE(exif + 24)).toBe(6);
    // Cleaning what is already clean changes nothing.
    expect(cleaned(jpegUrl(out))).toEqual(out);
  });

  it("drops EXIF entries other than the orientation", () => {
    const tiff = Buffer.alloc(26);
    tiff.write("MM", 0, "latin1");
    tiff.writeUInt16BE(42, 2);
    tiff.writeUInt32BE(8, 4);
    tiff.writeUInt16BE(1, 8);
    tiff.writeUInt16BE(0x0111, 10);
    tiff.writeUInt16BE(4, 12);
    tiff.writeUInt32BE(0xffffffff, 14);
    const crafted = withSegment(
      JPEG,
      segment(0xe1, Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff])),
    );
    const out = cleaned(jpegUrl(crafted));
    expect(out.includes(Buffer.from([0xff, 0xff, 0xff, 0xff]))).toBe(false);
    expect(out).toEqual(cleaned(jpegUrl(JPEG)));
  });

  it("drops comments, profiles and thumbnails", () => {
    const crafted = withSegment(
      withSegment(JPEG, segment(0xfe, Buffer.from("a comment"))),
      segment(0xe2, Buffer.from("ICC_PROFILE\0...")),
    );
    expect(cleaned(jpegUrl(crafted))).toEqual(cleaned(jpegUrl(JPEG)));
  });

  it("refuses broken files", () => {
    const frameAt = JPEG.indexOf(Buffer.from([0xff, 0xc0]));
    const huge = Buffer.from(JPEG);
    huge.writeUInt16BE(60_000, frameAt + 7);
    expect(refused(jpegUrl(huge))).toMatch(/2000 x 2000/);
    for (const bytes of [
      JPEG.subarray(0, frameAt + 4),
      withSegment(JPEG, Buffer.from([0xff, 0xe5, 0, 1])), // shorter than itself
      withSegment(JPEG, Buffer.from([0x00, 0x01])),
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      Buffer.from([0xff, 0xd8, 0xff]),
    ]) {
      refused(jpegUrl(bytes));
    }
  });
});

describe("cleanLogo", () => {
  it("refuses a file that isn't what its label says", () => {
    refused(jpegUrl(rgbPng(4, 4)));
    refused(pngUrl(JPEG));
    refused(pngUrl(Buffer.from("<svg/>")));
    refused("data:image/svg+xml;base64,PHN2Zy8+");
    refused("https://example.com/logo.png");
  });
});

describe("the invoice PDF", () => {
  const pdfWith = (logoDataUrl: string | null) =>
    buildInvoicePdf(
      buildInvoicePdfData({
        invoice: {
          status: "draft",
          number: null,
          currency: "EUR",
          issueDate: null,
          dueDate: null,
          subtotalMinor: 100,
          taxMinor: 0,
          totalMinor: 100,
          taxRateBp: 0,
          lines: [],
        } as unknown as Parameters<typeof buildInvoicePdfData>[0]["invoice"],
        business: { name: "A Co", address: null, vatNumber: null, logoDataUrl },
        client: { name: "B Co", address: null, companyNumber: null, vatNumber: null },
      }),
    );
  const hasImage = (pdf: Buffer) => pdf.includes("/Subtype /Image");

  it("prints a good logo, and leaves out a stored one that fails the check", async () => {
    expect(hasImage(await pdfWith(pngUrl(rgbPng(20, 10))))).toBe(true);
    expect(hasImage(await pdfWith(jpegUrl(JPEG)))).toBe(true);
    const bomb = png(ihdr(1, 1), chunk("IDAT", deflateSync(Buffer.alloc(50 * 1024 * 1024))));
    const without = await pdfWith(pngUrl(bomb));
    expect(without.subarray(0, 5).toString()).toBe("%PDF-");
    expect(hasImage(without)).toBe(false);
  }, 30_000);
});
