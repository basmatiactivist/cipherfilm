// Tiny synthetic files for the motion tests (never real photos): a JPEG with XMP, an MP4, Samsung's trailer, an
// Apple MakerNote and a QuickTime movie with a content identifier. Shared with the Android app's tests.

const enc = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);
export const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const be32 = (v: number) => Uint8Array.of((v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);
const be16 = (v: number) => Uint8Array.of((v >> 8) & 255, v & 255);

/** One ISO box. */
export const box = (type: string, ...body: Uint8Array[]) => { const b = cat(...body); return cat(be32(b.length + 8), enc(type), b); };

/** A minimal MP4: ftyp (brand), moov with an mvhd, mdat with `payload` bytes. */
export function mp4(payload = 64, brand = "isom"): Uint8Array {
  return cat(box("ftyp", enc(brand), be32(0x200), enc(brand), enc("mp41")), box("moov", box("mvhd", new Uint8Array(100))), box("mdat", new Uint8Array(payload).fill(7)));
}

/** A minimal JPEG: SOI, optional APP1 segments, a few bytes of "image", EOI. */
export function jpeg(...app1: Uint8Array[]): Uint8Array {
  const segs = app1.map((b) => cat(Uint8Array.of(0xff, 0xe1), be16(b.length + 2), b));
  return cat(Uint8Array.of(0xff, 0xd8), ...segs, Uint8Array.of(0xff, 0xda, 0, 2), new Uint8Array(200).fill(0x55), Uint8Array.of(0xff, 0xd9));
}

/** An XMP APP1 body with the given rdf:Description attributes and inner XML. */
export function xmp(attrs: string, inner = ""): Uint8Array {
  return enc(`http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description ${attrs}>${inner}</rdf:Description></rdf:RDF></x:xmpmeta>`);
}

/** Google's older form: MicroVideo with the offset from the end. */
export function microVideo(video = mp4()): Uint8Array {
  return cat(jpeg(xmp(`GCamera:MicroVideo="1" GCamera:MicroVideoVersion="1" GCamera:MicroVideoOffset="${video.length}"`)), video);
}

/** Google's newer form: Camera:MotionPhoto with a container directory. */
export function motionPhoto(video = mp4(), padding = 0): Uint8Array {
  const dir = `<Container:Directory><rdf:Seq><rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="${padding}"/></rdf:li><rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${video.length}"/></rdf:li></rdf:Seq></Container:Directory>`;
  return cat(jpeg(xmp(`Camera:MotionPhoto="1" Camera:MotionPhotoVersion="1"`, dir)), new Uint8Array(padding), video);
}

/** Samsung's form: the video after "MotionPhoto_Data", then a SEFT trailer. */
export function samsung(video = mp4()): Uint8Array {
  const sef = cat(enc("SEFH"), new Uint8Array(20), be32(0x01020304), enc("SEFT"));
  return cat(jpeg(), enc("MotionPhoto_Data"), video, sef);
}

/** An EXIF APP1 body whose IFD0 holds a MakerNote (tag 0x927c) with Apple's content identifier. */
export function appleExif(id: string): Uint8Array {
  const idBytes = cat(enc(id), Uint8Array.of(0));
  // the MakerNote: "Apple iOS\0" 00 01 "MM", IFD (1 entry), then the string; offsets from the MakerNote's start
  const strAt = 14 + 2 + 12 + 4;
  const maker = cat(enc("Apple iOS\0"), Uint8Array.of(0, 1), enc("MM"), be16(1), be16(0x0011), be16(2), be32(idBytes.length), be32(strAt), be32(0), idBytes);
  // TIFF: "MM" 42, IFD0 at 8 with the MakerNote entry
  const makerAt = 8 + 2 + 12 + 4;
  const tiff = cat(enc("MM"), be16(42), be32(8), be16(1), be16(0x927c), be16(7), be32(maker.length), be32(makerAt), be32(0), maker);
  return cat(enc("Exif\0\0"), tiff);
}

/** A QuickTime movie whose moov/meta holds Apple's content identifier (at the end, as phones write it). */
export function appleMov(id: string, moovFirst = false): Uint8Array {
  const key = enc("com.apple.quicktime.content.identifier");
  const other = enc("com.apple.quicktime.make");
  const keys = box("keys", be32(0), be32(2), cat(be32(other.length + 8), enc("mdta"), other), cat(be32(key.length + 8), enc("mdta"), key));
  const item = (i: number, v: string) => cat(be32(8 + 16 + v.length), be32(i), box("data", be32(1), be32(0), enc(v)));
  const ilst = box("ilst", item(1, "Apple"), item(2, id));
  const meta = box("meta", box("hdlr", new Uint8Array(24)), keys, ilst);
  const moov = box("moov", box("mvhd", new Uint8Array(100)), meta);
  const ftyp = box("ftyp", enc("qt  "), be32(0), enc("qt  "));
  const mdat = box("mdat", new Uint8Array(300).fill(1));
  return moovFirst ? cat(ftyp, moov, mdat) : cat(ftyp, mdat, moov);
}

/** read(offset, length) over bytes in memory. */
export const reader = (b: Uint8Array) => async (o: number, n: number) => b.slice(o, o + n);
