// Shake to lock and close: two strong jolts lock the library (the key leaves memory, decrypted images and shared
// copies are wiped) and close the app, out of the recent apps too, like some banking apps do in case the phone is
// grabbed. On by default; Account turns it off. The setting is this phone's, kept in the app's private files.
import { signal } from "./emitter";
import { File, Paths } from "expo-file-system";
import N from "../modules/cf-native/src/CfNativeModule";
import { lock, onSignOut, session } from "./session";
import { clearImages } from "./library";
import { clearOutbox } from "./outbox";

const FILE = () => new File(Paths.document, "shake.json");

const on = signal(true);
try { const f = FILE(); if (f.exists) on.set(JSON.parse(f.textSync()).on !== false); } catch { /* default */ }

export const useShake = on.use;

export function setShake(v: boolean) {
  on.set(v);
  FILE().write(JSON.stringify({ on: v })).catch(() => { /* stays for this run */ });
  N.shakeWatch(v);
}

/** Starts listening (only while the app is on screen, see Shake.kt). */
export function startShake() {
  N.shakeWatch(on.get());
  N.addListener("onShake", () => {
    if (!on.get()) return;
    const p = session().phase;
    if (p !== "unlocked" && p !== "locked") return;
    clearImages();
    clearOutbox(true);
    lock(true); // the unlock screen then waits for a tap: the phone may be in someone else's hand
    N.haptic();
    N.closeApp();
  });
}

// sign-out: back to the default
onSignOut(() => { try { const f = FILE(); if (f.exists) f.delete(); } catch { /* gone */ } on.set(true); });
