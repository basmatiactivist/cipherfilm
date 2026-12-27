// Verify encryption opened from Account › Sharing (a pinned person, docs/SHARING.md §2.6): their key as it stands now
// (from an album shared with them, or looked up), so a changed key shows as changed; the pinned key when neither is
// at hand. Loaded only when opened (screens.tsx).
import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { Loading } from "../loader";
import type { Identity, PublicKeys } from "../crypto/contacts";
import { checkIdentity, pinnedIdentity } from "../contacts";
import { sharesNow } from "../shares";
import { Dialog, VerifyDialog } from "./ui";

/** Their identity as checked now: an album's copy first, else a lookup by e-mail, else the pinned key. */
async function currentIdentity(userId: string, email: string): Promise<Identity | null> {
  for (const sh of sharesNow() ?? []) {
    if (sh.owner.userId === userId && sh.owner.id) return sh.owner.id;
    const m = sh.members.find((x) => x.userId === userId && x.id);
    if (m?.id) return m.id;
  }
  try {
    const k = await api<PublicKeys>("GET", `/api/users/lookup?email=${encodeURIComponent(email)}`);
    const c = await checkIdentity(k);
    if (c) return c.id;
  } catch { /* gone, or sharing off: the pinned key */ }
  return pinnedIdentity(userId);
}

export function ContactVerify(p: { userId: string; email: string; onClose: () => void }) {
  const [id, setId] = useState<Identity | null | undefined>(undefined);
  useEffect(() => { currentIdentity(p.userId, p.email).then(setId, () => setId(null)); }, [p.userId]);
  if (id === undefined) return <Dialog title="Verify encryption" icon="shield" class="verifydlg" onClose={p.onClose}><Loading inline label="Looking up their key…" /></Dialog>;
  return <VerifyDialog id={id} email={id?.email ?? p.email} onClose={p.onClose} />;
}
