import { inflateSync } from "node:zlib";

import { detectFileType } from "@/lib/file-type";

// Checks a logo before the PDF libraries see it, and rebuilds it with only
// the parts that draw the picture (#7276).
//
// An upload is untrusted input, and Clerq is one process for every business.
// Everything here is bounded by the size of the file itself or by the limits
// below.

export type LogoLimits = {
  // Longest side in pixels.
  maxSide: number;
  // Unpacked size of a PNG. A JPEG goes into the PDF as it is.
  maxRawBytes: number;
};

// For a new logo: it is printed at 180 x 48 points, so 2000 pixels is plenty.
export const NEW_LOGO_LIMITS: LogoLimits = {
  maxSide: 2000,
  maxRawBytes: 40 * 1024 * 1024,
};

// For a logo that is already stored. Wider, so an honest large logo from
// before the check doesn't vanish from invoices: 4000 x 4000 with
// transparency still fits.
export const STORED_LOGO_LIMITS: LogoLimits = {
  maxSide: 16_384,
  maxRawBytes: 65 * 1024 * 1024,
};

export type LogoResult = { ok: true; dataUrl: string } | { ok: false; message: string };

class LogoError extends Error {}

const BROKEN = "That logo can't be read. Save it again as a PNG or JPEG and try once more";

function checkSize(width: number, height: number, limits: LogoLimits) {
  if (width < 1 || height < 1) throw new LogoError(BROKEN);
  if (width > limits.maxSide || height > limits.maxSide) {
    throw new LogoError(
      `That logo is too large - keep it under ${limits.maxSide} x ${limits.maxSide} pixels`,
    );
  }
}

// ----- PNG -----

const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const PNG_DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};
// Adam7: x start, y start, x step, y step of each pass.
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

function cleanPng(bytes: Buffer, limits: LogoLimits): Buffer {
  const kept: Buffer[] = [bytes.subarray(0, 8)];
  const pixels: Buffer[] = [];
  let header: { width: number; height: number; depth: number; colour: number; interlaced: boolean } | null =
    null;
  let paletteEntries = 0;
  let ended = false;

  for (let pos = 8; !ended; ) {
    if (pos + 12 > bytes.length) throw new LogoError(BROKEN);
    const length = bytes.readUInt32BE(pos);
    if (length > bytes.length - pos - 12) throw new LogoError(BROKEN);
    const type = bytes.toString("latin1", pos + 4, pos + 8);
    const body = bytes.subarray(pos + 8, pos + 8 + length);
    const chunk = bytes.subarray(pos, pos + 12 + length);
    pos += 12 + length;

    if ((type === "IHDR") !== (header === null)) throw new LogoError(BROKEN);
    switch (type) {
      case "IHDR": {
        if (length !== 13) throw new LogoError(BROKEN);
        header = {
          width: body.readUInt32BE(0),
          height: body.readUInt32BE(4),
          depth: body[8],
          colour: body[9],
          interlaced: body[12] === 1,
        };
        if (!PNG_DEPTHS[header.colour]?.includes(header.depth) || body[10] || body[11] || body[12] > 1) {
          throw new LogoError(BROKEN);
        }
        checkSize(header.width, header.height, limits);
        kept.push(chunk);
        break;
      }
      case "PLTE":
        if (paletteEntries || pixels.length || !length || length % 3 || length > 768) {
          throw new LogoError(BROKEN);
        }
        paletteEntries = length / 3;
        kept.push(chunk);
        break;
      case "tRNS": {
        const colour = header!.colour;
        const fits =
          colour === 3 ? length > 0 && length <= paletteEntries : length === (colour === 0 ? 2 : 6);
        if (pixels.length || (colour !== 0 && colour !== 2 && colour !== 3) || !fits) {
          throw new LogoError(BROKEN);
        }
        kept.push(chunk);
        break;
      }
      case "IDAT":
        pixels.push(body);
        kept.push(chunk);
        break;
      case "IEND":
        kept.push(chunk);
        ended = true;
        break;
      // Everything else (text, colour profiles, dates) isn't drawn.
    }
  }
  if (!header || !pixels.length || (header.colour === 3 && !paletteEntries)) {
    throw new LogoError(BROKEN);
  }

  // Unpack it once here, never past the size the header promises, and check
  // the filter of every row.
  const { width, height } = header;
  const bitsPerPixel = PNG_CHANNELS[header.colour] * header.depth;
  const passes = (header.interlaced ? ADAM7 : [[0, 0, 1, 1]])
    .map(([x, y, dx, dy]) => ({
      columns: Math.ceil((width - x) / dx),
      rows: Math.ceil((height - y) / dy),
    }))
    .filter((pass) => pass.columns > 0 && pass.rows > 0)
    .map((pass) => ({ rows: pass.rows, stride: 1 + Math.ceil((pass.columns * bitsPerPixel) / 8) }));
  const rawBytes = passes.reduce((sum, pass) => sum + pass.rows * pass.stride, 0);
  if (rawBytes > limits.maxRawBytes) throw new LogoError("That logo is too large - make it smaller");
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(pixels), { maxOutputLength: rawBytes });
  } catch {
    throw new LogoError(BROKEN);
  }
  if (raw.length !== rawBytes) throw new LogoError(BROKEN);
  let at = 0;
  for (const pass of passes) {
    for (let row = 0; row < pass.rows; row += 1, at += pass.stride) {
      if (raw[at] > 4) throw new LogoError(BROKEN);
    }
  }
  return Buffer.concat(kept);
}

