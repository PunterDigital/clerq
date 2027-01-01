import { Zip, ZipDeflate, ZipPassThrough } from "fflate";

// What a zip file can hold in this format, with some room to spare.
export const MAX_ZIP_FILES = 60_000;
export const MAX_ZIP_BYTES = 3.5 * 1024 ** 3;

export type ZipEntry = {
  name: string;
  bytes: Uint8Array;
  // Text gets compressed. Images and PDFs already are, so they are stored as
  // they come instead of burning CPU on bytes that won't shrink.
  compress?: boolean;
};

// A zip, piece by piece, holding one file at a time: the memory a download takes
// doesn't grow with its size (#7282).
export async function* zipStream(
  entries: AsyncIterable<ZipEntry>,
): AsyncGenerator<Uint8Array, void, void> {
  let ready: Uint8Array[] = [];
  let failure: Error | null = null;
  const zip = new Zip((error, chunk) => {
    if (error) failure = error;
    else ready.push(chunk);
  });
  const take = () => {
    if (failure) throw failure;
    const chunks = ready;
    ready = [];
    return chunks;
  };

  for await (const { name, bytes, compress } of entries) {
    const file = compress ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
    zip.add(file);
    file.push(bytes, true);
    yield* take();
  }
  zip.end();
  yield* take();
}

// "a.pdf", then "a (2).pdf", "a (3).pdf" for names that are taken already.
export function uniqueName(stem: string, ext: string, taken: Set<string>): string {
  let name = `${stem}.${ext}`;
  for (let n = 2; taken.has(name); n += 1) {
    name = `${stem} (${n}).${ext}`;
  }
  taken.add(name);
  return name;
}
