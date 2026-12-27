// Collages and animations drawn in this browser (docs/EDITING.md, "Collages and animations"); the rules are in
// create.ts. A collage is drawn from the originals (decrypted here, turned and cropped as edited), an animation from
// the previews (2048 px, already edited). Nothing leaves the browser until the result goes up encrypted
// (items.ts uploadFile).
import { previewBytes, thumbUrl } from "../cache";
import type { Item } from "../items";
import { decodeImage, type Decoded } from "../media";
import { canvasJpeg, decodeOriginal, drawEdited, EDIT_LIMIT } from "./apply";
import { normEdit } from "./edit";
import { animSize, bitRate, encoderFps, frameTimes, PAPER, sourceCrop, type PxRect, type Shape, type View } from "./create";
import { mp4, type Sample } from "./mp4";

/** A photo as a picture to draw from (its edit applied), at most maxPx on its longer side. */
export async function editedPicture(it: Item, maxPx: number, fromOriginal: boolean): Promise<HTMLCanvasElement> {
  let d: Decoded | undefined;
  if (fromOriginal && it.size <= EDIT_LIMIT && !it.noOriginal) {
    try {
      d = await decodeOriginal(it);
      try { return drawEdited(d, normEdit(it.meta?.edit), maxPx); } finally { d.close(); }
    } catch { /* a format this browser can't decode: the preview below */ }
  }
  // the preview (or, without one, the thumbnail) is drawn with the edit already
  let bytes: Uint8Array;
  if (it.has_preview) bytes = await previewBytes(it);
  else bytes = new Uint8Array(await (await fetch(await thumbUrl(it))).arrayBuffer());
  d = await decodeImage(new File([bytes as BlobPart], "preview.jpg", { type: "image/jpeg" }));
  bytes.fill(0);
  try { return drawEdited(d, undefined, maxPx); } finally { d.close(); }
}

const free = (c: HTMLCanvasElement) => { c.width = c.height = 0; };

/** The collage as a JPEG: each photo drawn into its cell (one at a time, so only one original is in memory). */
export async function drawCollage(p: { items: Item[]; rects: PxRect[]; views: View[]; w: number; h: number; gap: boolean; onStep?: (done: number, total: number) => void }): Promise<Uint8Array> {
  const c = document.createElement("canvas");
  c.width = p.w; c.height = p.h;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, p.w, p.h);
  ctx.imageSmoothingQuality = "high";
  for (let i = 0; i < p.rects.length; i++) {
    p.onStep?.(i, p.rects.length);
    const r = p.rects[i];
    // sharp enough for the cell at the zoom chosen, never larger than needed
    const want = Math.ceil(Math.max(r.w, r.h) * Math.max(1, p.views[i].z) * 1.5);
    const pic = await editedPicture(p.items[i], Math.min(8192, want), true);
    const s = sourceCrop(pic.width, pic.height, r.w, r.h, p.views[i]);
    ctx.drawImage(pic, s.x, s.y, s.w, s.h, r.x, r.y, r.w, r.h);
    free(pic);
  }
  p.onStep?.(p.rects.length, p.rects.length);
  return canvasJpeg(c, 0.9);
}

/** Draws one frame: the photo covering the whole frame, centred. */
function drawFrame(ctx: CanvasRenderingContext2D, pic: HTMLCanvasElement, w: number, h: number) {
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, w, h);
  const s = sourceCrop(pic.width, pic.height, w, h, { z: 1, cx: 0.5, cy: 0.5 });
  ctx.drawImage(pic, s.x, s.y, s.w, s.h, 0, 0, w, h);
}

export interface Encoded { bytes: Uint8Array; mime: string; ext: string }

/** The H.264 profiles tried, best first (High, Main, Constrained Baseline; level 4.0). */
const AVC = ["avc1.640028", "avc1.4d0028", "avc1.42e028"];

/** Whether this browser can encode H.264 itself (WebCodecs); then the animation is made as fast as it can encode. */
export async function avcConfig(w: number, h: number, ms: number): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") return null;
  for (const codec of AVC) {
    const cfg: VideoEncoderConfig = { codec, width: w, height: h, bitrate: bitRate(ms), framerate: encoderFps(ms), avc: { format: "avc" }, latencyMode: "quality", bitrateMode: "variable" };
    try { if ((await VideoEncoder.isConfigSupported(cfg)).supported) return cfg; } catch { /* the next */ }
  }
  return null;
}

/** The pictures of the animation, one per photo, drawn to w × h. */
async function framesOf(items: Item[], w: number, h: number, onStep: (done: number, total: number) => void): Promise<HTMLCanvasElement[]> {
  const out: HTMLCanvasElement[] = [];
  for (let i = 0; i < items.length; i++) {
    onStep(i, items.length);
    const pic = await editedPicture(items[i], Math.max(w, h) * 2, false);
    const f = document.createElement("canvas");
    f.width = w; f.height = h;
    drawFrame(f.getContext("2d")!, pic, w, h);
    free(pic);
    out.push(f);
  }
  return out;
}

