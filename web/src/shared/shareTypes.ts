// What the server lists for sharing (GET /api/shares, docs/SHARING.md section 6.2), as both apps read it (web/src/shares,
// web/src/share/linkowner.ts, mobile/src/shares.ts: @shared/shareTypes). Nothing here is trusted as it comes: the
// roster signature, the owner's pinned key and the share key's seal are checked before any of it is shown.
import type { PublicKeys } from "../crypto/contacts";
import type { ShareKind } from "../crypto/share";

export interface RawMember extends PublicKeys { state: "invited" | "joined"; role: "view" | "add" }
export interface RawLink { id: string; expires_at: number; has_password: boolean; created_at: number; last_used_at: number; opens: number; wrong_recent: number; owner_copy: string }
export interface RawShare {
  id: string; kind: ShareKind; owner: PublicKeys; state: "owner" | "invited" | "joined"; role: "view" | "add"; can_add: boolean; frozen?: boolean;
  epoch: number; next_epoch: number | null; needs_rotation?: boolean; seq: number; rev: number; name_enc: string; key: string;
  roster: string; roster_sig: string; members: RawMember[]; links?: RawLink[]; item_count: number; created_at: number;
}
