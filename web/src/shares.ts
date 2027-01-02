// Shared albums on the web (docs/SHARING.md §3, §7.2): the list of shares this account owns or is invited to or a
// member of (GET /api/shares), each checked as §2.7 says before anything of it is shown, the photos of each (a
// ListSync per share, kept current with ?since, whole again at a new epoch), and what the owner and the members do:
// invite, accept, decline, leave, remove, change a role, rename, stop sharing, add and take out photos, and the new
// epoch (key rotation) after someone lost access. Shared by the album screens (share/ui.tsx), the library and the link
// management of WP5 (the roster helpers at the end).
//
// Everything here holds keys (each share's K_S, the photos' keys): it goes at every lock and sign-out (forgetShares).
// What this browser keeps over locks: the highest roster seq it saw per share (ids and numbers only, under a name from
// the account's own fingerprint), so a server can't roll a roster back on it; deleted at sign-out (forgetShareDevice).
//
// The code lives in shares/: store.ts (the list, the keys, the seqs, lock and sign-out), open.ts (the §2.7 checks),
// photos.ts, members.ts (the roster, the owner, the members), rotate.ts (a new epoch), add.ts (adding photos) and
// upkeep.ts (the shared copies of the metadata). Import from here.
export { forgetShareDevice, forgetShares, loadShares, markKeyDue, type Member, type MemberStatus, noteSeq, onShares, type RawLink, type RawMember, type RawShare, rosterSeqsNoted, seenSeq, seqAbove, type Share, shareById, ShareError, shareKeyOf, sharesNow } from "./shares/store";
export { ChangedKey, mayAdd, openShare } from "./shares/open";
export { loadShareItems, shareItemsNow } from "./shares/photos";
export { accept, createShare, invite, leave, newShareId, nextRoster, removeMember, renameShare, setRole, shareBatches, signedRoster, stopSharing } from "./shares/members";
export { rotate, type Rotated, rotateShareById, runRotations } from "./shares/rotate";
export { type AddPlan, addPlanned, KeyRenewing, placesDefault, planAdd, rememberPlaces, removeFromShare } from "./shares/add";
export { addable, albumPhotos, keepPicked } from "./shares/offer";
export { missingFromShare, updateSharedCopies, upkeep, withoutLocked } from "./shares/upkeep";