// ----- JPEG -----

// Which way up the photo goes (1-8), the one thing in the EXIF data the PDF
// uses. Only the first list of entries is read, never past the segment.
function exifOrientation(segment: Buffer): number | null {
  if (segment.toString("latin1", 0, 6) !== "Exif\0\0") return null;
  const tiff = segment.subarray(6);
  if (tiff.length < 14) return null;
  const order = tiff.toString("latin1", 0, 2);
  if (order !== "MM" && order !== "II") return null;
  const u16 = (at: number) => (order === "MM" ? tiff.readUInt16BE(at) : tiff.readUInt16LE(at));
  const start = order === "MM" ? tiff.readUInt32BE(4) : tiff.readUInt32LE(4);
  if (start + 2 > tiff.length) return null;
  const count = u16(start);
  for (let i = 0; i < count; i += 1) {
    const entry = start + 2 + i * 12;
    if (entry + 12 > tiff.length) return null;
    if (u16(entry) !== 0x0112) continue;
    const value = u16(entry + 8);
    return u16(entry + 2) === 3 && value >= 1 && value <= 8 ? value : null;
  }
  return null;
}

// A fresh EXIF segment that holds the orientation and nothing else.
function orientationSegment(orientation: number): Buffer {
  const segment = Buffer.alloc(36);
  segment.writeUInt16BE(0xffe1, 0);
  segment.writeUInt16BE(34, 2);
  segment.write("Exif\0\0MM", 4, "latin1");
  segment.writeUInt16BE(42, 12);
  segment.writeUInt32BE(8, 14); // where the entries start
  segment.writeUInt16BE(1, 18); // one entry
  segment.writeUInt16BE(0x0112, 20);
  segment.writeUInt16BE(3, 22);
  segment.writeUInt32BE(1, 24);
  segment.writeUInt16BE(orientation, 28);
  return segment;
}

const EOI = Buffer.from([0xff, 0xd9]);

