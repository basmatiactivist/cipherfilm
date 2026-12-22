// The unlock as it is now, for work that waits (the network, files, rendering) and then encrypts or seals with the
// master key, or with an item key opened under it. A lock zeroes those keys in place (an unlock after it makes new
// ones), and whatever is sealed with a zeroed key anyone can open: such work takes the unlock when it starts and
// checks it right before each encryption, and before it keeps anything here after a request.
import { onWipe, session, type Me } from "./session";
import { t } from "./i18n";

let wipes = 0;
onWipe(() => { wipes++; });

type Key = Uint8Array | null | undefined;
const nonzero = (k: Key) => !!k && k.length > 0 && k.some((b) => b !== 0);

export interface Unlock {
  readonly me: Me;
  readonly masterKey: Uint8Array;
  /** Whether nothing was wiped since (a lock, a sign-out, another account), the master key is still the one in use,
   *  and the item keys given are live (not zeroed). */
  live(...itemKeys: Key[]): boolean;
  /** Throws unless live. */
  check(...itemKeys: Key[]): void;
}

export function currentUnlock(): Unlock {
  const { me, masterKey } = session();
  if (!me || !masterKey) throw new Error(t("Unlock your library first."));
  const at = wipes;
  const live = (...keys: Key[]) => {
    const now = session();
    return at === wipes && now.masterKey === masterKey && now.me?.user.id === me.user.id && keys.every(nonzero);
  };
  return { me, masterKey, live, check: (...keys) => { if (!live(...keys)) throw new Error(t("Unlock your library first.")); } };
}
