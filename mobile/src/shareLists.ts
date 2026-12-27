// Which shares the albums screen and Account › Sharing show where (docs/SHARING.md sections 3.3 and 18): invitations
// to albums and to someone's library on top, albums and libraries shared with this account among the albums, and the
// account's own partner share (its library) under Account › Sharing. Selections (links only) show nowhere here.
import type { Share } from "./shares";

const listed = (x: Share) => x.kind === "album" || x.kind === "partner";
/** Invitations waiting for this account: shared albums and shared libraries. */
export const invitationsOf = (list: Share[] | null | undefined): Share[] => (list ?? []).filter((x) => x.state === "invited" && listed(x));
/** Albums and libraries others share with this account, accepted. */
export const withMeOf = (list: Share[] | null | undefined): Share[] => (list ?? []).filter((x) => x.state === "joined" && listed(x));
/** The account's own partner share (one per account). */
export const ownPartnerShare = (list: Share[] | null | undefined): Share | undefined =>
  (list ?? []).find((x) => x.state === "owner" && x.kind === "partner");
