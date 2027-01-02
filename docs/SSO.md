# Single sign-on (OpenID Connect)

Cipherfilm can let people sign in through your identity provider (IdP): Keycloak, Authentik, Authelia, Zitadel,
Kanidm, Pocket ID, Microsoft Entra ID, Google Workspace, Okta or anything else that speaks OpenID Connect. It works the
way Vaultwarden's SSO does:

- **The IdP says who someone is** and, through its groups, who may use this server and who may create an account.
- **The person's own password still unlocks their library.** After the IdP, the app asks for the Cipherfilm password,
  as at any sign-in. The IdP never sees it, and neither the IdP nor the server can ever decrypt a photo
  ([THREAT_MODEL.md](THREAT_MODEL.md#single-sign-on-what-the-identity-provider-can-and-cant-do)).

In the apps the button reads "Sign in with *display name*" (you choose the name; "single sign-on" by default).

## How it works

1. "Sign in with …" sends the browser to the IdP (authorization code flow with PKCE S256, a state and a nonce, all
   bound to that browser by a short-lived, single-use, HttpOnly cookie).
2. The IdP sends the browser back to `https://<your server>/api/auth/sso/callback`. The server exchanges the code,
   verifies the ID token (signature against the IdP's published keys, refetched when the IdP rotates them; issuer,
   audience, authorized party, expiry, issue time, nonce) and checks the groups.
3. Then, depending on who it is:
   - **linked account** (signed in through SSO before): the app asks for the password, which signs in and unlocks.
   - **an account with the same e-mail exists but isn't linked**: its password, and its second step if it has
     two-step sign-in, link it once. An IdP that merely claims someone's e-mail address can't take over an account:
     accounts are linked by the IdP's (issuer, subject), never by e-mail alone.
   - **no account**, sign-up on, e-mail verified by the IdP: the person chooses a password and gets their recovery key,
     exactly as with an invite. Their storage limit is the default for new people.
4. Two-step sign-in (authenticator app or passkeys) still applies after SSO, unless you let the IdP's sign-in count as
   the second step (below).

The Android app does the IdP's part in the phone's browser and gets back to the app with a one-time code that only
counts together with a secret the app made for that one request and kept in memory. Before the browser goes back to the app, the
server's page shows the account's e-mail and asks whether to continue in the app: continue only if you just started
signing in from the Cipherfilm app on that phone; Cancel ends the sign-in. Then the password unlocks as
usual (the fingerprint unlock works as always once the app is signed in). Creating an account through SSO is done once
in the browser; the app then signs in.

## Setting it up

### 1. At your identity provider

Create an OpenID Connect client (often called "application" or "relying party"):

- **Type:** confidential client (with a client secret), authorization code flow. PKCE (S256) is always used; you can
  require it at the IdP.
- **Redirect URI:** exactly `https://photos.example.com/api/auth/sso/callback` for each name in `PUBLIC_HOSTS`, with the
  port when it isn't 443 (`https://photos.example.com:8443/api/auth/sso/callback`). Admin › Sign-in with SSO lists
  them to copy.
- **Scopes:** `openid email profile` (the default). Add the scope your IdP needs for a groups claim if it has one
  (often `groups`).
- **Claims:** `email` and `email_verified` (needed for linking by e-mail and for sign-up), and a claim with the
  person's groups if you use groups. They may be in the ID token or come from the user info endpoint; Cipherfilm reads
  both.
- The **issuer** is the address whose `/.well-known/openid-configuration` the IdP publishes, for example
  `https://id.example.org/realms/photos` (Keycloak), `https://auth.example.org/application/o/cipherfilm/` (Authentik,
  with the trailing slash), `https://login.microsoftonline.com/<tenant id>/v2.0` (Entra ID),
  `https://accounts.google.com` (Google). Use it exactly as the IdP writes it.

Notes for some IdPs:

- **Keycloak:** add a "Group Membership" mapper (claim name `groups`, "Full group path" off) to the client's
  dedicated scope; or use roles with the groups claim `realm_access.roles` (dots read nested claims).
- **Authentik / Authelia / Zitadel / Pocket ID:** their `groups` claim works as it is; in Zitadel, roles come as
  `urn:zitadel:iam:org:project:roles` (an object; use groups instead).
- **Entra ID:** turn on "groups" in the token configuration; it sends group object IDs, so list those IDs as groups.
  Entra ID sends no `email_verified`: linking by e-mail and sign-up then don't work; link accounts from Account
  instead (below).
- **Google:** has no groups claim; leave the allowed groups empty and keep sign-up off, or invite people as usual and let
  them link.

### 2. In Cipherfilm

Either in **Admin › Sign-in with SSO** (the web app), or with environment variables in `.env` (passed on by
`compose.yaml`). A setting made in the environment wins and shows as locked in Admin. Changing the settings in Admin
asks for your password (and second step): whoever changes them could point Cipherfilm at an IdP of their own.

| Setting | Variable | Default | Meaning |
|---|---|---|---|
| On | `SSO_ENABLED` | off | `1` or `0` |
| Issuer | `SSO_ISSUER` | — | the IdP's issuer address, `https://` only |
| Client ID | `SSO_CLIENT_ID` | — | as made at the IdP |
| Client secret | `SSO_CLIENT_SECRET` or `SSO_CLIENT_SECRET_FILE` | — | write-only in Admin: never shown again, stored encrypted with the server's own key. `_FILE` reads it from a file (a Docker secret) |
| Scopes | `SSO_SCOPES` | `openid email profile` | space- or comma-separated; `openid` is always added |
| Display name | `SSO_DISPLAY_NAME` | `single sign-on` | the button says "Sign in with …"; up to 40 characters |
| Groups claim | `SSO_GROUPS_CLAIM` | `groups` | the claim with the groups (a list or one string); dots for nested claims |
| Allowed groups | `SSO_ALLOWED_GROUPS` | empty | comma-separated; only members may sign in through SSO and sign up. **Empty: anyone your IdP signs in** (Admin warns when sign-up is on) |
| Admin groups | `SSO_ADMIN_GROUPS` | empty | comma-separated; members become administrators (below) |
| Sign-up | `SSO_SIGNUP` | off | `1`: people in the allowed groups with a verified e-mail create their own account, without an invite |
| Mode | `SSO_MODE` | `optional` | `optional` or `required` (below) |
| SSO is the second step | `SSO_SECOND_STEP` | off | `1`: below |
| Allow http (testing) | `SSO_ALLOW_HTTP` | off | environment only. `1` allows an `http://` issuer on `localhost`, a loopback address or a name without a dot (a container on the same Docker network). For tests; never for real use |

**Test connection** in Admin fetches the IdP's discovery document and says whether the issuer answers, names itself
the same, and supports PKCE. It doesn't check the client ID or secret; a sign-in does.

Turn SSO on, then sign in through it once yourself: your account (same e-mail) is linked with your password.

### Optional or required

- **Optional:** password sign-in and SSO both work.
- **Required:** an account linked to SSO signs in only through the IdP (its password still unlocks it, so it is asked
  for after the IdP). Its password alone, and a sign-in passkey alone, get "This account signs in with …". Accounts
  without a link sign in with the password as before. People can't remove their own link in this mode.

Connecting a phone with a QR code from a signed-in browser (Account › Connect a phone) still works in both modes: the
signed-in device vouches for the phone.

### Who is an administrator

With admin groups set, an account in one of them becomes an administrator when it signs up and at every SSO sign-in;
an administrator who is no longer in one becomes a regular user again (with the default storage limit), at the next
SSO sign-in. The last active administrator is never demoted. An administrator who signs in with the password only is
not changed. The activity log shows each change with "single sign-on" as who made it. Leave admin groups empty to
manage roles only in Admin.

### SSO as the second step

By default, people with two-step sign-in give their code or passkey after the IdP too. With "SSO counts as the second
step" they don't, after an SSO sign-in (linking an account by its e-mail still asks for its own second step, always).

- **Pro:** one second step instead of two, when your IdP already asks for one (an authenticator, a passkey, a
  hardware key).
- **Con:** the account is then only as safe as the IdP's sign-in plus the Cipherfilm password. If the IdP signs
  someone in with a password alone, or is compromised, the Cipherfilm second step no longer stops someone who also has
  the password. Turn it on only when your IdP enforces a strong second step for everyone in the allowed groups.

## Groups, and people who leave

The groups are checked at every SSO sign-in. Someone no longer in the allowed groups is refused (in the activity log as
"single sign-on refused (groups)", under the account it refused; an identity-provider account linked to no account
is logged under one fixed name, with its e-mail only when the provider says it is verified, so a made-up e-mail can't
crowd out a real account's entries):

- **Required mode:** that refused attempt also signs out all their devices (as if from another device: the devices
  delete what they keep of the library). Their password alone doesn't sign in either.
- **Optional mode:** only the SSO sign-in is refused; the password still signs in.

Devices that are already signed in are not asked again until such an attempt: a session lasts while it is used
(30 days unused by default). When someone leaves, also disable their account or sign out their devices in Admin › Users
(or `cipherfilm disable-user` / `sign-out` on the server), as without SSO.

## Linking and unlinking

- **First SSO sign-in with the same e-mail:** linked with that account's password (and second step).
- **Account › Single sign-on › Link** (web): links the signed-in account with the password (and second step), also to
  an IdP account with another e-mail address.
- **Account › Remove link** (web, Android): with the password; not in required mode.
- **Admin › Users › Remove single sign-on link**, or `cipherfilm sso-unlink EMAIL` on the server.

One IdP account is linked to at most one Cipherfilm account, and one Cipherfilm account to one IdP account. When you
switch to another IdP (another issuer), the old links no longer count; people link again at their first sign-in.

## Break glass

When the IdP is down or misconfigured:

- Accounts **without** a link always sign in with their password. Keep one administrator account unlinked for this.
- `cipherfilm sso-unlink EMAIL` (server console, [SERVER-COMMANDS.md](SERVER-COMMANDS.md)) lets one account sign in with
  its password again.
- `cipherfilm sso-off` turns SSO off as Admin set it (when `SSO_ENABLED` is set in `.env`, set it to `0` there and
  restart): everyone signs in with their password.

The password and the recovery key work as always: "Forgot password" on the sign-in page resets the password with the
recovery key, also for a linked account (which then signs in through the IdP with the new password).

## Security notes

- Only the authorization code flow with PKCE (S256); state, nonce and the PKCE verifier stay on the server, bound to
  the browser by an HttpOnly, Secure cookie for 10 minutes, single use. The callback address is exact.
- The ID token is verified by [go-oidc](https://github.com/coreos/go-oidc) against the IdP's JWKS (keys refetched on
  rotation) for issuer, audience and expiry; Cipherfilm checks the nonce, the authorized party (`azp`) and that it was
  issued within the last 10 minutes (2 minutes clock skew).
- Requests to the IdP have a 10-second timeout, at most 1 MB per answer, and follow no redirects. Only `https://`
  issuers (http only for tests, behind `SSO_ALLOW_HTTP`).
- Starting a round trip and coming back are limited to 60 per source address per 15 minutes; claiming a result and
  signing up like the other sign-in routes; the password step after SSO is the normal sign-in with all its limits.
  The server holds at most 10,000 open round trips and 10,000 results, of which one source (an address; an IPv6
  address counts by its /48) holds at most 20 of each and one account of the IdP at most 3 results, a newer one
  replacing its oldest; when a store is full, a new one takes the place of the oldest of the source that holds the
  most. So many addresses, or one IdP account from many, can't keep other people from signing in with SSO.
- A result (who may sign in, whether as an administrator) is decided when the IdP sends the browser back, and is used
  only while the settings it was decided under are in force: changing them in Admin (allowed or admin groups, sign-up,
  the mode, the second step) ends the round trips under way, and so does removing or changing the account's link.
- A sign-in where the IdP's sign-in counted as the second step doesn't raise the password hash's settings for an
  account with two-step sign-in on: that stores a new proof of the password, which needs the account's own second
  step (as a password change does); the next sign-in with it does it.
- A restore from a backup (docs/SELF-HOSTING.md) keeps the links and the SSO settings as they were before it: a link
  removed since stays removed, settings narrowed since stay narrowed.
- The strict Content Security Policy stays as it is: the browser is only navigated to the IdP, nothing is fetched
  from it in the page.
- No token, code or secret is logged. The activity log records SSO sign-ins, sign-ups, links, unlinks, refusals because
  of groups and settings changes (who, when, never a token).
