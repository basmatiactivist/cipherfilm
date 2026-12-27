// Who Verify encryption (app/verify.tsx) opens for: handed over in memory, never in the route's address, so no key
// or e-mail ends up in the navigation state. Set by openVerify just before the screen opens.
import { router } from "expo-router";
import type { Person } from "./contacts";

export interface VerifyTarget {
  person: Person;
  email: string;
  /** after the person was verified (a list to load again) */
  onVerified?: () => void;
}

let current: VerifyTarget | null = null;

export function openVerify(target: VerifyTarget) {
  current = target;
  router.push("/verify");
}

export const verifyTarget = (): VerifyTarget | null => current;
