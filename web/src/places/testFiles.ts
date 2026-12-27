// Synthetic JPEG and MP4 headers for the date tests (web and Android): built here, never real photos.

const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
export const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const u32 = (n: number) => new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const box = (t: string | Uint8Array, ...p: Uint8Array[]) => { const body = cat(...p); return cat(u32(8 + body.length), typeof t === "string" ? enc(t) : t, body); };
const utf8 = (s: string) => new TextEncoder().encode(s);
export const reader = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);

/** An mvhd box with this creation time (ms; null: 0, "not set"), version 0 (32-bit) or 1 (64-bit seconds from 1904). */
export function mvhd(ts: number | null, version: 0 | 1): Uint8Array {
  const secs = ts === null ? 0 : Math.round(ts / 1000) + 2_082_844_800;
  const t = version ? cat(u32(Math.floor(secs / 2 ** 32)), u32(secs >>> 0)) : u32(secs);
  return box("mvhd", new Uint8Array([version, 0, 0, 0]), t, t, new Uint8Array(88));
}

/** A QuickTime meta box with com.apple.quicktime.creationdate. */
export function quicktimeMeta(iso: string): Uint8Array {
  const key = (name: string) => cat(u32(8 + name.length), enc("mdta"), utf8(name));
  const keys = box("keys", u32(0), u32(2), key("com.apple.quicktime.make"), key("com.apple.quicktime.creationdate"));
  const data = (v: string) => box("data", u32(1), u32(0), utf8(v));
  const ilst = box("ilst", box(u32(1), data("Phone")), box(u32(2), data(iso)));
  return box("meta", box("hdlr", u32(0), u32(0), enc("mdta"), new Uint8Array(12)), keys, ilst);
}

/** An MP4 like a social app saves (major brand isom, an encoder tag, no date unless one is given). */
export function mp4(o: { mvhd?: Uint8Array; meta?: Uint8Array; metaInUdta?: boolean; moovLast?: boolean }): Uint8Array {
  const tool = box(cat(new Uint8Array([0xa9]), enc("too")), u32(0), utf8("Lavf58.76.100"));
  const udta = box("udta", tool, ...(o.meta && o.metaInUdta ? [o.meta] : []));
  const moov = box("moov", ...(o.mvhd ? [o.mvhd] : []), udta, ...(o.meta && !o.metaInUdta ? [o.meta] : []));
  const ftyp = box("ftyp", enc("isom"), u32(512), enc("isomiso2avc1mp41"));
  const mdat = box("mdat", new Uint8Array(4096));
  return o.moovLast ? cat(ftyp, mdat, moov) : cat(ftyp, moov, mdat);
}

/** EXIF tags for a JPEG: ASCII values, in IFD0 (tag < 0x8000) or the EXIF IFD. */
export type Tags = Partial<Record<"DateTime" | "DateTimeOriginal" | "CreateDate" | "OffsetTime" | "OffsetTimeOriginal" | "OffsetTimeDigitized", string>>;
const TAG: Record<keyof Tags, number> = { DateTime: 0x0132, DateTimeOriginal: 0x9003, CreateDate: 0x9004, OffsetTime: 0x9010, OffsetTimeOriginal: 0x9011, OffsetTimeDigitized: 0x9012 };

/** A 720×1280 JPEG whose EXIF has width, height, orientation, a user comment and light source, plus `tags`. */
export function jpeg(tags: Tags = {}): Uint8Array {
  type E = { tag: number; type: number; count: number; value: Uint8Array }; // value: the raw little-endian bytes
  const le16 = (n: number) => new Uint8Array([n & 255, n >> 8]);
  const le32 = (n: number) => new Uint8Array([n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255]);
  const ascii = (tag: number, s: string): E => { const v = cat(enc(s), new Uint8Array([0])); return { tag, type: 2, count: v.length, value: v }; };
  const ifd0: E[] = [{ tag: 0x0100, type: 4, count: 1, value: le32(720) }, { tag: 0x0101, type: 4, count: 1, value: le32(1280) }, { tag: 0x0112, type: 3, count: 1, value: cat(le16(1), le16(0)) }];
  const exif: E[] = [{ tag: 0x9208, type: 3, count: 1, value: cat(le16(0), le16(0)) }, { tag: 0x9286, type: 7, count: 16, value: cat(enc("ASCII\0\0\0"), enc("comment\0")) }];
  for (const [k, v] of Object.entries(tags) as [keyof Tags, string][]) (TAG[k] < 0x8000 ? ifd0 : exif).push(ascii(TAG[k], v));
  ifd0.push({ tag: 0x8769, type: 4, count: 1, value: le32(0) }); // the EXIF IFD's offset, set below
  // lay out: header (8), IFD0, its data, EXIF IFD, its data
  const size = (l: E[]) => 2 + l.length * 12 + 4;
  const dataSize = (l: E[]) => l.reduce((n, e) => n + (e.value.length > 4 ? e.value.length + (e.value.length & 1) : 0), 0);
  const ifd0At = 8, exifAt = ifd0At + size(ifd0) + dataSize(ifd0);
  ifd0[ifd0.length - 1].value = le32(exifAt);
  const write = (l: E[], at: number) => {
    l.sort((a, b) => a.tag - b.tag);
    const head: Uint8Array[] = [le16(l.length)], data: Uint8Array[] = [];
    let d = at + size(l);
    for (const e of l) {
      head.push(le16(e.tag), le16(e.type), le32(e.count));
      if (e.value.length <= 4) head.push(cat(e.value, new Uint8Array(4 - e.value.length)));
      else { head.push(le32(d)); data.push(e.value, new Uint8Array(e.value.length & 1)); d += e.value.length + (e.value.length & 1); }
    }
    head.push(le32(0));
    return cat(...head, ...data);
  };
  const tiff = cat(enc("II"), le16(42), le32(8), write(ifd0, ifd0At), write(exif, exifAt));
  const app1 = cat(enc("Exif\0\0"), tiff);
  const seg = cat(new Uint8Array([0xff, 0xe1, (app1.length + 2) >> 8, (app1.length + 2) & 255]), app1);
  const scan = new Uint8Array([0xff, 0xda, 0, 4, 1, 2, 3, 4, 5, 0xff, 0xd9]);
  return cat(new Uint8Array([0xff, 0xd8]), seg, scan);
}
