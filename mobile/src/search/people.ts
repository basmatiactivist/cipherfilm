// People: faces grouped on the phone (SearchIndex.cluster), and what the person decided about them (names, "this is
// also Anna", "not Anna", hidden) in one document encrypted with the master key, shared by their devices.
import { useEffect, useState } from "react";
import { getSodium, b64, unb64 } from "@crypto/sodium";
import { decryptPeople, encryptPeople } from "@crypto/search";
import N, { type FaceGroup } from "../../modules/cf-native/src/CfNativeModule";
import { api, ApiError } from "../api";
import { onWipe, session } from "../session";
import { currentUnlock, type Unlock } from "../unlock";
import { libraryItems } from "../libraryStore";
import { thumbBytes } from "../library";
import { indexVersion, searchProgress, searchReady, vouchedFaced } from "./engine";
import { loadSettings } from "./settings";
import { t } from "../i18n";
import { emitter } from "../emitter";

export interface Person { id: string; name: string; hidden?: boolean; anchors: string[]; rejects: string[] }
interface Doc { v: 1; people: Person[]; /** explicit search chosen: search unfiltered (docs/SEARCH.md), only while an admin allows it */ explicit?: boolean }

/** A group of faces on screen: a named person, or someone not named yet. */
export interface Group { key: string; person?: Person; items: string[]; faces: string[]; cover: FaceGroup["cover"] }

const THRESHOLD = 0.5; // SFace cosine: same person usually above 0.6, different people below 0.3
const MIN_FACES = 3;
const MAX_ANCHORS = 60;

let doc: Doc = { v: 1, people: [] };
let version = 0;
let loaded = false;

export async function loadPeople(u: Unlock = currentUnlock()): Promise<Doc> {
  const { me, masterKey } = u;
  const s = await getSodium();
  let next: Doc = { v: 1, people: [] }, at = 0;
  try {
    const r = await api<{ data_enc: string; version: number }>("GET", "/api/me/blobs/people");
    u.check();
    next = decryptPeople<Doc>(s, unb64(s, r.data_enc), masterKey, me.user.id);
    at = r.version;
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 404)) throw e;
  }
  u.check(); // locked while it was read: nothing kept
  doc = next; version = at; loaded = true;
  return doc;
}

/** Applies a change and saves it; if another device saved in between, the change is applied to theirs. after: runs on
 *  the saved list before anyone is told, so what is shown can follow at once (a rename, see relabel). */
async function change(f: (d: Doc) => void, after?: (d: Doc) => void) {
  // bound to this unlock: a lock zeroes the master key in place, and a document sealed with zeros anyone can open
  const u = currentUnlock();
  const { me, masterKey } = u;
  const s = await getSodium();
  for (let i = 0; i < 4; i++) {
    if (!loaded || i > 0) await loadPeople(u);
    const next: Doc = JSON.parse(JSON.stringify(doc));
    f(next);
    try {
      u.check();
      const r = await api<{ version: number }>("PUT", "/api/me/blobs/people", { data_enc: b64(s, encryptPeople(s, next, masterKey, me.user.id)), version });
      u.check(); // locked while it was saved: the decrypted document stays dropped
      doc = next; version = r.version; after?.(next); bump();
      return;
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 409)) throw e;
    }
  }
  throw new Error(t("Couldn't save. Try again."));
}

const newId = async () => { const s = await getSodium(); return s.to_hex(s.randombytes_buf(8)); };
const take = (keys: string[]) => keys.slice(0, MAX_ANCHORS);

/** Names a group (or renames a person); returns the person's id, the group's key from now on. */
export async function nameGroup(g: Group, name: string): Promise<string | undefined> {
  const clean = name.trim().slice(0, 80);
  if (!clean) return;
  const id = g.person?.id ?? await newId();
  await change((d) => {
    const p = d.people.find((x) => x.id === id);
    if (p) { p.name = clean; p.hidden = false; }
    else d.people.push({ id, name: clean, anchors: take(g.faces), rejects: [] });
  }, (d) => relabel(g.key, id, d));
  return id;
}

/** The group shown under its new name (and, when it had none, under the person's id) right away, while the faces are
 *  grouped again from the index: otherwise the screen shows the old name until then, which flickers. */
function relabel(oldKey: string, id: string, d: Doc) {
  const person = d.people.find((x) => x.id === id);
  if (!person) return;
  const re = (x: Group) => (x.key === oldKey || x.person?.id === id ? { ...x, key: id, person } : x);
  allGroups = allGroups.map(re);
  groups = groups.map(re);
}

