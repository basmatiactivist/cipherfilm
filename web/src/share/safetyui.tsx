// Safety around sharing on screen (docs/SHARING.md §17): the rules shown once before the first share, Block and
// Report for the people one shares with, and the blocked list of Account › Sharing. The logic is safety.ts.
import type { VNode } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Icon } from "../icons";
import { ErrorLine, KeepButton, useAction } from "../components";
import { block, isBlocked, loadStanding, MAX_REPORT_TEXT, onStanding, report, REPORT_REASONS, setRulesAsker, standingNow, unblock, type ReportReason } from "./safety";

/** The sharing rules, as one list (also what the tests check). */
export const RULES = [
  "Share only what you have the right to share. Nothing illegal.",
  "Never anything that sexualises minors.",
  "No harassment, threats or hate.",
  "The administrator of this server can turn sharing off for an account and sees the reports people send. They can't see your photos.",
  "You are responsible for what you share.",
];

/** Mounted once: shows the rules when an action needs them (withRules). The only ways out are "I agree" and "Not now",
 *  which cancels the action. */
export function RulesHost() {
  const [asking, setAsking] = useState<{ version: number; done: (ok: boolean) => void } | null>(null);
  const dlg = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    setRulesAsker((version) => new Promise<boolean>((done) => setAsking({ version, done })));
    return () => setRulesAsker(null);
  }, []);
  useEffect(() => { if (asking && !dlg.current?.open) dlg.current?.showModal(); }, [asking]);
  if (!asking) return null;
  const close = (ok: boolean) => { dlg.current?.close(); setAsking(null); asking.done(ok); };
  return (
    <dialog ref={dlg} class="helpdlg sharedlg rulesdlg" aria-labelledby="rules-h" onCancel={(e) => { e.preventDefault(); close(false); }}>
      <div class="helphead"><h2 id="rules-h"><Icon name="shield" />Before you share</h2></div>
      <ul class="rules">{RULES.map((r) => <li key={r}>{r}</li>)}</ul>
      <div class="row">
        <button class="btn" onClick={() => close(true)}>I agree</button>
        <button class="btn secondary" onClick={() => close(false)}>Not now</button>
      </div>
    </dialog>
  );
}

/** The account's blocked people, kept current. */
export function useBlocked(): string[] {
  const [, tick] = useState(0);
  useEffect(() => {
    const off = onStanding(() => tick((n) => n + 1));
    if (!standingNow()) void loadStanding().catch(() => {});
    return off;
  }, []);
  return (standingNow()?.blocked ?? []).map((b) => b.user_id);
}

/** What else to offer right after a block, since a block takes no one out of an album. */
export interface AfterBlock { label: string; text: string; run: () => Promise<void> }

/** Report… and Block… for one person: the buttons (for the row's actions) and the confirmation or form that opens
 *  (for under the person's name). */
export function usePersonSafety(p: { userId: string; email: string; shareId?: string; after?: AfterBlock; onBlocked?: () => void; setNote: (t: string) => void }): { buttons: VNode | null; panel: VNode | null } {
  useBlocked();
  const [open, setOpen] = useState<"block" | "report" | "after" | null>(null);
  const blocked = isBlocked(p.userId);
  const done = () => { setOpen(p.after ? "after" : null); p.onBlocked?.(); };
  const buttons = open !== null ? null : (
    <>
      <button class="btn secondary small" onClick={() => setOpen("report")}><Icon name="flag" size={18} />Report…<span class="sr"> {p.email}</span></button>
      {blocked ? <span class="pill disabled">Blocked</span> : <button class="btn secondary small" onClick={() => setOpen("block")}><Icon name="slash" size={18} />Block…<span class="sr"> {p.email}</span></button>}
    </>
  );
  const panel = open === "block" ? <BlockConfirm userId={p.userId} email={p.email} onDone={() => { p.setNote(`${p.email} is blocked.`); done(); }} onCancel={() => setOpen(null)} />
    : open === "report" ? <ReportForm userId={p.userId} email={p.email} shareId={p.shareId} blocked={blocked}
        onDone={(alsoBlocked) => { p.setNote(alsoBlocked ? `Sent to the administrators of this server. ${p.email} is blocked.` : "Sent to the administrators of this server."); if (alsoBlocked) done(); else setOpen(null); }}
        onCancel={() => setOpen(null)} />
    : open === "after" && p.after ? <AfterBlockOffer after={p.after} onClose={() => setOpen(null)} />
    : null;
  return { buttons, panel };
}

const blockText = (email: string) =>
  `They won't be told. Their invitations won't reach you, and you won't get notices from them. Albums you're both in stay as they are: you still see what ${email} adds.`;

