// For tests only: a server for the sharing endpoints, held in memory, for several accounts at once (as() switches the
// signed-in one). It stores what the apps send and hands it out as server/shares.go does; the checks that matter here
// are the client's, so it checks little itself (a test also plays a server that lies).
import { b64, unb64, type Sodium } from "../crypto/sodium";
import { kemKeyPair } from "../crypto/sealed";
import { identityPayload, possessionMac, sign, signingKeys, SIGN_LABEL } from "../crypto/sign";
import { verifyComment } from "../crypto/comment";
import { decodeRoster } from "../crypto/share";
import type { PublicKeys } from "../crypto/contacts";
import { accountMe } from "../test-account";
import { mem, type Me } from "../state";
import { forgetShares } from "../shares";
import { forgetComments } from "../comments";
import { forgetStanding } from "./safety";
import { forgetContacts } from "../contacts";
import { forgetSigning } from "../sigkey";

export interface Account { id: string; email: string; master: Uint8Array; me: Me; pub: PublicKeys }
interface Member { state: "invited" | "joined"; grant: string; role: "view" | "add" }
interface Row { id: string; kind: string; size: number; segment_count: number; has_thumb: boolean; has_preview: boolean; created_at: number; added_by: string; added_at: number; key_wrap: string; meta_enc: string; orig: boolean }
export interface FakeShare {
  id: string; kind: "album" | "selection"; owner: string; epoch: number; next_epoch: number | null; needs_rotation: boolean; rotation?: string; seq: number; frozen: boolean;
  name_enc: string; owner_wrap: string; roster: string; roster_sig: string; members: Map<string, Member>; rows: Map<string, Row>; staged: Map<string, string>;
  /** comments and hearts (docs/SHARING.md section 18), each with its change number; removed ones as tombstones */
  comments?: Map<string, { id: string; item_id: string; author_id: string; epoch: number; ts: number; ct: string; sig: string; created_at: number; rev: number }>;
  hearts?: Map<string, { item_id: string; user_id: string; at: number; rev: number }>;
  tombs?: { key: string; rev: number }[];
  crev?: number;
  /** epoch -> that epoch's comment key under the next one's (rotate/commit prev_wrap) */
  chain?: Map<number, string>;
}

export const hexId = (n: number) => n.toString(16).padStart(32, "0");

export function makeAccount(s: Sodium, n: number, email: string, seed = n): Account {
  const master = new Uint8Array(32).fill(seed);
  const id = hexId(n);
  const a = accountMe(s, master, { id, email, role: "user" }, seed);
  const kem = kemKeyPair(s, master).pk;
  const keys = signingKeys(s, master);
  const sig = sign(s, keys, SIGN_LABEL.identity, identityPayload(id, email, keys.pk, a.publicKey, kem));
  const pub: PublicKeys = { user_id: id, email, sig_pubkey: b64(s, keys.pk), identity_sig: b64(s, sig), pubkey: a.pubkey, kem_pubkey: b64(s, kem) };
  const me = { user: a.user, wrapped_privkey: a.wrapped_privkey, pubkey: a.pubkey, kem_pubkey: pub.kem_pubkey, sig_pubkey: pub.sig_pubkey, identity_sig: pub.identity_sig, sharing: true, session_id: "s" + n } as unknown as Me;
  return { id, email, master, me, pub };
}

