// For tests only: a stand-in for the server's share and link routes (server/shares.go, server/links.go), enough to run
// the owner's side (linkowner.ts, shares.ts's rotation) and the link page (linkclient.ts) against each other with real crypto. It
// keeps what the real server keeps (SHA-256 of lookup and access, the wrapped keys, the roster) and checks rosters as
// it does: seq above the stored one, the owner's signature, the links listed exactly.
import { b64, unb64, type Sodium } from "../crypto/sodium";
import { decodeRoster, hash32 } from "../crypto/share";
import { kemPossessionMac, possessionMac, SIGN_LABEL, verify } from "../crypto/sign";
import { Sha256 } from "../crypto/sha256";

const sha256Hex = (b: Uint8Array): string => new Sha256().update(b).hex();

interface Row { key_wrap: string; next_wrap?: string; meta_enc: string; orig: number; added_at: number }
interface Link { id: string; lookup: string; access: string; kdf: unknown; wrapped_key: string; owner_copy: string; expires_at: number; created_at: number; opens: number; wrong: number }
interface Share {
  id: string; kind: "album" | "selection"; owner: string; epoch: number; next_epoch: number | null; needs_rotation: boolean; rotation?: string; seq: number;
  name_enc: string; owner_wrap: string; roster: string; roster_sig: string; rows: Map<string, Row>; links: Map<string, Link>;
  members: Map<string, { state: "invited" | "joined"; grant: string; role: "view" | "add" }>; created_at: number;
}
export interface User { id: string; email: string; sig_pubkey: string; identity_sig: string; pubkey: string; kem_pubkey: string }
export interface Blobs { kind: "image" | "video" | "other"; size: number; segment_count: number; thumb?: Uint8Array; preview?: Uint8Array; segments: Uint8Array[]; trashed?: boolean }

const ok = (body: unknown, status = 200) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const err = (status: number, error: string, extra: Record<string, unknown> = {}) => ok({ error, ...extra }, status);

export class TestServer {
  users = new Map<string, User>();
  shares = new Map<string, Share>();
  blobs = new Map<string, Blobs>();
  sessions = new Map<string, { link: string; share: string }>();
  calls: { method: string; path: string; init: RequestInit }[] = [];
  /** the signed-in account (session routes) */
  me = "";
  now = Math.floor(Date.now() / 1000);
  /** link answers to make go wrong */
  fail: Partial<Record<"open" | "items", number>> = {};
  /** a server that lies about a new key: never sets needs_rotation (the owner's device must decide on its own) */
  quiet = false;
  /** links a lying server leaves out of the owner's list (and out of what it checks) while it keeps serving them */
  hidden = new Set<string>();
  private tokens = 0;
  private contacts: { data_enc: string; version: number } | null = null;

  /** the open possession challenge (one session) */
  challenge: Uint8Array | null = null;
  kemSecret: Uint8Array | null = null;
  constructor(private s: Sodium) {}

  addUser(u: User) { this.users.set(u.id, u); }

  fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input), "https://photos.example.test");
    const method = (init.method ?? "GET").toUpperCase();
    this.calls.push({ method, path: url.pathname + url.search, init });
    const body = typeof init.body === "string" && init.body ? JSON.parse(init.body) : undefined;
    const p = url.pathname.split("/").filter(Boolean); // ["api", ...]
    if (p[1] === "link") return this.link(method, p.slice(2), url, body, init);
    return this.session(method, p.slice(1), url, body);
  };

  private session(method: string, p: string[], url: URL, body: any): Response {
    const u = this.users.get(this.me)!;
    if (method === "POST" && p.join("/") === "me/kem-pubkey/challenge") {
      this.kemSecret = this.s.randombytes_buf(32);
      return ok({ challenge: b64(this.s, this.s.crypto_box_seal(this.kemSecret, unb64(this.s, u.pubkey))) });
    }
    if (method === "PUT" && p.join("/") === "me/kem-pubkey") {
      const c = this.kemSecret;
      this.kemSecret = null;
      if (body.kem_pubkey !== u.kem_pubkey && (!c || !body.possession || !this.s.memcmp(unb64(this.s, body.possession), kemPossessionMac(this.s, c, u.id, unb64(this.s, body.kem_pubkey))))) {
        return err(403, "possession", { code: "possession" });
      }
      u.kem_pubkey = body.kem_pubkey;
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && p.join("/") === "me/sig-pubkey/challenge") {
      this.challenge = this.s.randombytes_buf(32);
      return ok({ challenge: b64(this.s, this.s.crypto_box_seal(this.challenge, unb64(this.s, u.pubkey))) });
    }
    if (method === "PUT" && p.join("/") === "me/sig-pubkey") {
      if (u.sig_pubkey && u.sig_pubkey !== body.sig_pubkey) return err(409, "a different sharing key is set", { code: "sig_key_set" });
      if (!u.sig_pubkey) {
        const c = this.challenge;
        this.challenge = null;
        if (!c || !body.possession || !this.s.memcmp(unb64(this.s, body.possession), possessionMac(this.s, c, u.id, unb64(this.s, body.sig_pubkey)))) return err(403, "possession", { code: "possession" });
      }
      u.sig_pubkey = body.sig_pubkey; u.identity_sig = body.identity_sig;
      return new Response(null, { status: 204 });
    }
    // the account's pinned contacts (contacts.ts): kept as sent
    if (p.join("/") === "me/blobs/contacts") {
      if (method === "GET") return this.contacts ? ok(this.contacts) : err(404, "none");
      if ((this.contacts?.version ?? 0) !== body.version) return err(409, "changed");
      this.contacts = { data_enc: body.data_enc, version: (this.contacts?.version ?? 0) + 1 };
      return ok({ version: this.contacts.version });
    }
    if (p[0] !== "shares") return err(404, "not found");
    if (p.length === 1 && method === "GET") return ok({ shares: [...this.shares.values()].filter((x) => x.owner === this.me || x.members.has(this.me)).map((x) => this.out(x)) });
    if (p.length === 1 && method === "POST") {
      if (this.shares.has(body.id)) return err(409, "already shared");
      const sh: Share = {
        id: body.id, kind: body.kind, owner: this.me, epoch: 1, next_epoch: null, needs_rotation: false, seq: 0, name_enc: body.name_enc, owner_wrap: body.owner_wrap,
        roster: "", roster_sig: "", rows: new Map(), links: new Map(), members: new Map(), created_at: this.now,
      };
      const bad = this.roster(sh, body, [], 1, body.name_enc);
      if (bad) return bad;
      this.shares.set(sh.id, sh);
      return ok({ ok: true }, 201);
    }
    const sh = this.shares.get(p[1]);
    if (!sh || (sh.owner !== this.me && !sh.members.has(this.me))) return err(404, "not found");
    const rest = p.slice(2).join("/");
    if (rest === "" && method === "DELETE") { this.shares.delete(sh.id); this.dropSessions(sh.id); return ok({ ok: true }); }
    if (rest === "items" && method === "PUT") {
      if (body.epoch !== sh.epoch) return err(409, "the album's key changed", { code: "epoch_changed" });
      if (sh.needs_rotation) return err(409, "the album's key is being renewed", { code: "needs_rotation" });
      for (const it of body.items) {
        if (!this.blobs.has(it.id)) return err(404, "not found");
        sh.rows.set(it.id, { key_wrap: it.key_wrap, meta_enc: it.meta_enc, orig: it.orig, added_at: this.now });
      }
      return ok({ ok: true });
    }
    if (rest === "items" && method === "GET") {
      const items = [...sh.rows].filter(([id]) => !this.blobs.get(id)?.trashed).map(([id, r]) => ({ id, ...this.fileInfo(id), key_wrap: r.key_wrap, meta_enc: r.meta_enc, orig: !!r.orig, added_at: r.added_at }));
      return ok({ items, removed: [], next: "", cursor: "c", reset: false });
    }
    if (rest === "links" && method === "POST") {
      if (sh.owner !== this.me) return err(404, "not found");
      if (sh.needs_rotation) return err(409, "make the new key first", { code: "needs_rotation" });
      const links = this.listed(sh).map((l) => ({ id: l.id, wrapped: l.wrapped_key, expires: l.expires_at, pw: !!l.kdf }));
      links.push({ id: body.id, wrapped: body.wrapped_key, expires: body.expires_at, pw: !!body.kdf });
      const bad = this.roster(sh, body, links, sh.epoch, sh.name_enc);
      if (bad) return bad;
      sh.links.set(body.id, { id: body.id, lookup: sha256Hex(unb64(this.s, body.lookup)), access: sha256Hex(unb64(this.s, body.access)), kdf: body.kdf, wrapped_key: body.wrapped_key,
        owner_copy: body.owner_copy, expires_at: body.expires_at, created_at: this.now, opens: 0, wrong: 0 });
      return ok({ ok: true }, 201);
    }
    if (p[2] === "links" && p[3] && method === "DELETE") {
      if (sh.owner !== this.me || !sh.links.has(p[3]) || this.hidden.has(p[3])) return err(404, "not found");
      const after = this.listed(sh).filter((l) => l.id !== p[3]);
      if (sh.kind === "selection" && after.length === 0) { this.shares.delete(sh.id); this.dropSessions(sh.id); return ok({ ok: true }); }
      const bad = this.roster(sh, body, after.map((l) => ({ id: l.id, wrapped: l.wrapped_key, expires: l.expires_at, pw: !!l.kdf })), sh.epoch, sh.name_enc);
      if (bad) return bad;
      sh.links.delete(p[3]);
      for (const [t, x] of this.sessions) if (x.link === p[3]) this.sessions.delete(t);
      if (sh.kind === "album" && !this.quiet) sh.needs_rotation = true;
      return ok({ ok: true });
    }
    if (rest === "rotate" && method === "POST") {
      if (body.epoch !== sh.epoch + 1) return err(409, "the epoch must be the next one", { code: "epoch_changed" });
      for (const r of sh.rows.values()) r.next_wrap = undefined;
      sh.next_epoch = body.epoch;
      sh.rotation = Array.from(this.s.randombytes_buf(16), (b) => b.toString(16).padStart(2, "0")).join("");
      return ok({ ok: true, rotation: sh.rotation });
    }
    if (rest === "rotate/items" && method === "GET") {
      // the owner's rotation list: every row with its wrap, the photos in the trash too
      if (sh.owner !== this.me) return err(404, "not found");
      return ok({ items: [...sh.rows].sort(([a], [b]) => (a < b ? -1 : 1)).map(([id, r]) => ({ id, key_wrap: r.key_wrap })), next: "" });
    }
    if (rest === "rotate/items" && method === "PUT") {
      if (sh.next_epoch !== body.epoch) return err(409, "no such new epoch", { code: "epoch_changed" });
      if (sh.rotation !== body.rotation) return err(409, "another device started the album's new key", { code: "rotation_replaced" });
      for (const it of body.items) { const r = sh.rows.get(it.id); if (r) r.next_wrap = it.key_wrap; }
      return ok({ updated: body.items.length });
    }
    if (rest === "rotate/commit" && method === "POST") {
      if (sh.next_epoch !== body.epoch) return err(409, "no such new epoch", { code: "epoch_changed" });
      if (sh.rotation !== body.rotation) return err(409, "another device started the album's new key", { code: "rotation_replaced" });
      const missing = [...sh.rows].filter(([, r]) => !r.next_wrap).map(([id]) => id);
      if (missing.length) return err(409, "some photos have no new key yet", { code: "missing", missing });
      if (Object.keys(body.grants).sort().join() !== [...sh.members.keys()].sort().join() || Object.keys(body.links).sort().join() !== this.listed(sh).map((l) => l.id).sort().join()) {
        return err(409, "the members or links changed meanwhile", { code: "members_changed" });
      }
      const links = this.listed(sh).map((l) => ({ id: l.id, wrapped: body.links[l.id], expires: l.expires_at, pw: !!l.kdf }));
      const bad = this.roster(sh, body, links, body.epoch, body.name_enc);
      if (bad) return bad;
      for (const r of sh.rows.values()) { r.key_wrap = r.next_wrap!; r.next_wrap = undefined; }
      for (const [uid, g] of Object.entries(body.grants)) sh.members.get(uid)!.grant = g as string;
      for (const [lid, k] of Object.entries(body.links)) sh.links.get(lid)!.wrapped_key = k as string;
      Object.assign(sh, { epoch: body.epoch, next_epoch: null, rotation: undefined, needs_rotation: false, name_enc: body.name_enc, owner_wrap: body.owner_wrap });
      return ok({ ok: true, epoch: body.epoch });
    }
    return err(404, "not found");
  }

  /** The roster checks of section 6.2 that matter here: seq, ids, epoch, name, the links exactly, the signature. */
  private roster(sh: Share, body: any, links: { id: string; wrapped: string; expires: number; pw: boolean }[], epoch: number, nameEnc: string): Response | null {
    const s = this.s;
    let r;
    try { r = decodeRoster(unb64(s, body.roster)); } catch { return err(400, "bad roster", { code: "bad_roster" }); }
    if (r.seq <= sh.seq) return err(409, "the share changed meanwhile", { code: "roster_seq" });
    const owner = this.users.get(sh.owner)!;
    const ls = [...links].sort((a, b) => (a.id < b.id ? -1 : 1));
    const linksOk = ls.length === r.links.length && ls.every((l, i) => r.links[i].linkId === l.id && b64(s, r.links[i].keyHash) === b64(s, hash32(s, unb64(s, l.wrapped))) &&
      r.links[i].expiresAt === l.expires && r.links[i].hasPassword === l.pw);
    if (r.shareId !== sh.id || r.ownerId !== sh.owner || r.epoch !== epoch || b64(s, r.nameHash) !== b64(s, hash32(s, unb64(s, nameEnc))) || !linksOk ||
      r.members.map((m) => m.userId).join() !== [...sh.members.keys()].sort().join() ||
      !verify(s, unb64(s, owner.sig_pubkey), SIGN_LABEL.roster, unb64(s, body.roster), unb64(s, body.roster_sig))) {
      return err(400, "the roster doesn't match the change", { code: "bad_roster" });
    }
    sh.roster = body.roster; sh.roster_sig = body.roster_sig; sh.seq = r.seq;
    return null;
  }

  private fileInfo(id: string) {
    const b = this.blobs.get(id)!;
    return { kind: b.kind, size: b.size, segment_count: b.segment_count, has_thumb: !!b.thumb, has_preview: !!b.preview };
  }

  private out(sh: Share) {
    const owner = this.users.get(sh.owner)!;
    const mine = sh.owner === this.me;
    return {
      id: sh.id, kind: sh.kind, owner: { user_id: owner.id, email: owner.email, sig_pubkey: owner.sig_pubkey, identity_sig: owner.identity_sig, pubkey: owner.pubkey, kem_pubkey: owner.kem_pubkey },
      state: mine ? "owner" : sh.members.get(this.me)!.state, role: mine ? "add" : sh.members.get(this.me)!.role, epoch: sh.epoch, next_epoch: sh.next_epoch,
      seq: sh.seq, name_enc: sh.name_enc, key: mine ? sh.owner_wrap : sh.members.get(this.me)!.grant, roster: sh.roster, roster_sig: sh.roster_sig,
      members: [...sh.members].map(([uid, m]) => { const u = this.users.get(uid)!; return { user_id: uid, email: u.email, state: m.state, role: m.role, sig_pubkey: u.sig_pubkey, identity_sig: u.identity_sig, pubkey: u.pubkey, kem_pubkey: u.kem_pubkey }; }),
      can_add: mine || sh.members.get(this.me)!.role === "add", frozen: false, rev: 1,
      item_count: sh.rows.size, created_at: sh.created_at,
      ...(mine ? { needs_rotation: sh.needs_rotation, links: this.listed(sh).map((l) => ({ id: l.id, expires_at: l.expires_at, has_password: !!l.kdf, created_at: l.created_at, last_used_at: 0, opens: l.opens, wrong_recent: l.wrong, owner_copy: l.owner_copy })) } : {}),
    };
  }

  /** The share's links as the owner is told (a lying server's hidden ones left out). */
  private listed(sh: Share): Link[] { return [...sh.links.values()].filter((l) => !this.hidden.has(l.id)); }

  private dropSessions(share: string) { for (const [t, x] of this.sessions) if (x.share === share) this.sessions.delete(t); }

  private liveLink(lookupB64: string): { sh: Share; l: Link } | null {
    const lookup = sha256Hex(unb64(this.s, lookupB64));
    for (const sh of this.shares.values()) for (const l of sh.links.values()) if (l.lookup === lookup && (!l.expires_at || l.expires_at > this.now)) return { sh, l };
    return null;
  }

  private link(method: string, p: string[], url: URL, body: any, init: RequestInit): Response {
    if (p[0] === "params") {
      const x = this.liveLink(body.lookup);
      return x ? ok({ link_id: x.l.id, kdf: x.l.kdf ?? null }) : err(404, "not found");
    }
    if (p[0] === "open") {
      if (this.fail.open) return err(this.fail.open, "nope");
      const x = this.liveLink(body.lookup);
      if (!x) return err(404, "not found");
      if (sha256Hex(unb64(this.s, body.access)) !== x.l.access) { x.l.wrong++; return err(403, "wrong password"); }
      x.l.opens++;
      const token = b64(this.s, new Uint8Array(32).fill(++this.tokens));
      this.sessions.set(token, { link: x.l.id, share: x.sh.id });
      return ok({ token, expires_in: 43200, share: { id: x.sh.id, kind: x.sh.kind, epoch: x.sh.epoch, name_enc: x.sh.name_enc, wrapped_key: x.l.wrapped_key, item_count: x.sh.rows.size, expires_at: x.l.expires_at } });
    }
    const tok = new Headers(init.headers).get("X-CF-Link") ?? "";
    const sess = this.sessions.get(tok);
    const sh = sess && this.shares.get(sess.share);
    if (!sess || !sh || !sh.links.has(sess.link)) return err(404, "not found");
    const visible = (id: string) => sh.rows.has(id) && !this.blobs.get(id)?.trashed;
    if (p[0] === "items" && p.length === 1) {
      if (this.fail.items) return err(this.fail.items, "nope");
      const items = [...sh.rows].filter(([id]) => visible(id)).sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([id, r]) => ({ id, ...this.fileInfo(id), orig: !!r.orig, key_wrap: r.key_wrap, meta_enc: r.meta_enc }));
      return ok({ items, next: "", epoch: sh.epoch });
    }
    if (p[0] === "thumbs" && method === "POST") {
      const parts: number[] = [];
      for (const id of body.item_ids as string[]) {
        const t = visible(id) ? this.blobs.get(id)!.thumb : undefined;
        const n = t ? t.length : 0xffffffff;
        parts.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
        if (t) parts.push(...t);
      }
      return new Response(new Uint8Array(parts));
    }
    if (p[0] === "items" && visible(p[1])) {
      const b = this.blobs.get(p[1])!;
      if (p[2] === "thumb" && b.thumb) return new Response(b.thumb.slice());
      if (p[2] === "preview" && b.preview) return new Response(b.preview.slice());
      if (p[2] === "segments" && sh.rows.get(p[1])!.orig && b.segments[Number(p[3])]) return new Response(b.segments[Number(p[3])].slice());
    }
    return err(404, "not found");
  }
}
