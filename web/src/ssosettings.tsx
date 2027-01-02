import { useEffect, useState } from "preact/hooks";
import * as sso from "./sso";
import * as pk from "./passkeys";
import { mem } from "./state";
import { copySecret } from "./clipboard";
import { Icon } from "./icons";
import { Loading } from "./loader";
import { ErrorLine, Field, useAction } from "./components";
import { Acc } from "./screens/account";
import { ProofForm } from "./screens/security";

/** Whether the proof dialog asks for a second step, and offers a passkey of this address for it. */
function useStep(): { on: boolean; passkey: boolean } {
  const on = !!mem.me?.two_factor;
  const [keys, setKeys] = useState(false);
  useEffect(() => { if (on && pk.passkeysSupported()) pk.list().then((l) => setKeys(l.passkeys.some((k) => k.here)), () => {}); }, []);
  return { on, passkey: on && keys };
}

const day = (sec: number) => new Date(sec * 1000).toLocaleDateString();

// ---- Account › Security › Single sign-on ----

export function SsoPanel() {
  const [st, setSt] = useState<sso.SsoMe | null>(null);
  const [mode, setMode] = useState<"" | "link" | "unlink">("");
  const [done, setDone] = useState("");
  const step = useStep();
  const load = () => sso.me().then(setSt, () => setSt(null));
  useEffect(() => { load(); }, []);
  if (!st || (!st.available && !st.linked)) return null;
  const name = sso.nameOf(st.display_name);
  const stale = st.linked && st.available && st.current === false; // linked to an identity provider set up before
  const required = st.mode === "required";
  const sub = st.linked ? (stale ? "Linked to an earlier setup" : `Linked with ${name}`) : "Not linked";
  return (
    <Acc icon="key" title="Single sign-on" sub={sub} open={mode !== "" || !!done || undefined}>
      {done && <p class="ok" role="status">{done}</p>}
      {mode === "" && (
        <>
          {st.linked ? (
            <p>{stale ? "Your account is linked to an identity provider this server used before." : `You sign in with ${name}, then your password unlocks your photos.`} Linked since {day(st.linked_at)}.</p>
          ) : (
            <p>Sign in with {name} instead of your e-mail and password. Your password still unlocks your photos: neither {name} nor the server can open them.</p>
          )}
          {st.linked && required && !st.can_unlink && <p class="hint small">Single sign-on is required on this server. Only an administrator can remove the link.</p>}
          <div class="row">
            {st.available && (!st.linked || stale) && <button class="btn secondary" onClick={() => { setDone(""); setMode("link"); }}>Link with {name}…</button>}
            {st.linked && st.can_unlink && <button class="btn secondary warn" onClick={() => { setDone(""); setMode("unlink"); }}>Remove link…</button>}
          </div>
        </>
      )}
      {mode === "link" && (
        <ProofForm intro={`You'll go to ${name} to confirm it's you, then come back here.`} submit="Continue" second={step.on} passkey={step.passkey}
          onSubmit={(p) => sso.link(p)} onCancel={() => setMode("")} />
      )}
      {mode === "unlink" && (
        <ProofForm intro={`Your e-mail and password sign you in again, not ${name}.`} submit="Remove link" danger second={step.on} passkey={step.passkey}
          onSubmit={async (p) => { await sso.unlink(p); setMode(""); setDone("The link was removed."); await load(); }} onCancel={() => setMode("")} />
      )}
    </Acc>
  );
}

// ---- Admin › Sign-in with SSO ----

type Text = "issuer" | "client_id" | "scopes" | "display_name" | "groups_claim" | "allowed_groups" | "admin_groups";

