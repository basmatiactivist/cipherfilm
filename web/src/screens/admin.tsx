// Admin: users, reports, storage, defaults, the server, activity (the audit log as sentences) and single sign-on.
import { Icon, IconName } from "../icons";
import { useEffect, useState } from "preact/hooks";
import { api } from "../api";
import { copySecret } from "../clipboard";
import { mem } from "../state";
import { Loading } from "../loader";
import { BackupReport, backupState } from "../backup";
import { AdminStorage } from "../storageui";
import { gbBytes, gbText, uptimeText } from "../limits";
import { AdminReports, reasonLabel } from "../share/adminreports";
import { lazy } from "../lazy";
import { ErrorLine, Field, KeepButton, Submit, useAction } from "../components";
import { fmtGB } from "../shared/format";
import { adminUnlink as ssoUnlinkUser } from "../sso";

const AdminSso = lazy(() => import("../ssosettings").then((m) => m.AdminSso));

interface AdminUser { id: string; email: string; role: string; status: string; created_at: number; last_login_at: number; quota_bytes: number; used_bytes: number; item_count: number; nsfw: boolean; two_factor?: boolean; passkey_unlock?: number; sso?: boolean }


export function Storage({ u, onSaved }: { u: AdminUser; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [gb, setGb] = useState(gbText(u.quota_bytes));
  const { busy, error, run } = useAction();
  const limit = u.quota_bytes === 0 ? "no limit" : fmtGB(u.quota_bytes);
  if (!editing) return <span>{fmtGB(u.used_bytes)}{u.quota_bytes === 0 ? " used, no limit" : ` of ${limit}`} · {u.item_count} {u.item_count === 1 ? "item" : "items"} <button class="link small" onClick={() => { setGb(gbText(u.quota_bytes)); setEditing(true); }} aria-label={`Change storage limit for ${u.email}`}>Change</button></span>;
  return (
    <form class="inline quota" onSubmit={(e) => { e.preventDefault(); run(async () => {
      const bytes = gbBytes(gb, u.quota_bytes);
      if (bytes === null) throw new Error("Enter a number of GB (0 means no limit).");
      await api("PATCH", `/api/admin/users/${u.id}`, { quota_bytes: bytes }); setEditing(false); onSaved();
    }); }}>
      <label for={`q-${u.id}`}>Limit in GB (0 = no limit)</label>
      <input id={`q-${u.id}`} type="text" inputMode="decimal" autocomplete="off" value={gb} onInput={(e) => setGb((e.target as HTMLInputElement).value)} />
      {error && <p class="error" role="alert">{error}</p>}
      <div class="row"><button class="btn small" type="submit" disabled={busy}>Save</button><button class="btn secondary small" type="button" onClick={() => setEditing(false)}>Cancel</button></div>
    </form>
  );
}
interface AdminInvite { id: string; email: string; expires_at: number; quota_bytes: number }
interface AuditEntry { at: number; actor: string; action: string; target: string; detail: string }
interface ServerStatus extends BackupReport { data_bytes: number; active_sessions: number; last_backup_at: number; uptime_seconds: number; version?: string }


// ---- Activity: the audit log as sentences, grouped by day ----

const dayLabel = (sec: number) => {
  const d = new Date(sec * 1000), today = new Date();
  const start = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((start(today) - start(d)) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
};

function byDay(list: AuditEntry[]): [string, AuditEntry[]][] {
  const out: [string, AuditEntry[]][] = [];
  for (const a of list) {
    const day = dayLabel(a.at);
    if (out.length && out[out.length - 1][0] === day) out[out.length - 1][1].push(a);
    else out.push([day, [a]]);
  }
  return out;
}

/** One audit entry as a sentence: "You made anna@… an administrator", "Server console signed out every device of …". */
function describe(a: AuditEntry, myEmail: string): { icon: IconName; text: any; warn?: boolean } {
  const person = (e: string, start = false) => (e === myEmail ? (start ? "You" : "you") : e === "server console" ? (start ? "The server console" : "the server console")
    : e === "single sign-on" ? (start ? "Single sign-on" : "single sign-on") : <strong class="email">{e}</strong>);
  const who = person(a.actor, true), t = person(a.target);
  const size = (v: string) => (v === "0" ? "no limit" : fmtGB(Number(v)));
  switch (a.action) {
    case "invited": return { icon: "plus", text: <>{who} invited {t}</> };
    case "joined": return { icon: "user", text: <>{person(a.target, true)} joined</> };
    case "invite revoked": return { icon: "x", text: <>{who} withdrew the invite for {t}</> };
    case "role changed": return { icon: "shield", text: <>{who} made {t} {a.detail === "admin" ? "an administrator" : "a regular user"}</> };
    case "explicit search allowed": return { icon: "search", text: <>{who} allowed explicit search for {t}</> };
    case "explicit search turned off": return { icon: "search", text: <>{who} turned off explicit search for {t}</> };
    case "enabled": return { icon: "check", text: <>{who} enabled {t}</> };
    case "disabled": return { icon: "slash", text: <>{who} disabled {t}</>, warn: true };
    case "deleted": return { icon: "trash", text: <>{who} deleted {t} and everything they stored</>, warn: true };
    case "storage limit changed": return { icon: "cloud", text: <>{who} set the storage limit of {t} to {size(a.detail)}</> };
    case "default limit changed": return { icon: "cloud", text: <>{who} set the default storage limit to {size(a.detail)}</> };
    case "signed out a device": return { icon: "logout", text: <>{who} signed out {a.detail ? <strong>{a.detail}</strong> : "a device"}</> };
    case "signed out other devices": return { icon: "logout", text: <>{who} signed out all other devices</> };
    case "signed out unused devices": return { icon: "logout", text: <>{who} signed out unused devices</> };
    case "two-step sign-in turned off": return { icon: "key", text: <>{who} turned off two-step sign-in for {t}</>, warn: true };
    case "turned on two-step sign-in": return { icon: "key", text: <>{who} turned on two-step sign-in</> };
    case "turned off two-step sign-in": return { icon: "key", text: <>{who} turned off two-step sign-in</> };
    case "made new recovery codes": return { icon: "key", text: <>{who} made new recovery codes for two-step sign-in</> };
    case "made a new recovery key": return { icon: "key", text: <>{who} made a new recovery key</> };
    case "strengthened the password hash": return { icon: "key", text: <>{who}'s password is now stored more strongly</> };
    case "connected a phone": return { icon: "phone", text: <>{who} connected {a.detail ? <strong>{a.detail}</strong> : "a phone"} with a code</> };
    case "reported someone": return { icon: "flag", text: <>{who} reported {t}{a.detail ? <span class="small"> ({reasonLabel(a.detail)})</span> : null}</>, warn: true };
    case "dismissed a report about": return { icon: "check", text: <>{who} dismissed a report about {t}</> };
    case "turned sharing off": return { icon: "users", text: <>{who} turned off sharing {a.target ? <>for {t}</> : "on this server"}{a.detail === "report" ? " after a report" : ""}</>, warn: true };
    case "turned sharing on": return { icon: "users", text: <>{who} turned on sharing {a.target ? <>for {t}</> : "on this server"}</> };
    case "signed in with single sign-on": return { icon: "key", text: <>{who} signed in with single sign-on</> };
    case "linked single sign-on": return { icon: "key", text: <>{who} linked {a.actor === a.target || !a.target ? (a.actor === myEmail ? "your" : "their") : <>{t}'s</>} account with single sign-on</> };
    case "unlinked single sign-on": return { icon: "key", text: <>{who} removed {a.actor === myEmail ? "your" : "their"} single sign-on link</> };
    case "single sign-on refused (groups)": return { icon: "slash", text: <>Single sign-on turned away {person(a.actor)}: not in the allowed groups</>, warn: true };
    case "joined with single sign-on": return { icon: "user", text: <>{person(a.target || a.actor, true)} joined with single sign-on{a.detail === "admin" ? " as an administrator" : ""}</> };
    case "single sign-on settings changed": return { icon: "settings", text: <>{who} changed the single sign-on settings{a.detail ? <span class="small"> ({a.detail})</span> : null}</> };
    case "single sign-on link removed": return { icon: "key", text: <>{who} removed the single sign-on link of {t}</>, warn: true };
    case "signed out every device": return { icon: "logout", text: <>{who} signed out every device of {t}{a.detail ? ", and they delete what they keep" : ""}</>, warn: !!a.detail };
  }
  return { icon: "info", text: <>{who} {a.action}{a.target ? <> · {t}</> : null}{a.detail ? <span class="small"> ({a.detail})</span> : null}</> };
}

export const ago = (ts: number): string => {
  if (!ts) return "never signed in";
  const d = Math.floor((Date.now() / 1000 - ts) / 86400);
  return d <= 0 ? "active today" : d === 1 ? "active yesterday" : `active ${d} days ago`;
};

export function Admin({ section }: { section: "users" | "reports" | "storage" | "defaults" | "server" | "activity" | "sso" }) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [invites, setInvites] = useState<AdminInvite[]>([]);
  const [email, setEmail] = useState("");
  const [link, setLink] = useState<{ url: string; email: string; exp: number } | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [confirm2fa, setConfirm2fa] = useState<string | null>(null);
  const [confirmSso, setConfirmSso] = useState<string | null>(null);
  const [inviteGb, setInviteGb] = useState("");
  const [defaultQuota, setDefaultQuota] = useState(0);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [loaded, setLoaded] = useState(false);
  const { busy, error, run } = useAction();
  const load = () => api<{ users: AdminUser[]; invites: AdminInvite[]; default_quota_bytes: number }>("GET", "/api/admin/users").then((r) => { setUsers(r.users); setInvites(r.invites); setDefaultQuota(r.default_quota_bytes); setLoaded(true); });
  const loadMore = () => {
    api<{ entries: AuditEntry[] }>("GET", "/api/admin/audit").then((r) => setAudit(r.entries), () => {});
    api<ServerStatus>("GET", "/api/admin/status").then(setStatus, () => {});
  };
  useEffect(() => { load().catch(() => setLoaded(true)); loadMore(); }, []);
  const changed = () => { load(); loadMore(); };
  // a row action (delete, disable, role, revoke) that fails says so instead of doing nothing
  const [actError, setActError] = useState("");
  const [copied, setCopied] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setActError("");
    try { await fn(); } catch (e) { setActError(e instanceof Error ? e.message : "That didn't work."); }
    changed();
  };
  const me = mem.me!.user.id;
  // sharing (docs/SHARING.md §16): on or off for the server, and per account; an older server has neither
  const [sharing, setSharing] = useState<{ enabled: boolean; off: Set<string> } | null>(null);
  const loadSharing = () => api<{ enabled: boolean; users_off?: { id: string }[] }>("GET", "/api/admin/sharing").then((r) => setSharing({ enabled: r.enabled, off: new Set((r.users_off ?? []).map((u) => u.id)) }), () => setSharing(null));
  useEffect(() => { void loadSharing(); }, []);
  const stored = users.reduce((n, u) => n + u.used_bytes, 0);
  const items = users.reduce((n, u) => n + u.item_count, 0);
  return (
    <div class="settings admin">
      {status && backupState(status).problem && section !== "server" && <p class="warning small" role="alert">{backupState(status).problem} Details under Server.</p>}
      {section === "users" && (<>
      {!loaded ? <Loading inline label="Loading accounts…" /> : <p class="lead privacy">{users.length} {users.length === 1 ? "person" : "people"} · {fmtGB(stored)} stored · {items} {items === 1 ? "item" : "items"}. Administrators can't see anyone's photos, album names or file names.</p>}
      <section class="panel" aria-labelledby="inv-h">
        <h2 id="inv-h"><Icon name="plus" />Invite someone</h2>
        <p>Cipherfilm doesn't send e-mail. Send the link yourself. It works once and expires after 7 days.</p>
        <form onSubmit={(e) => { e.preventDefault(); run(async () => {
          const quota = inviteGb.trim() === "" ? undefined : gbBytes(inviteGb);
          if (quota === null) throw new Error("Enter the storage limit as a number of GB, or leave it empty.");
          const r = await api<{ token: string; email: string; expires_at: number }>("POST", "/api/admin/invites", { email, ...(quota === undefined ? {} : { quota_bytes: quota }) });
          setLink({ url: `${location.origin}/invite/${r.token}`, email: r.email, exp: r.expires_at });
          setEmail(""); setInviteGb(""); changed();
        }); }}>
          <Field label="Their e-mail" id="invite-email" type="email" value={email} onInput={setEmail} autocomplete="off" />
          <Field label="Storage limit in GB (optional)" id="invite-quota" value={inviteGb} onInput={setInviteGb} autocomplete="off" required={false} inputmode="decimal"
            hint={`Leave empty for the default (${defaultQuota ? fmtGB(defaultQuota) : "no limit"}). 0 means no limit.`} />
          <ErrorLine text={error} />
          <Submit busy={busy} label="Create invite link" busyLabel="Creating…" />
        </form>
        {link && (
          <div class="linkbox sealed" role="status">
            <p>Invite link for <strong class="email">{link.email}</strong>, valid until {new Date(link.exp * 1000).toLocaleDateString()}. It's shown only once.</p>
            <input readOnly value={link.url} aria-label="Invite link" onFocus={(e) => (e.target as HTMLInputElement).select()} />
            <button class="btn secondary" onClick={() => copySecret(link.url).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, () => {})}><Icon name={copied ? "check" : "copy"} size={18} />{copied ? "Copied" : "Copy link"}</button>
          </div>
        )}
      </section>
      {invites.length > 0 && (
        <section class="panel" aria-labelledby="open-h">
          <h2 id="open-h"><Icon name="key" />Open invites</h2>
          <ul class="people">
            {invites.map((i) => (
              <li key={i.id} class="person">
                <span class="avatar" aria-hidden="true">{i.email.slice(0, 1).toUpperCase()}</span>
                <div class="pmain"><strong class="email">{i.email}</strong><span class="small">Waiting, link valid until {new Date(i.expires_at * 1000).toLocaleDateString()}. Limit: {i.quota_bytes ? fmtGB(i.quota_bytes) : "none"}.</span></div>
                <div class="pactions"><button class="btn secondary small" onClick={() => act(() => api("DELETE", `/api/admin/invites/${i.id}`))}><Icon name="x" size={18} />Revoke<span class="sr"> invite for {i.email}</span></button></div>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section class="panel" aria-labelledby="usr-h">
        <h2 id="usr-h"><Icon name="users" />Users</h2>
        <p class="hint">Explicit search is off for everyone: search leaves out explicit photos. Allow it for someone, and they can turn that filter off for themselves.</p>
        {actError && <p class="error" role="alert">{actError}</p>}
        <ul class="people">
          {users.map((u) => (
            <li key={u.id} class="person" aria-label={u.email}>
              <span class="avatar" aria-hidden="true">{u.email.slice(0, 1).toUpperCase()}</span>
              <div class="pmain">
                <strong class="email">{u.email}</strong>
                <span class="pmeta"><span class={"pill " + u.role}>{u.role}</span>{sharing?.off.has(u.id) && <span class="pill disabled">sharing off</span>}<span class={"pill " + u.status}>{u.status}</span>{u.nsfw && <span class="pill">explicit search</span>}{u.two_factor && <span class="pill">two-step sign-in</span>}{!!u.passkey_unlock && <span class="pill">sign-in passkey</span>}{u.sso && <span class="pill" title="Linked with single sign-on">SSO</span>}<span class="small">{ago(u.last_login_at)}</span></span>
                <Storage u={u} onSaved={changed} />
              </div>
              <div class="pactions">
                {sharing && confirm !== u.id && (
                  <button class="btn secondary small" aria-pressed={!sharing.off.has(u.id)} title="Whether this account can share albums and be invited. Albums shared before stay readable."
                    onClick={() => act(async () => { await api("PATCH", `/api/admin/users/${u.id}/sharing`, { enabled: sharing.off.has(u.id) }); await loadSharing(); })}>
                    <Icon name="users" size={18} />{sharing.off.has(u.id) ? "Allow sharing" : "Turn off sharing"}<span class="sr"> for {u.email}</span>
                  </button>
                )}
                {/* off for everyone by default; the person still turns it on in their app. Admins may allow it for themselves. */}
                {confirm !== u.id && (
                  <button class="btn secondary small" aria-pressed={u.nsfw} title="Lets the person turn off the filter that leaves explicit photos out of search (not in the Android app from the app store). Off for everyone by default."
                    onClick={() => act(() => api("PATCH", `/api/admin/users/${u.id}`, { nsfw: !u.nsfw }))}>
                    <Icon name="search" size={18} />{u.nsfw ? "Turn off explicit search" : "Allow explicit search"}<span class="sr"> for {u.email}</span>
                  </button>
                )}
                {/* for someone who lost their phone and their recovery codes; they're told on their devices */}
                {u.id !== me && u.two_factor && confirm !== u.id && (confirm2fa === u.id ? (
                  <>
                    <span class="small">Turn off two-step sign-in for {u.email}? Their password alone signs in until they turn it on again. Do this only when you're sure it's them asking.</span>
                    <button class="btn danger small" onClick={() => act(async () => { await api("DELETE", `/api/admin/users/${u.id}/2fa`); setConfirm2fa(null); })}>Turn off</button>
                    <KeepButton label="Cancel" onClick={() => setConfirm2fa(null)} />
                  </>
                ) : (
                  <button class="btn secondary small" onClick={() => { setConfirm(null); setConfirm2fa(u.id); }}><Icon name="key" size={18} />Turn off two-step sign-in…<span class="sr"> for {u.email}</span></button>
                ))}
                {/* the link to the identity provider: removed so the password alone signs in again (required mode), or to link anew */}
                {u.sso && confirm !== u.id && (confirmSso === u.id ? (
                  <>
                    <span class="small">Remove the single sign-on link of {u.email}? {u.id === me ? "You" : "They"} can link again under Account.</span>
                    <button class="btn danger small" onClick={() => act(async () => { await ssoUnlinkUser(u.id); setConfirmSso(null); })}>Remove link</button>
                    <KeepButton label="Cancel" onClick={() => setConfirmSso(null)} />
                  </>
                ) : (
                  <button class="btn secondary small" onClick={() => { setConfirm(null); setConfirm2fa(null); setConfirmSso(u.id); }}><Icon name="key" size={18} />Remove single sign-on link…<span class="sr"> for {u.email}</span></button>
                ))}
                {u.id !== me && (confirm === u.id ? (
                    <>
                      <span class="small">Delete {u.email} and everything they stored?</span>
                      <button class="btn danger small" onClick={() => act(async () => { await api("DELETE", `/api/admin/users/${u.id}`); setConfirm(null); })}>Delete</button>
                      <KeepButton label="Cancel" onClick={() => setConfirm(null)} />
                    </>
                  ) : (
                    <>
                      <button class="btn secondary small" onClick={() => act(() => api("PATCH", `/api/admin/users/${u.id}`, { status: u.status === "active" ? "disabled" : "active" }))}><Icon name={u.status === "active" ? "slash" : "check"} size={18} />{u.status === "active" ? "Disable" : "Enable"}</button>
                      <button class="btn secondary small" onClick={() => act(() => api("PATCH", `/api/admin/users/${u.id}`, { role: u.role === "admin" ? "user" : "admin" }))}><Icon name="shield" size={18} />{u.role === "admin" ? "Make regular user" : "Make admin"}</button>
                      <button class="btn secondary small warn" onClick={() => { setConfirm2fa(null); setConfirm(u.id); }}><Icon name="trash" size={18} />Delete…</button>
                    </>
                  ))}
              </div>
            </li>
          ))}
        </ul>
      </section>
      </>)}
      {section === "reports" && <AdminReports />}
      {section === "storage" && <AdminStorage />}
      {section === "defaults" && <DefaultLimit current={defaultQuota} onSaved={changed} />}
      {section === "sso" && <AdminSso />}
      {section === "server" && (
      <section class="panel" aria-labelledby="srv-h">
        <h2 id="srv-h" class="sr"><Icon name="cloud" />Server</h2>
        {status ? (
          <>
            <dl class="facts">
              <dt>Cipherfilm data</dt><dd>{fmtGB(status.data_bytes)}</dd>
              <dt>Signed-in devices</dt><dd>{status.active_sessions}</dd>
              <dt>Version</dt><dd>{status.version ?? "unknown"}</dd>
              <dt>Running for</dt><dd>{uptimeText(status.uptime_seconds)}</dd>
              <dt>Off-site backup</dt><dd class={backupState(status).problem ? "bad" : undefined}>{backupState(status).text}</dd>
              <dt>Database snapshot</dt><dd>{status.last_backup_at ? new Date(status.last_backup_at * 1000).toLocaleString() : "None yet. Written by scripts/backup.sh or the nightly backup."}</dd>
            </dl>
          </>
        ) : <Loading inline label="Checking…" />}
        {sharing && (
          <div class="switchrow">
            <h3>Sharing</h3>
            {actError && <p class="error" role="alert">{actError}</p>}
            <p class="small">{sharing.enabled ? "People can share albums with others on this server." : "Off: nothing new can be shared. Albums shared before stay readable, but can't grow."} Administrators can't see what is shared.</p>
            <button class="btn secondary small" aria-pressed={sharing.enabled} onClick={() => act(async () => { await api("PATCH", "/api/admin/sharing", { enabled: !sharing.enabled }); await loadSharing(); })}>
              <Icon name="users" size={18} />{sharing.enabled ? "Turn off sharing" : "Turn on sharing"}
            </button>
          </div>
        )}
      </section>)}
      {section === "activity" && (
      <section class="panel" aria-labelledby="act-h">
        <h2 id="act-h" class="sr"><Icon name="restore" />Activity</h2>
        {audit.length === 0 ? <p class="small">Nothing yet. Invites, role and limit changes, and removals show up here.</p> : (
          <div class="activity">
            {byDay(audit).map(([day, list]) => (
              <section key={day} aria-label={day}>
                <h3>{day}</h3>
                <ul>
                  {list.map((a, i) => {
                    const d = describe(a, mem.me!.user.email);
                    return (
                      <li key={i}>
                        <time dateTime={new Date(a.at * 1000).toISOString()} title={new Date(a.at * 1000).toLocaleString()}>{new Date(a.at * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}</time>
                        <span class={"acticon" + (d.warn ? " warn" : "")} aria-hidden="true"><Icon name={d.icon} size={16} /></span>
                        <span class="acttext">{d.text}</span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </section>)}
    </div>
  );
}

function DefaultLimit({ current, onSaved }: { current: number; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [gb, setGb] = useState("");
  const { busy, error, run } = useAction();
  return (
    <section class="panel" aria-labelledby="def-h">
      <h2 id="def-h"><Icon name="cloud" />Default storage limit</h2>
      <p>New people get {current ? fmtGB(current) : "no limit"} unless the invite says otherwise. People who already joined keep their limit.</p>
      {!editing ? (
        <button class="btn secondary" onClick={() => { setGb(gbText(current)); setEditing(true); }}>Change default…</button>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); run(async () => {
          const bytes = gbBytes(gb, current);
          if (bytes === null) throw new Error("Enter a number of GB (0 means no limit).");
          await api("PATCH", "/api/admin/settings", { default_quota_bytes: bytes });
          setEditing(false); onSaved();
        }); }}>
          <Field label="Default limit in GB (0 = no limit)" id="default-quota" value={gb} onInput={setGb} autocomplete="off" inputmode="decimal" />
          <ErrorLine text={error} />
          <div class="row"><Submit busy={busy} label="Save default" busyLabel="Saving…" /><button type="button" class="btn secondary" onClick={() => setEditing(false)}>Cancel</button></div>
        </form>
      )}
    </section>
  );
}
