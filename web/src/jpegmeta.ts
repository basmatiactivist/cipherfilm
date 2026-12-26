// Thumbnails and previews carry no metadata (docs/SHARING.md §3.6): a shared album hands them to members (and a link
// to anyone holding it) even when the place was left out, so nothing of the original file's EXIF, XMP or comments
// may ride along. A canvas encode writes none today; this makes it so whatever the browser does: every APPn
// (APP1 Exif/XMP, APP2 ICC, APP13 IPTC, ...) and COM segment before the image data goes, except APP0 (JFIF), which
// holds no more than the pixel density. Anything that isn't a well-formed JPEG is returned as it is.
export function stripJpegMeta(jpeg: Uint8Array): Uint8Array {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return jpeg;
  const parts: Uint8Array[] = [jpeg.subarray(0, 2)];
  let o = 2, dropped = false;
  while (o + 4 <= jpeg.length && jpeg[o] === 0xff) {
    const marker = jpeg[o + 1];
    if (marker === 0xda || marker === 0xd9) break; // start of scan: the rest is image data
    const len = (jpeg[o + 2] << 8) | jpeg[o + 3];
    if (len < 2 || o + 2 + len > jpeg.length) return jpeg;
    const meta = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe;
    if (meta) dropped = true;
    else parts.push(jpeg.subarray(o, o + 2 + len));
    o += 2 + len;
  }
  if (!dropped) return jpeg;
  parts.push(jpeg.subarray(o));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

/** Whether a JPEG has any metadata segment left (the test's check, and a guard where one is wanted). */
export function hasJpegMeta(jpeg: Uint8Array): boolean {
  return stripJpegMeta(jpeg) !== jpeg;
}
