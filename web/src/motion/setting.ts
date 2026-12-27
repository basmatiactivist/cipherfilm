// "Play motion photos once when they open" (docs/MOTION.md): on unless turned off, for this browser only (like the
// memories setting); nothing about it reaches the server. Kept apart so the share-link page can use it alone.
import { useEffect, useState } from "preact/hooks";

const KEY = "cf-motion-autoplay-off";
const subs = new Set<() => void>();
export function motionAutoplay(): boolean {
  try { return localStorage.getItem(KEY) !== "1"; } catch { return true; }
}
export function setMotionAutoplay(on: boolean) {
  try { if (on) localStorage.removeItem(KEY); else localStorage.setItem(KEY, "1"); } catch { /* storage off: stays on */ }
  subs.forEach((f) => f());
}
export function useMotionAutoplay(): boolean {
  const [on, setOn] = useState(motionAutoplay);
  useEffect(() => {
    const f = () => setOn(motionAutoplay());
    subs.add(f);
    window.addEventListener("storage", f);
    return () => { subs.delete(f); window.removeEventListener("storage", f); };
  }, []);
  return on;
}
/** The device asks for less motion: nothing plays by itself. */
export const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