/**
 * The animation as a video. With WebCodecs (most current browsers): H.264 in an MP4, every frame a key frame (each is
 * a new photo), the time each shows exact. Without: the browser's recorder plays the frames onto a canvas stream in real
 * time (as long as the animation lasts) and gives a WebM or MP4, whichever it records.
 */
export async function encodeAnimation(items: Item[], shape: Shape, ms: number, onStep: (label: string, done: number, total: number) => void): Promise<Encoded> {
  const { w, h } = animSize(shape);
  const frames = await framesOf(items, w, h, (d, t) => onStep("prepare", d, t));
  try {
    const cfg = await avcConfig(w, h, ms);
    if (cfg) return { bytes: await webCodecs(frames, cfg, ms, (d, t) => onStep("encode", d, t)), mime: "video/mp4", ext: "mp4" };
    return await recorded(frames, w, h, ms, (d, t) => onStep("record", d, t));
  } finally { frames.forEach(free); }
}

async function webCodecs(frames: HTMLCanvasElement[], cfg: VideoEncoderConfig, ms: number, onStep: (done: number, total: number) => void): Promise<Uint8Array> {
  const samples: Sample[] = [];
  let avcC: Uint8Array | undefined, failed: unknown;
  const times = frameTimes(frames.length, ms);
  const encoder = new VideoEncoder({
    output: (chunk, md) => {
      const desc = md?.decoderConfig?.description;
      if (desc && !avcC) avcC = desc instanceof ArrayBuffer ? new Uint8Array(desc.slice(0)) : new Uint8Array((desc as ArrayBufferView).buffer.slice((desc as ArrayBufferView).byteOffset, (desc as ArrayBufferView).byteOffset + (desc as ArrayBufferView).byteLength));
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({ data, dur: chunk.duration ?? Math.round(ms * 1000), key: chunk.type === "key" });
    },
    error: (e) => { failed = e; },
  });
  try {
    encoder.configure(cfg);
    for (let i = 0; i < frames.length; i++) {
      onStep(i, frames.length);
      const vf = new VideoFrame(frames[i], { timestamp: times[i].ts, duration: times[i].dur });
      encoder.encode(vf, { keyFrame: true });
      vf.close();
      while (encoder.encodeQueueSize > 2) await new Promise((r) => setTimeout(r, 10));
      if (failed) throw failed;
    }
    await encoder.flush();
    if (failed) throw failed;
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
  onStep(frames.length, frames.length);
  if (!avcC || samples.length !== frames.length) throw new Error("This browser's video encoder gave no usable video.");
  // the frames in the order shown, each as long as chosen (the encoder may leave out a duration)
  return mp4(samples.map((s, i) => ({ ...s, dur: times[i].dur })), cfg.width, cfg.height, avcC);
}

/** The recorder's formats tried, best first. */
const RECORDED = [["video/mp4;codecs=avc1", "mp4"], ["video/webm;codecs=vp9", "webm"], ["video/webm;codecs=vp8", "webm"], ["video/webm", "webm"], ["video/mp4", "mp4"]] as const;

async function recorded(frames: HTMLCanvasElement[], w: number, h: number, ms: number, onStep: (done: number, total: number) => void): Promise<Encoded> {
  if (typeof MediaRecorder === "undefined") throw new Error("This browser can't make videos. Try a current version of another browser, or the Android app.");
  const pick = RECORDED.find(([m]) => MediaRecorder.isTypeSupported(m));
  if (!pick) throw new Error("This browser can't make videos. Try a current version of another browser, or the Android app.");
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d")!;
  ctx.drawImage(frames[0], 0, 0);
  const stream = c.captureStream(30);
  const rec = new MediaRecorder(stream, { mimeType: pick[0], videoBitsPerSecond: Math.min(8_000_000, bitRate(ms)) });
  const parts: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  const done = new Promise<void>((ok, bad) => { rec.onstop = () => ok(); rec.onerror = () => bad(new Error("The browser's recorder stopped.")); });
  rec.start();
  for (let i = 0; i < frames.length; i++) {
    onStep(i, frames.length);
    ctx.drawImage(frames[i], 0, 0);
    await new Promise((r) => setTimeout(r, ms));
  }
  rec.stop();
  stream.getTracks().forEach((t) => t.stop());
  await done;
  free(c);
  onStep(frames.length, frames.length);
  const blob = new Blob(parts, { type: pick[0].split(";")[0] });
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: pick[0].split(";")[0], ext: pick[1] };
}
