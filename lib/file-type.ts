// What a file really is, read from its first bytes (#7276). The type in a
// data URL or a mimeType field is only what the sender says it is.

export type KnownFileType = "image/png" | "image/jpeg" | "application/pdf";

export const FILE_EXTENSION: Record<KnownFileType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "application/pdf": "pdf",
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// PDF readers accept a little junk before the header, and some scanners
// write it, so "%PDF-" may start anywhere in the first kilobyte.
const PDF_HEADER_WINDOW = 1024;

export function detectFileType(bytes: Uint8Array): KnownFileType | null {
  const head = Buffer.from(
    bytes.buffer,
    bytes.byteOffset,
    Math.min(bytes.byteLength, PDF_HEADER_WINDOW),
  );
  if (head.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.includes("%PDF-", 0, "latin1")) return "application/pdf";
  return null;
}

// True when a base64 data URL holds the kind of file it says it holds. Only
// the start is decoded, so it costs the same for a large file.
export function dataUrlMatchesContent(dataUrl: string): boolean {
  const comma = dataUrl.indexOf(",");
  const declared = /^data:([^;,]+);base64$/.exec(dataUrl.slice(0, comma))?.[1];
  if (comma === -1 || !declared) return false;
  // 4 base64 characters are 3 bytes.
  const chars = Math.ceil(PDF_HEADER_WINDOW / 3) * 4;
  const head = Buffer.from(dataUrl.slice(comma + 1, comma + 1 + chars), "base64");
  return detectFileType(head) === declared;
}
