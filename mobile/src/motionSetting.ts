// "Play motion photos once when they open" (docs/MOTION.md): on unless turned off in Account, for this phone only (like
// the memories setting), kept in the app's private files; nothing about it reaches the server. The system's "Remove
// animations" (reduced motion) keeps it from playing by itself too: the viewer asks that when a photo opens.
import { useSyncExternalStore } from "react";

const FILE = () => {
  const { File, Paths } = require("expo-file-system") as typeof import("expo-file-system");
  return new File(Paths.document, "motion-autoplay.json");
};

let on = true;
let read = false;
function load() {
  if (read) return;
  read = true;
  try { const f = FILE(); if (f.exists) on = JSON.parse(f.textSync()).on !== false; } catch { /* default: on */ }
}
const subs = new Set<() => void>();

export const motionAutoplay = () => { load(); return on; };
export const useMotionAutoplay = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, motionAutoplay);

export function setMotionAutoplay(v: boolean) {
  load();
  on = v;
  Promise.resolve().then(() => FILE().write(JSON.stringify({ on: v }))).catch(() => { /* stays for this run */ });
  subs.forEach((f) => f());
}

/** Whether a motion photo plays by itself when it opens: the setting, and not when the system asks for less motion. */
export function playsOnOpen(setting: boolean, reducedMotion: boolean): boolean {
  return setting && !reducedMotion;
}