const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export class FakeServer {
  accounts = new Map<string, Account>();
  /** what the server hands out as each account's keys (a test swaps one to play a server that lies) */
  published = new Map<string, PublicKeys>();
  shares = new Map<string, FakeShare>();
  blobs = new Map<string, { data_enc: string; version: number }>();
  /** every request, for the tests to look at */
  log: { method: string; path: string; body: any }[] = [];
  /** every write of a shared copy of metadata */
  metaPuts: { share: string; item: string; orig?: number }[] = [];
  current: Account | null = null;
  /** open possession challenges, per account */
  challenges = new Map<string, Uint8Array>();
  /** called at the first PUT of a rotation's items (a test adds a photo meanwhile) */
  onRotateItems: (() => void) | null = null;
  /** called at the commit of a rotation, before it is checked (a test starts another device's rotation meanwhile) */
  onRotateCommit: (() => void) | null = null;
  /** answers the next PUT of items with 409 epoch_changed (another device made a new key just then) */
  refuseNextAdd = false;
  /** a server that lies about a new key: never sets needs_rotation (the owner's device must decide on its own) */
  quiet = false;
  /** who blocked whom (GET /api/me/sharing) */
  blocks = new Map<string, Set<string>>();
  /** the server's clock for comments, unix seconds */
  clock = () => Math.floor(Date.now() / 1000);
  /** members a lying server leaves out of the owner's list while they stay in the share (and keep fetching) */
  hidden = new Set<string>();
  constructor(private s: Sodium) {}

  add(a: Account) { this.accounts.set(a.id, a); this.published.set(a.id, a.pub); return a; }

  /** Signs in as the account: everything of the one before leaves memory, as at a sign-out (the device copies stay). */
  as(a: Account) {
    forgetShares(); forgetComments(); forgetStanding(); forgetContacts(); forgetSigning();
    this.current = a;
    mem.masterKey = a.master;
    mem.me = { ...a.me };
  }

  rawShare(sh: FakeShare, viewer: string) {
    const own = sh.owner === viewer;
    const m = sh.members.get(viewer);
    return {
      id: sh.id, kind: sh.kind, owner: this.published.get(sh.owner), state: own ? "owner" : m!.state, role: own ? "add" : m!.role,
      can_add: !sh.frozen && (own || (m!.state === "joined" && m!.role === "add")), frozen: sh.frozen, epoch: sh.epoch, next_epoch: sh.next_epoch,
      seq: sh.seq, rev: 1, name_enc: sh.name_enc, key: own ? sh.owner_wrap : m!.grant, roster: sh.roster, roster_sig: sh.roster_sig,
      members: [...sh.members].filter(([uid]) => !(own && this.hidden.has(uid))).map(([uid, x]) => ({ ...this.published.get(uid)!, state: x.state, role: x.role })),
      item_count: sh.rows.size, created_at: 1, ...(own ? { needs_rotation: sh.needs_rotation, links: [] } : {}),
    };
  }

  private rolesFrom(sh: FakeShare, roster: string) {
    const r = decodeRoster(unb64(this.s, roster));
    for (const m of r.members) { const x = sh.members.get(m.userId); if (x) x.role = m.role === 2 ? "add" : "view"; }
    sh.seq = r.seq;
  }

  handle(method: string, path: string, body: any): Response {
    const me = this.current!.id;
    this.log.push({ method, path, body });
    const url = new URL(path, "http://x");
    const p = url.pathname;
    let m: RegExpMatchArray | null;
    if (p === "/api/me/blobs/contacts") {
      const b = this.blobs.get(me);
      if (method === "GET") return b ? json(200, b) : json(404, { error: "none" });
      if ((b?.version ?? 0) !== body.version) return json(409, { error: "changed" });
      const next = { data_enc: body.data_enc, version: (b?.version ?? 0) + 1 };
      this.blobs.set(me, next);
      return json(200, { version: next.version });
    }
    if (p === "/api/me/sig-pubkey/challenge" && method === "POST") {
      // as the server: a secret sealed to the account's X25519 key (what it reports as pubkey)
      const secret = this.s.randombytes_buf(32);
      this.challenges.set(me, secret);
      return json(200, { challenge: b64(this.s, this.s.crypto_box_seal(secret, unb64(this.s, this.published.get(me)!.pubkey))) });
    }
    if (p === "/api/me/sig-pubkey" && method === "PUT") {
      const cur = this.published.get(me)!;
      if (!cur.sig_pubkey) {
        const secret = this.challenges.get(me);
        this.challenges.delete(me);
        if (!secret || !body.possession || !this.s.memcmp(unb64(this.s, body.possession), possessionMac(this.s, secret, me, unb64(this.s, body.sig_pubkey)))) return json(403, { error: "x", code: "possession" });
      }
      if (cur.sig_pubkey && cur.sig_pubkey !== body.sig_pubkey && !body.current_auth) return json(409, { error: "x", code: "sig_key_set" });
      this.published.set(me, { ...cur, sig_pubkey: body.sig_pubkey, identity_sig: body.identity_sig });
      return json(204);
    }
    if (p === "/api/me/sharing" && method === "GET") {
      return json(200, { rules_ok: true, blocked: [...(this.blocks.get(me) ?? [])].map((id) => ({ user_id: id, email: this.accounts.get(id)!.email, at: 1 })) });
    }
    if (p === "/api/users/lookup") {
      const email = url.searchParams.get("email");
      const a = [...this.accounts.values()].find((x) => x.email === email);
      return a ? json(200, this.published.get(a.id)) : json(404, { error: "no such account" });
    }
    if (p === "/api/shares" && method === "GET") {
      return json(200, { shares: [...this.shares.values()].filter((x) => x.owner === me || x.members.has(me)).map((x) => this.rawShare(x, me)) });
    }
    if (p === "/api/shares" && method === "POST") {
      this.shares.set(body.id, { id: body.id, kind: body.kind, owner: me, epoch: 1, next_epoch: null, needs_rotation: false, seq: 1, frozen: false, name_enc: body.name_enc, owner_wrap: body.owner_wrap, roster: body.roster, roster_sig: body.roster_sig, members: new Map(), rows: new Map(), staged: new Map() });
      return json(201, {});
    }
    if (!(m = p.match(/^\/api\/shares\/([0-9a-f]{32})(\/.*)?$/))) return json(404, { error: "not found" });
    const sh = this.shares.get(m[1]);
    if (!sh) return json(404, { error: "no share" });
    const rest = m[2] ?? "";
    const owner = sh.owner === me;
    if (rest === "" && method === "PATCH") {
      if (body.name_enc) sh.name_enc = body.name_enc;
      sh.roster = body.roster; sh.roster_sig = body.roster_sig; this.rolesFrom(sh, body.roster);
      return json(204);
    }
    if (rest === "" && method === "DELETE") { this.shares.delete(sh.id); return json(204); }
    if (rest === "/members" && method === "POST") {
      if (sh.needs_rotation) return json(409, { error: "x", code: "needs_rotation" });
      sh.members.set(body.user_id, { state: "invited", grant: body.grant, role: "view" });
      sh.roster = body.roster; sh.roster_sig = body.roster_sig; this.rolesFrom(sh, body.roster);
      return json(204);
    }
    if (rest === "/accept") { sh.members.get(me)!.state = "joined"; return json(204); }
    if ((m = rest.match(/^\/members\/([0-9a-f]{32})$/)) && method === "DELETE") {
      sh.members.delete(m[1]);
      for (const [id, r] of sh.rows) if (r.added_by === m[1]) sh.rows.delete(id);
      if (!this.quiet) sh.needs_rotation = true;
      if (owner && body) { sh.roster = body.roster; sh.roster_sig = body.roster_sig; sh.seq = decodeRoster(unb64(this.s, body.roster)).seq; }
      return json(204);
    }
    if (rest === "/items" && method === "GET") return json(200, { items: [...sh.rows.values()] });
    if (rest === "/items" && method === "PUT") {
      if (body.epoch !== sh.epoch || this.refuseNextAdd) { this.refuseNextAdd = false; return json(409, { error: "x", code: "epoch_changed" }); }
      if (sh.needs_rotation) return json(409, { error: "x", code: "needs_rotation" });
      const mm = sh.members.get(me);
      if (!owner && !(mm?.state === "joined" && mm.role === "add")) return json(403, { error: "x", code: "view_only" });
      for (const it of body.items) sh.rows.set(it.id, { id: it.id, kind: "image", size: 1000, segment_count: 1, has_thumb: true, has_preview: true, created_at: 1, added_by: me, added_at: 2, key_wrap: it.key_wrap, meta_enc: it.meta_enc, orig: !!it.orig });
      return json(204);
    }
    if ((m = rest.match(/^\/items\/([0-9a-f]{32})\/meta$/)) && method === "PUT") { const r = sh.rows.get(m[1])!; r.meta_enc = body.meta_enc; if (body.orig === 0) r.orig = false; this.metaPuts.push({ share: sh.id, item: m[1], orig: body.orig }); return json(204); }
    if ((m = rest.match(/^\/items\/([0-9a-f]{32})$/)) && method === "DELETE") { sh.rows.delete(m[1]); return json(204); }
    if (rest.startsWith("/comments") || rest.endsWith("/heart")) return this.comments(sh, me, method, rest, url, body);
    if (rest === "/rotate" && method === "POST") { this.startRotation(sh, body.epoch); return json(200, { ok: true, rotation: sh.rotation }); }
    if (rest === "/rotate/items" && method === "GET") return json(200, { items: [...sh.rows.values()].map((r) => ({ id: r.id, key_wrap: r.key_wrap })), next: "" });
    if (rest === "/rotate/items") {
      if (this.onRotateItems) { const f = this.onRotateItems; this.onRotateItems = null; f(); }
      if (body.rotation !== sh.rotation) return json(409, { error: "x", code: "rotation_replaced" });
      for (const it of body.items) sh.staged.set(it.id, it.key_wrap);
      return json(204);
    }
    if (rest === "/rotate/commit") {
      if (this.onRotateCommit) { const f = this.onRotateCommit; this.onRotateCommit = null; f(); }
      if (body.rotation !== sh.rotation) return json(409, { error: "x", code: "rotation_replaced" });
      const missing = [...sh.rows.keys()].filter((id) => !sh.staged.has(id));
      if (missing.length) return json(409, { error: "x", code: "missing", missing });
      sh.epoch = body.epoch; sh.next_epoch = null; sh.rotation = undefined; sh.needs_rotation = false;
      for (const [id, w] of sh.staged) { const r = sh.rows.get(id); if (r) r.key_wrap = w; }
      sh.name_enc = body.name_enc; sh.owner_wrap = body.owner_wrap;
      for (const [uid, g] of Object.entries(body.grants as Record<string, string>)) sh.members.get(uid)!.grant = g;
      sh.roster = body.roster; sh.roster_sig = body.roster_sig; this.rolesFrom(sh, body.roster);
      if (body.prev_wrap) (sh.chain ??= new Map()).set(body.epoch - 1, body.prev_wrap);
      return json(204);
    }
    return json(404, { error: "not handled: " + method + " " + p });
  }

  /** The comment and heart routes, checking what server/comments.go checks that matters here: the caller is the owner
   *  or joined, the epoch, the author's signature over the place, the comment's delete rights. */
  private comments(sh: FakeShare, me: string, method: string, rest: string, url: URL, body: any): Response {
    const owner = sh.owner === me;
    if (!owner && sh.members.get(me)?.state !== "joined") return json(404, { error: "not found" });
    const cs = (sh.comments ??= new Map()), hs = (sh.hearts ??= new Map()), tombs = (sh.tombs ??= []);
    const bump = () => (sh.crev = (sh.crev ?? 0) + 1);
    let m: RegExpMatchArray | null;
    if (rest === "/comments" && method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0");
      if (!Number.isInteger(since) || since > (sh.crev ?? 0)) return json(200, { comments: [], hearts: [], removed: [], chain: {}, cursor: "", more: false, reset: true });
      const blocked = this.blocks.get(me) ?? new Set();
      return json(200, {
        comments: [...cs.values()].filter((c) => c.rev > since && !blocked.has(c.author_id)).map(({ rev: _r, ...c }) => c),
        hearts: [...hs.values()].filter((h) => h.rev > since && !blocked.has(h.user_id)).map(({ rev: _r, ...h }) => h),
        removed: tombs.filter((t) => t.rev > since).map((t) => t.key),
        chain: Object.fromEntries(sh.chain ?? []), cursor: String(sh.crev ?? 0), more: false, reset: false,
      });
    }
    if (rest === "/comments" && method === "POST") {
      if (body.epoch !== sh.epoch || this.refuseNextAdd) { this.refuseNextAdd = false; return json(409, { error: "x", code: "epoch_changed", epoch: sh.epoch }); }
      if (sh.needs_rotation) return json(409, { error: "x", code: "needs_rotation" });
      if (body.item_id && !sh.rows.has(body.item_id)) return json(404, { error: "not found" });
      if (cs.has(body.id)) return json(409, { error: "x", code: "exists" });
      const place = { shareId: sh.id, epoch: body.epoch, itemId: body.item_id || null, commentId: body.id, authorId: me, ts: body.ts };
      if (!verifyComment(this.s, unb64(this.s, this.published.get(me)!.sig_pubkey), place, unb64(this.s, body.ct), unb64(this.s, body.sig))) return json(400, { error: "x", code: "signature" });
      const created_at = this.clock();
      cs.set(body.id, { id: body.id, item_id: body.item_id ?? "", author_id: me, epoch: body.epoch, ts: body.ts, ct: body.ct, sig: body.sig, created_at, rev: bump() });
      return json(201, { ok: true, created_at });
    }
    if ((m = rest.match(/^\/comments\/([0-9a-f]{32})$/)) && method === "DELETE") {
      const c = cs.get(m[1]);
      if (!c || (c.author_id !== me && !owner)) return json(404, { error: "not found" });
      cs.delete(c.id); tombs.push({ key: "c:" + c.id, rev: bump() });
      return json(200, { ok: true });
    }
    if ((m = rest.match(/^\/items\/([0-9a-f]{32})\/heart$/))) {
      const key = `${m[1]}:${me}`;
      if (method === "PUT") { if (!sh.rows.has(m[1])) return json(404, { error: "not found" }); if (!hs.has(key)) hs.set(key, { item_id: m[1], user_id: me, at: this.clock(), rev: bump() }); }
      else if (hs.delete(key)) tombs.push({ key: "h:" + key, rev: bump() });
      return json(200, { ok: true });
    }
    return json(404, { error: "not handled" });
  }

  /** POST …/rotate: a new rotation id, what was staged before goes (as another of the owner's devices starting does). */
  startRotation(sh: FakeShare, epoch: number) {
    sh.next_epoch = epoch; sh.staged = new Map();
    sh.rotation = Array.from(this.s.randombytes_buf(16), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  install(vi: { stubGlobal: (k: string, v: unknown) => void }) {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k), key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; },
      clear: () => store.clear(),
    });
    vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => this.handle(init.method ?? "GET", path, init.body ? JSON.parse(init.body as string) : undefined));
    return store;
  }
}