/** "These are the same person": the group's faces become the person's too. */
export async function mergeInto(g: Group, into: Person) {
  await change((d) => {
    const p = d.people.find((x) => x.id === into.id);
    if (!p) return;
    p.anchors = [...new Set([...p.anchors, ...take(g.faces)])].slice(-400);
    if (g.person && g.person.id !== into.id) d.people = d.people.filter((x) => x.id !== g.person!.id);
  });
}

/** "Not this person" for some photos: their faces in this group leave it. */
export async function removeFromPerson(person: Person, faceKeys: string[]) {
  await change((d) => {
    const p = d.people.find((x) => x.id === person.id);
    if (!p) return;
    const out = new Set(faceKeys);
    p.anchors = p.anchors.filter((k) => !out.has(k));
    p.rejects = [...new Set([...p.rejects, ...faceKeys])].slice(-2000);
  });
}

export async function setHidden(g: Group, hidden: boolean): Promise<string> {
  const id = g.person?.id ?? await newId();
  await change((d) => {
    const p = d.people.find((x) => x.id === id);
    if (p) p.hidden = hidden;
    else d.people.push({ id, name: "", hidden, anchors: take(g.faces), rejects: [] });
  });
  return id;
}

/** Explicit search on or off for the account: its devices show explicit photos in search, or leave them out (docs/SEARCH.md
 *  "Explicit content"). One model and one index for everyone: nothing is indexed again or deleted. */
export async function setExplicit(on: boolean) {
  await change((d) => { if (on) d.explicit = true; else delete d.explicit; });
}

export async function forgetPerson(person: Person) {
  await change((d) => { d.people = d.people.filter((x) => x.id !== person.id); });
}

// ---- grouping ----

let groups: Group[] = [];
let groupsAt = -1;
let ver = 0;
const subs = emitter();
const bump = () => { ver++; groupsAt = -1; subs.emit(); };

/** Another device changed the people document (live.ts): it is read again when the groups are next needed. */
export function peopleChanged() {
  if (!loaded) return;
  loaded = false;
  bump();
}

/** The groups for the people list, worked out again when the index or the people document changed. */
export async function peopleGroups(): Promise<Group[]> {
  const st = await loadSettings();
  if (!st.enabled || !st.faces || !searchReady()) return [];
  if (!loaded) await loadPeople().catch(() => {});
  const at = indexVersion() * 1000 + ver;
  if (groupsAt === at) return groups;
  const anchors: Record<string, string[]> = {}, rejects: Record<string, string[]> = {};
  for (const p of doc.people) { anchors[p.id] = p.anchors; rejects[p.id] = p.rejects; }
  // every group, also those under three photos: the viewer names the faces of one photo from these
  const raw = await N.indexCluster(THRESHOLD, anchors, rejects, 1, null);
  const live = new Set(libraryItems().map((i) => i.id));
  const byId = new Map(doc.people.map((p) => [p.id, p]));
  const seen = new Set<string>();
  allGroups = raw.map((g, i) => {
    const person = g.person ? byId.get(g.person) : undefined;
    return { key: person?.id ?? `g${i}:${g.cover?.key}`, person, items: g.items.filter((x) => live.has(x)), faces: g.faces, cover: g.cover };
  }).filter((g) => g.items.length && (!g.person || !seen.has(g.person.id) && seen.add(g.person.id)));
  groups = allGroups.filter((g) => g.person || g.items.length >= MIN_FACES);
  groupsAt = at;
  return groups;
}

let allGroups: Group[] = [];

/** The photos showing one of these people (ids of the people document), for the partner share (partnerCatchUp.ts),
 *  grouped from vouched faces only: those in entries the account's unlocked devices computed and tagged, never one the
 *  server could have made with the public key (docs/SEARCH.md "Vouched faces"). Null while this phone can't tell:
 *  search or faces off, the index not complete, or a photo of the library with faces only in an entry that isn't
 *  vouched (the phone that indexes computes those again), so a share limited to people is never emptied by a phone
 *  that hasn't found them yet, and never grows from faces it can't vouch for. */