const LABELS: Record<Text, { label: string; hint: string }> = {
  issuer: { label: "Issuer", hint: "The identity provider's address, like https://login.example.org/realms/home. Its sign-in setup is read from there." },
  client_id: { label: "Client ID", hint: "From the client you register at your identity provider for Cipherfilm." },
  scopes: { label: "Scopes", hint: "Separated by commas or spaces. openid is always added; email is needed." },
  display_name: { label: "Name on the button", hint: "The button says \"Sign in with\" and this name. Empty: single sign-on." },
  groups_claim: { label: "Groups claim", hint: "Where the identity provider lists a person's groups, often groups. Needed for the group lists below." },
  allowed_groups: { label: "Allowed groups", hint: "Separated by commas. Only people in one of them may sign in or create an account. Empty: anyone your identity provider signs in." },
  admin_groups: { label: "Administrator groups", hint: "Separated by commas. People in one of them become administrators at each sign-in, the others regular users. Empty: single sign-on doesn't change who is an administrator." },
};

export function AdminSso() {
  const [view, setView] = useState<sso.SsoAdminView | null>(null);
  const [form, setForm] = useState<sso.SsoForm | null>(null);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [test, setTest] = useState<sso.SsoTest | null>(null);
  const [copied, setCopied] = useState("");
  const tester = useAction();
  const step = useStep();
  const adopt = (v: sso.SsoAdminView) => { setView(v); setForm(sso.formOf(v)); };
  useEffect(() => { sso.adminGet().then(adopt, (e) => setLoadError(e instanceof Error ? e.message : "Couldn't load the settings.")); }, []);
  if (loadError) return <section class="panel"><ErrorLine text={loadError} /></section>;
  if (!view || !form) return <section class="panel"><Loading inline label="Loading…" /></section>;
  const set = <K extends keyof sso.SsoForm>(k: K, v: sso.SsoForm[K]) => { setSaved(false); setForm({ ...form, [k]: v }); };
  const locked = (f: string) => !!view.locked[f as sso.SsoField];
  const onServer = (f: string) => `Set on the server (${sso.envName(f)}).`;
  const warn = sso.warnings(view, form);
  const text = (f: Text) => (
    <Field key={f} label={LABELS[f].label} id={`sso-${f}`} value={form[f]} onInput={(v) => set(f, v)} required={false} autocomplete="off"
      readOnly={locked(f)} hint={locked(f) ? onServer(f) : LABELS[f].hint} />
  );
  const check = (f: "enabled" | "signup" | "second_step", label: string, hint?: string) => (
    <div key={f}>
      <label class="check"><input type="checkbox" checked={form[f]} disabled={locked(f)} onChange={(e) => set(f, (e.target as HTMLInputElement).checked)} /> {label}</label>
      {(locked(f) || hint) && <p class="hint">{locked(f) ? onServer(f) : hint}</p>}
    </div>
  );
  const copy = (u: string) => copySecret(u).then(() => { setCopied(u); setTimeout(() => setCopied(""), 2000); }, () => {});
  const status = view.active ? "On" : view.settings.enabled ? "On, but not working" : "Off";
  return (
    <section class="panel" aria-labelledby="sso-h">
      <h2 id="sso-h" class="sr"><Icon name="key" />Sign-in with SSO</h2>
      <p>People sign in through your identity provider. Their own password still unlocks their photos: the identity provider and this server can never open them.</p>
      <dl class="facts inline">
        <dt>Status</dt><dd class={view.settings.enabled && !view.active ? "bad" : undefined}>{status}</dd>
        <dt>Linked accounts</dt><dd>{view.linked_accounts}</dd>
      </dl>
      {view.problem && <p class="warning small" role="alert">{view.problem}</p>}

      <h3 class="subhead">Redirect address{view.redirect_uris.length === 1 ? "" : "es"} to register at your identity provider</h3>
      {view.redirect_uris.map((u) => (
        <div class="linkbox" key={u}>
          <input readOnly value={u} aria-label="Redirect address" onFocus={(e) => (e.target as HTMLInputElement).select()} />
          <button type="button" class="btn secondary" onClick={() => copy(u)}><Icon name={copied === u ? "check" : "copy"} size={18} />{copied === u ? "Copied" : "Copy"}</button>
        </div>
      ))}
      <form class="ssoform" onSubmit={(e) => { e.preventDefault(); setSaved(false); setSaving(true); }}>
        <div class="subhead withbtn"><h3>Identity provider</h3>
          <button type="button" class="btn secondary" disabled={tester.busy} onClick={() => tester.run(async () => { setTest(null); setTest(await sso.adminTest(form.issuer)); })}>{tester.busy ? "Testing…" : "Test connection"}</button>
        </div>
        {check("enabled", "Turn on single sign-on")}
        <ErrorLine text={tester.error} />
        {test && (test.ok ? (
          <div role="status">
            <p class="ok">The identity provider answers. This tests the address only: a sign-in shows whether the client works.</p>
            <dl class="facts">
              <dt>Issuer</dt><dd>{test.issuer}</dd>
              <dt>Sign-in</dt><dd>{test.authorization_endpoint}</dd>
              <dt>Token</dt><dd>{test.token_endpoint}</dd>
              {test.userinfo_endpoint && <><dt>User info</dt><dd>{test.userinfo_endpoint}</dd></>}
            </dl>
            {test.warning && <p class="warning small">{test.warning}</p>}
          </div>
        ) : <p class="error" role="alert">{test.error || "The identity provider didn't answer."}</p>)}
        <div class="formgrid">
          {text("issuer")}
          {text("client_id")}
        {view.locked.client_secret ? (
          <div class="field"><p><strong>Client secret</strong></p><p class="hint">A secret is set on the server ({sso.envName("client_secret")}).</p></div>
        ) : (
          <>
            <Field label="Client secret" id="sso-secret" type="password" value={form.client_secret} onInput={(v) => set("client_secret", v)} required={false} autocomplete="new-password"
              readOnly={form.clear_secret} hint={view.secret_set ? "A secret is set. Leave this empty to keep it." : "No secret set. Leave empty for a client without one."} />
            {view.secret_set && <label class="check"><input type="checkbox" checked={form.clear_secret} onChange={(e) => { const on = (e.target as HTMLInputElement).checked; setSaved(false); setForm({ ...form, clear_secret: on, client_secret: on ? "" : form.client_secret }); }} /> Remove the secret</label>}
          </>
        )}
        {text("scopes")}
        {text("display_name")}
        </div>

        <h3 class="subhead">Who may sign in</h3>
        <div class="formgrid three">
        {text("groups_claim")}
        {text("allowed_groups")}
        {text("admin_groups")}
        </div>
        {check("signup", "People without an account can create one")}
        {warn.openSignup && <p class="warning" role="alert"><strong>Anyone who can sign in at your identity provider can create an account here.</strong> Add allowed groups to limit who can.</p>}

        <h3 class="subhead">How people sign in</h3>
        <div class="formgrid">
        <div class="field">
          <label for="sso-mode">Mode</label>
          <select id="sso-mode" value={form.mode} disabled={locked("mode")} onChange={(e) => set("mode", (e.target as HTMLSelectElement).value)}>
            <option value="optional">Optional: password or single sign-on</option>
            <option value="required">Required for linked accounts</option>
          </select>
          {locked("mode") && <p class="hint">{onServer("mode")}</p>}
        </div>
        </div>
        {warn.required && <p class="warning small">People linked to single sign-on can't sign in with their password alone any more; accounts without a link (and the server console, <code>cipherfilm sso-unlink EMAIL</code>) are the way back in.</p>}
        {check("second_step", "Single sign-on counts as the second step")}
        {warn.secondStep && <p class="warning small">Your identity provider's sign-in counts as the second step: people with two-step sign-in won't be asked for their code or passkey after it. Only if your identity provider itself asks for a second step.</p>}

        {saved && <p class="ok" role="status">Saved.</p>}
        {!saving && <div class="row"><button type="submit" class="btn">Save…</button></div>}
      </form>
      {saving && (
        <ProofForm intro="Confirm with your password: these settings decide who can create accounts here, administrators too." submit="Save settings" second={step.on} passkey={step.passkey}
          onSubmit={async (p) => {
            let v: sso.SsoAdminView;
            try { v = await sso.adminPut(sso.putBody(view, form), p); } catch (e) { throw sso.saveProblem(e); }
            adopt(v); setTest(null); setSaving(false); setSaved(true);
          }}
          onCancel={() => setSaving(false)} />
      )}
    </section>
  );
}
