/**
 * Whether exifr's HEIF reader (exifr 7.1.3, HeifFileParser.parse) gets through a file in bounded work. After it
 * reaches the top-level meta box it lists meta's sub-boxes with IsoBmffParser.parseBoxes, which does not stop at the
 * end of meta but walks on to the end of the whole file, and only a box of length 0 ends it. A crafted file of
 * 4-byte boxes then costs one object and one string per 4 bytes on the main thread, and freezes the page. The same
 * walks here, as exifr does them (its 64-bit length is hi | lo as a signed 32-bit number), bounded: false for more
 * than `most` boxes in either walk, or a length that moves the walk back or that exifr couldn't add up, and then
 * exifr isn't asked. Only for a file exifr takes as HEIF (its first two bytes are 0).
 */
export async function heifExifrBounded(size: number, read: (offset: number, length: number) => Promise<Uint8Array>, most = 1024): Promise<boolean> {
  const u32 = (b: Uint8Array, at: number) => (b[at] << 24 | b[at + 1] << 16 | b[at + 2] << 8 | b[at + 3]) >>> 0;
  /** exifr's parseBoxHead: the box's kind, its length (undefined where exifr would go to BigInt) and its start. */
  const head = async (at: number) => {
    const h = await read(at, 16);
    if (h.length < 8) return undefined;
    let length: number | undefined = u32(h, 0), start = at + 8;
    if (length === 1) {
      if (h.length < 16) return undefined;
      const hi = u32(h, 8), lo = u32(h, 12);
      length = hi < 0x100000 ? (hi | lo) : undefined; // exifr: (part1 << 32) | part2, i.e. part1 | part2
      start += 8;
    }
    return { kind: String.fromCharCode(...h.subarray(4, 8)), length, start };
  };
  if (size < 8) return false;
  // the top-level walk, from the end of ftyp until a box is meta
  let at = u32(await read(0, 4), 0);
  let meta: Awaited<ReturnType<typeof head>>;
  for (let n = 0; ; n++) {
    if (n >= most || at < 0 || at + 8 > size) return false;
    meta = await head(at);
    if (!meta) return false;
    if (meta.kind === "meta") break;
    if (meta.length === undefined || meta.length <= 0) return false;
    at += meta.length;
  }
  // meta's sub-boxes: from after its version and flags to the end of the file
  let off = meta.start + 4;
  for (let n = 0; off < size - 4; n++) {
    if (n >= most) return false;
    const b = await head(off);
    if (!b) return true; // exifr reads past the end and throws: it ends there
    if (b.length === 0) break;
    if (b.length === undefined || b.length < 0) return false;
    off += b.length;
  }
  return true;
}