export function BlockConfirm(p: { userId: string; email: string; onDone: () => void; onCancel: () => void }) {
  const { busy, error, run } = useAction();
  return (
    <div class="choice safetybox" role="alertdialog" aria-label={`Block ${p.email}?`}>
      <p><strong>Block {p.email}?</strong> {blockText(p.email)}</p>
      <ErrorLine text={error} />
      <div class="row">
        <button class="btn danger small" disabled={busy} onClick={() => run(async () => { await block(p.userId); p.onDone(); })}>Block</button>
        <KeepButton label="Cancel" onClick={p.onCancel} />
      </div>
    </div>
  );
}

function AfterBlockOffer(p: { after: AfterBlock; onClose: () => void }) {
  const { busy, error, run } = useAction();
  return (
    <div class="choice safetybox" role="status">
      <p>{p.after.text}</p>
      <ErrorLine text={error} />
      <div class="row">
        <button class="btn secondary small" disabled={busy} onClick={() => run(async () => { await p.after.run(); p.onClose(); })}>{p.after.label}</button>
        <button class="btn secondary small" onClick={p.onClose}>Not now</button>
      </div>
    </div>
  );
}

/** The report: a reason, an optional note, and "also block". Only these, the two accounts and the album's id go to the
 *  server's administrators. */
export function ReportForm(p: { userId: string; email: string; shareId?: string; blocked?: boolean; onDone: (alsoBlocked: boolean) => void; onCancel: () => void }) {
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [text, setText] = useState("");
  const [alsoBlock, setAlsoBlock] = useState(false);
  const { busy, error, run } = useAction();
  const id = `report-${p.userId}`;
  return (
    <form class="choice safetybox" aria-label={`Report ${p.email}`} onSubmit={(e) => { e.preventDefault(); if (!reason) return; run(async () => {
      await report({ userId: p.userId, shareId: p.shareId, reason, text });
      if (alsoBlock) await block(p.userId);
      p.onDone(alsoBlock);
    }); }}>
      <p><strong>Report {p.email}{p.shareId ? " and this album" : ""}</strong></p>
      <p class="small">Your report goes to the administrators of this server: your e-mail, theirs, {p.shareId ? "this album, " : ""}the reason and your note. Photos stay encrypted; the administrators can't see them.</p>
      <fieldset class="idle">
        <legend>Reason</legend>
        {REPORT_REASONS.map((r) => (
          <label key={r.id} class="check"><input type="radio" name={id + "-reason"} checked={reason === r.id} onChange={() => setReason(r.id)} /><span>{r.label}</span></label>
        ))}
      </fieldset>
      <div class="field">
        <label for={id + "-text"}>Anything to add (optional)</label>
        <textarea id={id + "-text"} rows={3} maxLength={MAX_REPORT_TEXT} value={text} onInput={(e) => setText((e.target as HTMLTextAreaElement).value)} />
        <p class="hint">{text.length} of {MAX_REPORT_TEXT} characters.</p>
      </div>
      {!p.blocked && <label class="check"><input type="checkbox" checked={alsoBlock} onChange={(e) => setAlsoBlock((e.target as HTMLInputElement).checked)} /><span>Also block {p.email}</span></label>}
      <ErrorLine text={error} />
      <div class="row">
        <button class="btn small" type="submit" disabled={busy || !reason}>{busy ? "Sending…" : "Send report"}</button>
        <button class="btn secondary small" type="button" onClick={p.onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** Account › Sharing: the people this account blocked, each with Unblock. */
export function BlockedList() {
  useBlocked();
  const list = standingNow()?.blocked ?? [];
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  return (
    <>
      <h3>Blocked people</h3>
      <ErrorLine text={error} />
      {list.length === 0 ? <p class="small">No one. People you block can't send you invitations or notices.</p> : (
        <ul class="people" aria-label="Blocked people">
          {list.map((b) => (
            <li key={b.user_id} class="person">
              <span class="avatar" aria-hidden="true">{b.email.slice(0, 1).toUpperCase()}</span>
              <div class="pmain"><strong class="email">{b.email}</strong><span class="small">Blocked since {new Date(b.at * 1000).toLocaleDateString()}</span></div>
              <div class="pactions">
                <button class="btn secondary small" disabled={busy === b.user_id} onClick={async () => {
                  setBusy(b.user_id); setError("");
                  try { await unblock(b.user_id); } catch (e) { setError(e instanceof Error ? e.message : "Couldn't unblock."); } finally { setBusy(""); }
                }}>Unblock<span class="sr"> {b.email}</span></button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {list.length > 0 && <p class="small">Invitations they sent while blocked show up again when you unblock them.</p>}
    </>
  );
}

/** Account › Sharing: when the rules were accepted, and the rules themselves. */
export function RulesSummary() {
  useBlocked();
  const st = standingNow();
  if (!st) return null;
  return (
    <details class="rulessum">
      <summary>{st.rules_ok ? `Sharing rules accepted on ${new Date(st.rules_accepted_at * 1000).toLocaleDateString()}` : "Sharing rules: shown before you first share"}</summary>
      <ul class="rules">{RULES.map((r) => <li key={r}>{r}</li>)}</ul>
    </details>
  );
}
