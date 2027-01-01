// Administration › Reports (docs/SHARING.md §17): what people reported about others they share with. The server can't
// see what is shared, so a report holds only the two accounts, the album's id, a reason and the reporter's note. The
// actions: dismiss it, or turn sharing off for the reported account (the same switch as under Users).
import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { Icon } from "../icons";
import { Loading } from "../loader";
import { REPORT_REASONS, type ReportReason } from "./safety";

interface Person { id: string; email: string; sharing_off: boolean }
export interface AdminReport {
  id: string; at: number; reason: ReportReason; text: string; share_id: string; share_owner: string; comment_id?: string;
  state: "open" | "dismissed" | "sharing_off"; handled_by: string; handled_at: number; reporter: Person; reported: Person;
}

export const reasonLabel = (r: string): string => REPORT_REASONS.find((x) => x.id === r)?.label ?? r;

const stateText = (r: AdminReport): string =>
  r.state === "dismissed" ? `Dismissed by ${r.handled_by}` : r.state === "sharing_off" ? `Sharing turned off by ${r.handled_by}` : "";

export function AdminReports() {
  const [list, setList] = useState<AdminReport[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const load = () => api<{ reports: AdminReport[] }>("GET", "/api/admin/reports").then((r) => { setList(r.reports); setError(""); }, (e) => setError(e instanceof Error ? e.message : "Couldn't load the reports."));
  useEffect(() => { void load(); }, []);
  const act = async (r: AdminReport, action: "dismiss" | "sharing_off") => {
    setBusy(r.id); setError("");
    try { await api("POST", `/api/admin/reports/${r.id}`, { action }); await load(); } catch (e) { setError(e instanceof Error ? e.message : "That didn't work."); } finally { setBusy(""); }
  };
  const open = (list ?? []).filter((r) => r.state === "open");
  const done = (list ?? []).filter((r) => r.state !== "open");
  const row = (r: AdminReport) => (
    <li key={r.id} class="person" aria-label={`Report about ${r.reported.email}`}>
      <span class="avatar" aria-hidden="true">{r.reported.email.slice(0, 1).toUpperCase()}</span>
      <div class="pmain">
        <strong class="email">{r.reported.email}</strong>
        <span class="pmeta">
          <span class={"pill" + (r.reason === "child_safety" || r.reason === "illegal" ? " disabled" : "")}>{reasonLabel(r.reason)}</span>
          {r.reported.sharing_off && <span class="pill disabled">sharing off</span>}
          <span class="small">{new Date(r.at * 1000).toLocaleString()}</span>
        </span>
        <span class="small">Reported by <span class="email">{r.reporter.email}</span>{r.share_id ? <>, about an album of <span class="email">{r.share_owner || "an account that stopped sharing it"}</span> (<span class="mono">{r.share_id.slice(0, 8)}</span>)</> : null}{r.comment_id ? <>, about a comment in it (<span class="mono">{r.comment_id.slice(0, 8)}</span>; encrypted, only the note says what it was)</> : null}</span>
        {r.text && <p class="reporttext" dir="auto">{r.text}</p>}
        {r.state !== "open" && <span class="small">{stateText(r)}, {new Date(r.handled_at * 1000).toLocaleDateString()}</span>}
      </div>
      <div class="pactions">
        {r.state === "open" && !r.reported.sharing_off && <button class="btn secondary small warn" disabled={busy === r.id} onClick={() => act(r, "sharing_off")}><Icon name="users" size={18} />Turn off sharing<span class="sr"> for {r.reported.email}</span></button>}
        {r.state === "open" && <button class="btn secondary small" disabled={busy === r.id} onClick={() => act(r, "dismiss")}><Icon name="check" size={18} />Dismiss</button>}
      </div>
    </li>
  );
  return (
    <section class="panel" aria-labelledby="rep-h">
      <h2 id="rep-h" class="sr"><Icon name="flag" />Reports</h2>
      <p class="small">People can report someone they share with. You see who reported whom, the reason and their note; not the photos, which stay encrypted. Turning off sharing for an account stops new shares, invitations and links from it; albums shared before stay readable.</p>
      {error && <p class="error" role="alert">{error}</p>}
      {list === null ? (!error && <Loading inline label="Loading reports…" />) : (
        <>
          {open.length === 0 ? <p>No open reports.</p> : <ul class="people" aria-label="Open reports">{open.map(row)}</ul>}
          {done.length > 0 && (<><h3>Handled</h3><ul class="people" aria-label="Handled reports">{done.map(row)}</ul></>)}
        </>
      )}
    </section>
  );
}