function cleanJpeg(bytes: Buffer, limits: LogoLimits): Buffer {
  const kept: Buffer[] = [];
  let jfif: Buffer | null = null;
  let orientation: number | null = null;
  let frame = false;
  let scan = false;

  for (let pos = 2; ; ) {
    // A file cut off after its picture data still draws in every viewer.
    if (pos >= bytes.length && scan) break;
    if (pos + 4 > bytes.length && !(scan && bytes[pos + 1] === 0xd9)) throw new LogoError(BROKEN);
    if (bytes[pos] !== 0xff) throw new LogoError(BROKEN);
    const marker = bytes[pos + 1];
    if (marker === 0xff) {
      pos += 1; // padding between segments
      continue;
    }
    if (marker === 0xd9) break;
    const length = bytes.readUInt16BE(pos + 2);
    if (length < 2 || pos + 2 + length > bytes.length) throw new LogoError(BROKEN);
    const body = bytes.subarray(pos + 4, pos + 2 + length);
    const segment = Buffer.concat([Buffer.from([0xff, marker]), bytes.subarray(pos + 2, pos + 2 + length)]);
    pos += 2 + length;

    if (marker === 0xe0) {
      // JFIF, without its thumbnail.
      if (!jfif && body.length >= 14 && body.toString("latin1", 0, 5) === "JFIF\0") {
        jfif = Buffer.concat([Buffer.from([0xff, 0xe0, 0, 16]), body.subarray(0, 12), Buffer.from([0, 0])]);
      }
    } else if (marker === 0xe1) {
      orientation ??= exifOrientation(body);
    } else if (marker === 0xee && body.toString("latin1", 0, 5) === "Adobe") {
      kept.push(segment); // says how the colours are stored
    } else if ((marker >= 0xe2 && marker <= 0xef) || marker === 0xfe) {
      // Other metadata and comments aren't drawn.
    } else if (marker === 0xdb) {
      if (!body.length || body.length % 65) throw new LogoError(BROKEN);
      kept.push(segment);
    } else if (marker === 0xc4) {
      kept.push(segment);
    } else if (marker === 0xdd) {
      if (body.length !== 2) throw new LogoError(BROKEN);
      kept.push(segment);
    } else if (marker >= 0xc0 && marker <= 0xc2) {
      const channels = body[5];
      if (frame || ![1, 3, 4].includes(channels) || body.length !== 6 + 3 * channels) {
        throw new LogoError(BROKEN);
      }
      checkSize(body.readUInt16BE(3), body.readUInt16BE(1), limits);
      frame = true;
      kept.push(segment);
    } else if (marker === 0xda) {
      if (!frame || body.length !== 4 + 2 * body[0]) throw new LogoError(BROKEN);
      scan = true;
      // The picture data runs to the next real marker.
      const from = pos;
      for (;;) {
        const next = bytes.indexOf(0xff, pos);
        if (next === -1 || next + 1 >= bytes.length) {
          pos = bytes.length;
          break;
        }
        const after = bytes[next + 1];
        if (after !== 0x00 && !(after >= 0xd0 && after <= 0xd7)) {
          pos = next;
          break;
        }
        pos = next + 2;
      }
      kept.push(segment, bytes.subarray(from, pos));
    } else {
      // Rare kinds of JPEG that browsers don't show either.
      throw new LogoError(BROKEN);
    }
  }
  if (!frame || !scan) throw new LogoError(BROKEN);
  return Buffer.concat([
    bytes.subarray(0, 2),
    ...(jfif ? [jfif] : []),
    ...(orientation ? [orientationSegment(orientation)] : []),
    ...kept,
    EOI,
  ]);
}

export function cleanLogo(dataUrl: string, limits: LogoLimits): LogoResult {
  const match = /^data:(image\/(?:png|jpeg));base64,/.exec(dataUrl);
  const bytes = match ? Buffer.from(dataUrl.slice(match[0].length), "base64") : null;
  if (!match || !bytes || detectFileType(bytes) !== match[1]) {
    return { ok: false, message: "Upload a PNG or JPEG image" };
  }
  try {
    const clean = match[1] === "image/png" ? cleanPng(bytes, limits) : cleanJpeg(bytes, limits);
    return { ok: true, dataUrl: match[0] + clean.toString("base64") };
  } catch (error) {
    // A LogoError says what to do; anything else is a file this code didn't expect.
    return { ok: false, message: error instanceof LogoError ? error.message : BROKEN };
  }
}
