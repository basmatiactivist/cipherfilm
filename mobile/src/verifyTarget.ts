// Who Verify encryption (app/verify.tsx) opens for: handed over in memory, never in the route's address, so no key
// or e-mail ends up in the navigation state. Set by openVerify just before the screen opens, gone at every lock and
// sign-out (the screen itself is private, privateRoutes.ts, so a link to it while locked lands on the start instead).
import { router } from "expo-router";
import type { Person } from "./contacts";
import { onWipe } from "./session";

export interface VerifyTarget {
  person: Person;
  email: string;
  /** after the person was verified (a list to load again) */
  onVerified?: () => void;
}

let current: VerifyTarget | null = null;
onWipe(() => { current = null; });

export function openVerify(target: VerifyTarget) {
  current = target;
  router.push("/verify");
}

export const verifyTarget = (): VerifyTarget | null => current;