export async function photosOfPeople(ids: string[]): Promise<Set<string> | null> {
  const st = await loadSettings();
  if (!st.enabled || !st.faces || !searchReady() || searchProgress().phase !== "ready") return null;
  if (!loaded) await loadPeople();
  const live = new Set(libraryItems().map((i) => i.id));
  const only = vouchedFaced(live);
  if (!only) return null;
  const want = new Set(ids);
  const out = new Set<string>();
  if (!only.length || !doc.people.some((p) => want.has(p.id))) return out;
  const anchors: Record<string, string[]> = {}, rejects: Record<string, string[]> = {};
  for (const p of doc.people) { anchors[p.id] = p.anchors; rejects[p.id] = p.rejects; }
  for (const g of await N.indexCluster(THRESHOLD, anchors, rejects, 1, only)) if (g.person && want.has(g.person)) for (const x of g.items) if (live.has(x)) out.add(x);
  return out;
}

/** The named people (not hidden) as the partner settings offer them: id and name. */
export async function namedPeople(): Promise<{ id: string; name: string }[]> {
  if (!loaded) await loadPeople().catch(() => {});
  return doc.people.filter((p) => p.name && !p.hidden).map((p) => ({ id: p.id, name: p.name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Every face found in a photo, with the person or group it belongs to (if any), for the viewer's info. */
export interface FaceInPhoto { key: string; cover: NonNullable<FaceGroup["cover"]>; group?: Group }
export async function facesIn(itemId: string): Promise<FaceInPhoto[]> {
  await peopleGroups();
  return N.indexFacesOf(itemId).map((f) => ({ key: f.key, cover: { key: f.key, item: itemId, box: f.box }, group: allGroups.find((g) => g.faces.includes(f.key)) }));
}

/** Names the person of one face: its group, someone who already has that name, or a new person of just this face. */
export async function nameFace(f: FaceInPhoto, name: string): Promise<string | undefined> {
  const clean = name.trim().slice(0, 80);
  if (!clean) return;
  if (!loaded) await loadPeople();
  const same = doc.people.find((p) => p.name.toLowerCase() === clean.toLowerCase());
  if (f.group && !f.group.person && same) { await mergeInto(f.group, same); return same.id; }
  if (f.group) return nameGroup(f.group, clean);
  const id = same?.id ?? await newId();
  await change((d) => {
    const p = d.people.find((x) => x.id === id);
    if (p) { p.anchors = [...new Set([...p.anchors, f.key])].slice(-400); p.rejects = p.rejects.filter((k) => k !== f.key); }
    else d.people.push({ id, name: clean, anchors: [f.key], rejects: [] });
  });
  return id;
}

export function usePeople(): { groups: Group[] | null; reload: () => void } {
  const [list, setList] = useState<Group[] | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    // what is known now (a rename, already relabelled) is shown at once; the new grouping replaces it when done
    if (groups.length) setList((l) => (l === null ? l : groups));
    peopleGroups().then((g) => live && setList(g), () => live && setList([]));
    const f = () => setTick((t) => t + 1);
    const off = subs.subscribe(f);
    return () => { live = false; off(); };
  }, [tick, indexVersion()]);
  return { groups: list, reload: () => setTick((t) => t + 1) };
}

// ---- face pictures, cropped from the decrypted thumbnail, in memory only ----

const crops = new Map<string, string>();
export async function faceUri(cover: NonNullable<FaceGroup["cover"]>): Promise<string | null> {
  const hit = crops.get(cover.key);
  if (hit) return hit;
  const it = libraryItems().find((i) => i.id === cover.item);
  if (!it) return null;
  const bytes = await thumbBytes(it);
  try {
    const jpeg = await N.faceCrop(bytes, cover.box, 192);
    if (!jpeg || !session().masterKey) return null;
    const uri = "data:image/jpeg;base64," + N.base64(jpeg);
    jpeg.fill(0);
    crops.set(cover.key, uri);
    if (crops.size > 300) crops.delete(crops.keys().next().value!);
    return uri;
  } finally {
    bytes.fill(0);
  }
}

export const personName = (g: Group) => g.person?.name || "";

onWipe(() => { crops.clear(); groups = []; allGroups = []; groupsAt = -1; doc = { v: 1, people: [] }; version = 0; loaded = false; });

/** The group with the most of these faces (at least one), for following a person across a regrouping. */
export function sameFaces<G extends { faces: string[] }>(groups: G[], faces: Set<string>): G | undefined {
  let best: G | undefined, most = 0;
  for (const g of groups) { const n = g.faces.reduce((k, f) => k + (faces.has(f) ? 1 : 0), 0); if (n > most) { most = n; best = g; } }
  return best;
}
