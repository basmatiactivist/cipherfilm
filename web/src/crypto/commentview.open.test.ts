import { beforeAll, describe, expect, it } from "vitest";
import { b64, getSodium, type Sodium } from "./sodium";
import { signingKeys, type SigningKeys } from "./sign";
import { commentKey, encryptComment, signComment, wrapPrevCommentKey, type CommentPlace } from "./comment";
import { applyCommentsPage, emptyCommentState, inAlbumNow, openComments, type RawComment } from "./commentview";

// Which comments show as verified (both apps: web comments.ts, the phone's comments.ts): only those by people in the
// album now. A removed member who kept an older epoch's key could, with the server, add comments dated before they
// lost access.
let s: Sodium;
beforeAll(async () => { s = await getSodium(); });
const SHARE = "a".repeat(32);
const OWNER = "1".repeat(32), MEMBER = "2".repeat(32), GONE = "3".repeat(32), LEFT = "4".repeat(32);
const seq = (start: number, n: number) => Uint8Array.from({ length: n }, (_, i) => (start + 7 * i) & 0xff);

function comment(keys: SigningKeys, author: string, shareKey: Uint8Array, epoch: number, n: number, ts: number): RawComment {
  const id = n.toString(16).padStart(32, "0");
  const p: CommentPlace = { shareId: SHARE, epoch, itemId: null, commentId: id, authorId: author, ts };
  const ck = commentKey(s, shareKey, epoch);
  const ct = encryptComment(s, `hello ${n}`, ck, p);
  return { id, item_id: "", author_id: author, epoch, ts, ct: b64(s, ct), sig: b64(s, signComment(s, keys, p, ct)), created_at: ts };
}

describe("comments of people no longer in the album", () => {
  it("show as not verified, also under the older key they kept and with a time before they lost access", () => {
    const k1 = seq(1, 32), k2 = seq(2, 32);
    const owner = signingKeys(s, seq(10, 32)), member = signingKeys(s, seq(11, 32)), gone = signingKeys(s, seq(12, 32)), left = signingKeys(s, seq(13, 32));
    const keyOf: Record<string, Uint8Array> = { [OWNER]: owner.pk, [MEMBER]: member.pk, [GONE]: gone.pk, [LEFT]: left.pk };
    const rows = [
      comment(owner, OWNER, k1, 1, 1, 100),
      comment(member, MEMBER, k1, 1, 2, 101), // a member now, written under the older key: fine
      comment(gone, GONE, k1, 1, 3, 102), // removed at the new key: the server may have listed it only now
      comment(left, LEFT, k2, 2, 4, 103), // still in the signed roster, no longer listed (left; the new key still due)
      comment(member, MEMBER, k2, 2, 5, 104),
    ];
    const chain = { 1: b64(s, wrapPrevCommentKey(s, commentKey(s, k1, 1), commentKey(s, k2, 2), SHARE, 1)) };
    const st = applyCommentsPage(emptyCommentState(), { comments: rows, hearts: [], removed: [], chain, cursor: "1", more: false, reset: false });
    const current = inAlbumNow(OWNER, [{ userId: MEMBER, state: "joined" }, { userId: LEFT, state: "left" }]);
    const views = openComments(s, st, { shareId: SHARE, epoch: 2, shareKey: k2, authorKey: (u) => keyOf[u] ?? null, blocked: new Set(), current });
    expect(views.map((v) => [v.authorId, v.status, v.text])).toEqual([
      [OWNER, "ok", "hello 1"], [MEMBER, "ok", "hello 2"], [GONE, "unverified", null], [LEFT, "unverified", null], [MEMBER, "ok", "hello 5"],
    ]);
  });

  it("the owner is always in the album; invited and joined members are, left ones and strangers aren't", () => {
    const f = inAlbumNow(OWNER, [{ userId: MEMBER, state: "invited" }, { userId: LEFT, state: "left" }]);
    expect([OWNER, MEMBER, LEFT, GONE].map(f)).toEqual([true, true, false, false]);
  });
});
