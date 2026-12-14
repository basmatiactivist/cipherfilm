// Two-step sign-in (server/twofactor.go), the account's signed-in devices and the notices the server keeps for them
// (server/notices.go). Unlocking a Mac that is already signed in never asks for a code: it never asks the server.
import Foundation

/** How a sign-in went: done, or the password was right and the account wants a code first. */
public enum SignIn: Sendable {
  case done(Me, Data)
  case code(CodeStep)
}

/** A sign-in waiting for its code. It holds the key the password made (to open the account's master key once the
 *  server answers with it) in memory only, until the code step finishes or is abandoned; then it is zeroed. */
public final class CodeStep: @unchecked Sendable {
  public let email: String
  let pending: String
  public let expires: Date
  /** what the account has: an authenticator app (also when an older server doesn't say), a passkey for this server */
  public let totp: Bool
  public let passkey: Bool
  private let lock = NSLock()
  private var kek: Data?

  static let expiredError = APIError(status: 401, message: "This sign-in expired. Sign in again with your password.", code: "two_factor_expired")

  /** A step from the password answer, or nil when the answer is anything but "two_factor_required". */
  init?(_ e: APIError, email: String, kek: Data, now: Date = Date()) {
    guard e.code == "two_factor_required", let p = e.pending, !p.isEmpty else { return nil }
    self.email = email
    self.pending = p
    self.kek = Data(kek) // a copy: the caller zeroes its own
    self.expires = now.addingTimeInterval(300)
    self.totp = e.totp ?? (e.passkey == nil)
    self.passkey = e.passkey ?? false
  }

  var key: Data? { lock.withLock { kek } }
  public var abandoned: Bool { key == nil }

  /** Forgets the key (start over, expired, or the sign-in finished). */
  public func abandon() {
    lock.withLock {
      // in place: a `var k = kek` copy would make memzero zero a fresh copy and leave the key's own bytes as they were
      if kek != nil { Sodium.memzero(&kek!) }
      kek = nil
    }
  }

  deinit { abandon() }
}

public enum TwoFactor {
  static let wrongCode = "That code isn't right. Check the time on your phone, or use a recovery code."

  /** A code as typed: spaces and dashes out. Recovery codes keep their letters (the server reads them in any case). */
  public static func clean(_ code: String) -> String {
    code.filter { !$0.isWhitespace && $0 != "-" }
  }

  /** Whether what was typed has the shape of a code: six digits, or (recovery) sixteen letters and digits. */
  public static func ready(_ code: String, recovery: Bool) -> Bool {
    let c = clean(code)
    if recovery { return c.count == 16 && c.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) } }
    return c.count == 6 && c.allSatisfy { $0.isASCII && $0.isNumber }
  }

  /** The secret in groups of four, for typing into an authenticator by hand. */
  public static func grouped(_ secret: String) -> String {
    stride(from: 0, to: secret.count, by: 4).map { i in
      let a = secret.index(secret.startIndex, offsetBy: i)
      return String(secret[a..<secret.index(a, offsetBy: min(4, secret.count - i))])
    }.joined(separator: " ")
  }

  public struct Status: Decodable, Sendable, Equatable {
    public let enabled: Bool
    public let recovery_codes_left: Int
    /** false for the public demo login */
    public let available: Bool
    /** what the account has (an older server leaves them out: then "enabled" means the app) */
    public let totp: Bool?
    public let passkeys: Int?
    public var hasApp: Bool { totp ?? enabled }
  }

  public struct Setup: Decodable, Sendable, Equatable {
    public let secret: String
    /** otpauth://totp/…: what the QR code holds */
    public let uri: String
    /** The address to open in an authenticator app: only an otpauth://totp/ one (a server that isn't honest could send
     *  any other scheme or a web page, which NSWorkspace would open with the app registered for it). */
    public var totpURL: URL? {
      guard uri.prefix(15).lowercased() == "otpauth://totp/", let u = URL(string: uri), u.scheme?.lowercased() == "otpauth" else { return nil }
      return u
    }
  }

  struct Codes: Decodable { let recovery_codes: [String]? }

  /** The second step a change needs while two-step sign-in is on: a code (app or recovery), or a passkey's answer. */
  public enum Second: Sendable {
    case none
    case code(String)
    case passkey(Data)

    func body(_ proof: String) throws -> [String: Any] {
      switch self {
      case .none: return ["current_auth": proof]
      case .code(let c): return ["current_auth": proof, "code": TwoFactor.clean(c)]
      case .passkey(let d):
        guard let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { throw Passkeys.noAnswer }
        return ["current_auth": proof, "passkey": obj]
      }
    }
  }

  public static func status(api: API) async throws -> Status { try await api.get(Status.self, "/api/me/2fa") }

  /** A new secret to show (not on until a code from it is confirmed). While a passkey has two-step sign-in on, adding
   *  the app needs a second step too. */
  public static func setup(api: API, me: Me, password: String, second: Second = .none) async throws -> Setup {
    let proof = try Account.proof(me: me, password: password)
    return try JSONDecoder().decode(Setup.self, from: try await friendly { try await api.json("POST", "/api/me/2fa/setup", body: try second.body(proof)) })
  }

  /** Turns the app on with a code from the new secret; returns the ten recovery codes, shown only now, or nil when a
   *  passkey had two-step sign-in on already (the codes stay as they were). */
  public static func enable(api: API, code: String) async throws -> [String]? {
    try JSONDecoder().decode(Codes.self, from: try await friendly { try await api.json("POST", "/api/me/2fa/enable", body: ["code": clean(code)]) }).recovery_codes
  }

  public static func disable(api: API, me: Me, password: String, second: Second) async throws {
    let proof = try Account.proof(me: me, password: password)
    _ = try await friendly { try await api.json("POST", "/api/me/2fa/disable", body: try second.body(proof)) }
  }

  /** Removes the authenticator app; the passkeys stay. */
  public static func removeApp(api: API, me: Me, password: String, second: Second) async throws {
    let proof = try Account.proof(me: me, password: password)
    _ = try await friendly { try await api.json("POST", "/api/me/2fa/totp/remove", body: try second.body(proof)) }
  }

  /** New recovery codes; the old ones stop working. */
  public static func newCodes(api: API, me: Me, password: String, second: Second) async throws -> [String] {
    let proof = try Account.proof(me: me, password: password)
    return try JSONDecoder().decode(Codes.self, from: try await friendly { try await api.json("POST", "/api/me/2fa/recovery-codes", body: try second.body(proof)) }).recovery_codes ?? []
  }

  static let secondStepNeeded = "Two-step sign-in is on for your account: this also needs a code from your authenticator app, a recovery code or a passkey."

  /** The server asked for a second step this change was sent without (two-step sign-in was turned on elsewhere). */
  public static func needsSecondStep(_ e: Error) -> Bool { (e as? APIError)?.code == "second_step_required" }

  static func friendly(_ f: () async throws -> Data) async throws -> Data {
    do { return try await f() } catch let e as APIError where e.code == "second_step_required" {
      throw APIError(status: e.status, message: secondStepNeeded, code: e.code)
    } catch let e as APIError where e.code == "wrong_code" {
      throw APIError(status: e.status, message: wrongCode, code: e.code)
    } catch let e as APIError where e.code == "wrong_passkey" {
      throw APIError(status: e.status, message: Passkeys.wrongPasskey, code: e.code)
    }
  }
}

/** Passkeys as the second step (server/passkeys.go). A Mac app can use passkeys only of the web names it was built for
 *  (Associated Domains, fixed when Apple signs the app), which can't list every self-hosted server; so the app hands
 *  the ceremony to the browser: it opens the server's own /passkey page in a sign-in window (ASWebAuthenticationSession)
 *  with the options in the address's fragment, the browser asks for the passkey on the server's real address, and the
 *  page hands the answer back to cipherfilm-mac://, which only that waiting window receives. */
public enum Passkeys {
  public static let scheme = "cipherfilm-mac"
  static let wrongPasskey = "That passkey wasn't accepted. Try again, or use a code."
  static let noAnswer = APIError(status: -1, message: "No passkey was used. Try again, or use a code instead.")

  public struct Item: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let rp_id: String
    public let here: Bool
    public let created_at: Int64
    public let last_used_at: Int64
  }

  public static func list(api: API) async throws -> [Item] {
    struct L: Decodable { let passkeys: [Item] }
    return try await api.get(L.self, "/api/me/passkeys").passkeys
  }

  /** The "options" of a challenge answer, as JSON. */
  static func options(_ answer: Data) throws -> Data {
    guard let obj = try? JSONSerialization.jsonObject(with: answer) as? [String: Any], let o = obj["options"] as? [String: Any] else {
      throw APIError(status: -1, message: "The server sent no passkey challenge.")
    }
    return try JSONSerialization.data(withJSONObject: o)
  }

  /** The signed-in session's own challenge, for a change that needs a second step. */
  public static func proofChallenge(api: API) async throws -> Data {
    try options(try await api.json("POST", "/api/me/2fa/passkey", body: [String: Any]()))
  }

  /** Starts adding a passkey (checks the password and, while two-step sign-in is on, the second step): the options. */
  public static func beginAdd(api: API, me: Me, password: String, second: TwoFactor.Second) async throws -> Data {
    let proof = try Account.proof(me: me, password: password)
    return try options(try await TwoFactor.friendly { try await api.json("POST", "/api/me/passkeys/register/begin", body: try second.body(proof)) })
  }

  /** Stores the new passkey; returns the recovery codes when it is the account's first second step. */
  public static func finishAdd(api: API, name: String, credential: Data) async throws -> [String]? {
    guard let obj = try? JSONSerialization.jsonObject(with: credential) as? [String: Any] else { throw noAnswer }
    return try JSONDecoder().decode(TwoFactor.Codes.self, from: try await api.json("POST", "/api/me/passkeys/register/finish", body: ["name": name, "credential": obj])).recovery_codes
  }

  public static func remove(api: API, me: Me, password: String, second: TwoFactor.Second, id: String) async throws {
    guard ServerId.valid(id) else { throw APIError(status: -1, message: "That passkey can't be removed from here.") }
    let proof = try Account.proof(me: me, password: password)
    _ = try await TwoFactor.friendly { try await api.json("DELETE", "/api/me/passkeys/\(id)", body: try second.body(proof)) }
  }

  /** The address of the server's /passkey page with what to do ("get" or "create") and the options in the fragment,
   *  which the browser never sends to the server. */
  public static func handoffURL(server: URL, op: String, options: Data, unlockKey: Data? = nil) throws -> URL {
    guard op == "get" || op == "create", let o = try? JSONSerialization.jsonObject(with: options) else { throw noAnswer }
    var h: [String: Any] = ["op": op, "options": o]
    // a sign-in passkey: the one-time public key the page seals the passkey's secret to
    if let unlockKey { guard op == "get", unlockKey.count == 32 else { throw noAnswer }; h["pk"] = b64url(unlockKey) }
    let frag = b64url(try JSONSerialization.data(withJSONObject: h))
    guard var c = URLComponents(url: server, resolvingAgainstBaseURL: false), c.scheme == "https" else {
      throw APIError(status: -1, message: "Passkeys need the server's https address.")
    }
    c.path = "/passkey"; c.query = nil; c.fragment = nil
    guard let u = c.url, let out = URL(string: u.absoluteString + "#" + frag) else { throw noAnswer }
    return out
  }

  /** The passkey's answer (JSON) from the page's return address, or why there is none. */
  public static func answer(from callback: URL) throws -> Data {
    guard callback.scheme == scheme, callback.host == "passkey", let frag = callback.fragment, !frag.isEmpty else { throw noAnswer }
    if frag.hasPrefix("error=") { throw noAnswer }
    guard let d = unb64url(frag), (try? JSONSerialization.jsonObject(with: d)) is [String: Any] else { throw noAnswer }
    return d
  }

  /** The answer, accepted only when the browser made it for this server and this request: its client data names the
   *  configured server's own https address, the step asked for, and the challenge in the options. The /passkey page is
   *  the server's own, so a server could send the browser on to another server's page; that answer is refused here. */
  public static func answer(from callback: URL, server: URL, op: String, options: Data) throws -> Data {
    let d = try answer(from: callback)
    guard let a = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let r = a["response"] as? [String: Any],
          let cd = (r["clientDataJSON"] as? String).flatMap(unb64url),
          let c = try? JSONSerialization.jsonObject(with: cd) as? [String: Any],
          let o = try? JSONSerialization.jsonObject(with: options) as? [String: Any],
          let want = (o["challenge"] as? String).flatMap(unb64url), !want.isEmpty,
          let got = (c["challenge"] as? String).flatMap(unb64url),
          let origin = c["origin"] as? String, let mine = Self.origin(server) else { throw noAnswer }
    guard c["type"] as? String == (op == "create" ? "webauthn.create" : "webauthn.get"), got == want,
          origin.lowercased() == mine, c["crossOrigin"] as? Bool != true else {
      throw APIError(status: -1, message: "The passkey answer wasn't made for this server. Nothing was sent.")
    }
    return d
  }

  // ---- sign-in passkeys: signing in and unlocking without the password (server/signinpasskeys.go, docs/CRYPTO.md §5) ----

  public static let noSecret = "This passkey can't sign in on its own: the password manager or device it's in can't give it the secret it needs. Use another one, like this Mac's own, or a newer password manager."

  /** Takes the passkey's sealed secret off the page's answer and opens it with this request's one-time key: the answer
   *  without it (what goes to the server) and the secret (nil: the provider has none). The caller zeroes the secret. */
  public static func splitSecret(_ answer: Data, pair: (pk: Data, sk: Data)) throws -> (answer: Data, secret: Data?) {
    guard var a = try? JSONSerialization.jsonObject(with: answer) as? [String: Any] else { throw noAnswer }
    let sealed = (a.removeValue(forKey: "sealed_prf") as? String).flatMap(unb64url)
    a["clientExtensionResults"] = [String: Any]()
    let out = try JSONSerialization.data(withJSONObject: a)
    guard let sealed, let secret = try? Sodium.boxSealOpen(sealed, pk: pair.pk, sk: pair.sk), secret.count == 32 else { return (out, nil) }
    return (out, secret)
  }

  public struct Copy: Decodable, Sendable { public let wrapped_master_prf: String; public let cred_id: String }

  /** A sign-in with a passkey alone: its challenge (any sign-in passkey of this name answers) and the token it belongs to. */
  public static func signInChallenge(api: API) async throws -> (options: Data, token: String) {
    let d = try await api.json("POST", "/api/auth/passkey/begin", body: [String: Any]())
    guard let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let token = obj["token"] as? String else { throw noAnswer }
    return (try options(d), token)
  }

  /** Sends the answer; a sign-in passkey starts a session, and the master key is opened here with its secret. */
  public static func signIn(api: API, token: String, answer: Data, secret: Data) async throws -> (Me, Data) {
    guard let cred = try? JSONSerialization.jsonObject(with: answer) else { throw noAnswer }
    let body: Data
    do {
      body = try await api.json("POST", "/api/auth/passkey", body: ["token": token, "credential": cred])
    } catch let e as APIError {
      throw problem(e)
    }
    let me = try JSONDecoder().decode(Me.self, from: body)
    let copy = try JSONDecoder().decode(Copy.self, from: body)
    api.csrf = me.csrf
    do {
      var master = try Crypto.unlockWithPasskey(email: me.user.email, credId: copy.cred_id, prf: secret, wrapped: copy.wrapped_master_prf)
      do {
        var pair = try Crypto.accountKeyPair(wrappedPrivkey: B64.decode(me.wrapped_privkey), masterKey: master, email: me.user.email)
        Sodium.memzero(&pair.sk)
      } catch {
        Sodium.memzero(&master)
        throw error
      }
      return (me, master)
    } catch {
      _ = try? await api.json("POST", "/api/auth/logout") // a session this Mac can't use
      throw APIError(status: -1, message: "This passkey's copy of your key couldn't be opened. Sign in with your password.")
    }
  }

  static let noUnlock = "This passkey is for two-step sign-in only. Sign in with your password, or add a passkey in Settings › Security, Sign In with Passkey."

  static func problem(_ e: APIError) -> APIError {
    switch e.code {
    case "passkey_no_unlock": return APIError(status: e.status, message: noUnlock, code: e.code)
    case "wrong_passkey": return APIError(status: e.status, message: "That passkey wasn't accepted. Try again, or sign in with your password.", code: e.code)
    case "passkey_expired": return APIError(status: e.status, message: "That took too long. Try again.", code: e.code)
    default: return e
    }
  }

  /** "https://host" or "https://host:port", as a browser writes a page's origin into a passkey's client data. */
  static func origin(_ server: URL) -> String? {
    guard server.scheme?.lowercased() == "https", let h = server.host?.lowercased(), !h.isEmpty else { return nil }
    let host = h.contains(":") && !h.hasPrefix("[") ? "[\(h)]" : h
    if let p = server.port, p != 443 { return "https://\(host):\(p)" }
    return "https://\(host)"
  }

  static func b64url(_ d: Data) -> String {
    d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
  }

  static func unb64url(_ s: String) -> Data? {
    var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    while t.count % 4 != 0 { t += "=" }
    return Data(base64Encoded: t)
  }
}

/** Sign-in passkeys (server/signinpasskeys.go): a list of their own, apart from the two-step passkeys. One signs in and
 *  unlocks without the password (its PRF secret opens a copy of the master key made here); it never counts as a second
 *  step, and a two-step passkey never signs in alone. Made and used in the browser (Passkeys.handoffURL). */
public enum SigninPasskeys {
  public struct Item: Decodable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let rp_id: String
    public let here: Bool
    public let created_at: Int64
    public let last_used_at: Int64
  }

  public struct List: Decodable, Sendable, Equatable {
    public let passkeys: [Item]
    /** false for the public demo login, or a server reached by an address passkeys can't use */
    public let available: Bool
    public let max: Int
  }

  /** What `check` gives: the options only the new passkey answers (with the PRF request), and its credential id. */
  public struct Check: Sendable, Equatable {
    public let options: Data
    public let credId: String
  }

  /** The PRF salt version this app knows (Crypto.prfSalt). */
  static let saltVersion = 1

  public static func list(api: API) async throws -> List { try await api.get(List.self, "/api/me/signin-passkeys") }

  /** Starts adding one: checks the password and, while two-step sign-in is on, the second step; the creation options. */
  public static func begin(api: API, me: Me, password: String, second: TwoFactor.Second) async throws -> Data {
    let proof = try Account.proof(me: me, password: password)
    return try Passkeys.options(try await TwoFactor.friendly { try await api.json("POST", "/api/me/signin-passkeys/begin", body: try second.body(proof)) })
  }

  /** The new passkey's answer without any extension results (nothing of a secret goes to the server). */
  static func bare(_ answer: Data) throws -> [String: Any] {
    guard var a = try? JSONSerialization.jsonObject(with: answer) as? [String: Any] else { throw Passkeys.noAnswer }
    a.removeValue(forKey: "sealed_prf")
    a["clientExtensionResults"] = [String: Any]()
    return a
  }

  /** Sends the new passkey (nothing is stored yet); the challenge only it answers. */
  public static func check(api: API, name: String, credential: Data) async throws -> Check {
    let cred = try bare(credential)
    let d: Data
    do {
      d = try await api.json("POST", "/api/me/signin-passkeys/check", body: ["credential": cred, "name": name])
    } catch let e as APIError { throw Passkeys.problem(e) }
    return try parseCheck(d)
  }

  static func parseCheck(_ d: Data) throws -> Check {
    guard let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any], let id = obj["cred_id"] as? String,
          let raw = Passkeys.unb64url(id), !raw.isEmpty else { throw Passkeys.noAnswer }
    if let v = obj["salt_v"] as? Int, v != saltVersion {
      throw APIError(status: -1, message: "Your server asks for a newer kind of sign-in passkey. Update Cipherfilm.")
    }
    return Check(options: try Passkeys.options(d), credId: id)
  }

  /** The copy of the master key for this passkey: bound to the account's e-mail and the credential id the server
   *  returned, refused when the answer came from another passkey, and opened again here before it is sent. */
  static func wrap(email: String, check: Check, master: Data, answer: Data, secret: Data) throws -> (credential: [String: Any], wrapped: String) {
    let a = try bare(answer)
    let want = Passkeys.unb64url(check.credId)
    guard let raw = (a["rawId"] as? String).flatMap(Passkeys.unb64url), raw == want,
          (a["id"] as? String).flatMap(Passkeys.unb64url).map({ $0 == raw }) ?? true else {
      throw APIError(status: -1, message: "Another passkey answered than the one just made. Nothing was saved; try again.")
    }
    let wrapped = try Crypto.wrapForPasskey(email: email, credId: check.credId, master: master, prf: secret)
    var back = try Crypto.unlockWithPasskey(email: email, credId: check.credId, prf: secret, wrapped: wrapped)
    defer { Sodium.memzero(&back) }
    guard Sodium.equal(back, master) else { throw APIError(status: -1, message: "The passkey's copy of your key couldn't be made. Try again.") }
    return (a, wrapped)
  }

  /** Stores the passkey with its copy of the master key (only now). The caller zeroes the secret. */
  public static func finish(api: API, me: Me, check: Check, master: Data, answer: Data, secret: Data) async throws -> Item {
    let (cred, wrapped) = try wrap(email: me.user.email, check: check, master: master, answer: answer, secret: secret)
    struct R: Decodable { let passkey: Item }
    do {
      return try JSONDecoder().decode(R.self, from: try await api.json("PUT", "/api/me/signin-passkeys", body: ["credential": cred, "wrapped_master_prf": wrapped])).passkey
    } catch let e as APIError { throw Passkeys.problem(e) }
  }

  public static func rename(api: API, id: String, name: String) async throws {
    guard ServerId.valid(id) else { throw APIError(status: -1, message: "That passkey can't be changed from here.") }
    _ = try await api.json("PATCH", "/api/me/signin-passkeys/\(id)", body: ["name": name])
  }

  /** Removes it here; the passkey itself stays in the password manager or device until it is deleted there. */
  public static func remove(api: API, id: String) async throws {
    guard ServerId.valid(id) else { throw APIError(status: -1, message: "That passkey can't be removed from here.") }
    _ = try await api.json("DELETE", "/api/me/signin-passkeys/\(id)", body: [String: Any]())
  }
}

/** One signed-in device of the account (Settings › Security). */
public struct Device: Decodable, Sendable, Equatable, Identifiable {
  public let id: String
  public let device: String
  public let created_at: Int64
  public let last_seen: Int64
  public let current: Bool
  public let indexer: Bool

  public var name: String { device.isEmpty ? "Unknown device" : device }

  public static func list(api: API) async throws -> [Device] {
    struct L: Decodable { let sessions: [Device] }
    return try await api.get(L.self, "/api/me/sessions").sessions
  }

  /** Signs that device out: its next request fails and it deletes what it keeps of the library. */
  public static func signOut(api: API, id: String) async throws {
    guard id.utf8.count == 24, id.utf8.allSatisfy({ (0x30...0x39).contains($0) || (0x61...0x66).contains($0) }) else {
      throw APIError(status: -1, message: "That device can't be signed out from here.")
    }
    _ = try await api.json("DELETE", "/api/me/sessions/\(id)")
  }

  public static func signOutOthers(api: API) async throws {
    _ = try await api.json("POST", "/api/me/sessions/end-others")
  }
}

/** Devices that go unused are signed out (server/sessions.go idleLimit): after the account's choice of 7, 14 or 30 days
 *  without a request, as from another device, so such a device deletes what it keeps when it comes back. */
public enum DeviceIdle {
  public static let choices = [7, 14, 30]
  public static let standard = 30

  /** The account's choice as the server sent it, or 30 days for anything else (an older server sends none). */
  public static func days(_ v: Int?) -> Int { v.flatMap { choices.contains($0) ? $0 : nil } ?? standard }

  /** The other devices unused for longer than the limit: the ones "Sign out unused devices now" ends, never this one. */
  public static func unused(_ list: [Device], days: Int, now: Date = Date()) -> [Device] {
    let limit = Int64(days) * 86400, t = Int64(now.timeIntervalSince1970)
    return list.filter { !$0.current && Saturating.sub(t, $0.last_seen) > limit }
  }

  /** The devices and the account's choice. */
  public static func list(api: API) async throws -> (devices: [Device], days: Int) {
    struct L: Decodable { let sessions: [Device]; let idle_days: Int? }
    let l = try await api.get(L.self, "/api/me/sessions")
    return (l.sessions, days(l.idle_days))
  }

  public static func set(api: API, days d: Int) async throws -> Int {
    struct R: Decodable { let idle_days: Int }
    guard choices.contains(d) else { throw APIError(status: -1, message: "Choose 7, 14 or 30 days.") }
    return days(try JSONDecoder().decode(R.self, from: try await api.json("PUT", "/api/me/device-idle", body: ["days": d])).idle_days)
  }

  /** Ends the other devices unused for longer than the limit now; how many. */
  @discardableResult
  public static func signOutUnused(api: API) async throws -> Int {
    struct R: Decodable { let ended: Int }
    return try JSONDecoder().decode(R.self, from: try await api.json("POST", "/api/me/sessions/end-unused")).ended
  }
}

/** The time of this Mac's newest upload for its session, which the server records only since the storage overview came
 *  (before, every device showed "No upload recorded yet"). Sent once per session; the server keeps it only if it has
 *  none for the session, and never for another one. */
public enum LastUpload {
  /** The time to send (seconds): when this Mac's watched folders last uploaded, as this Mac noted it itself. Nothing
   *  of the library is looked at, so the answer can't depend on items the server lists; never in the future, 0 when
   *  there is none. */
  public static func time(_ last: Date?, now: Date = Date()) -> Int64 {
    guard let t = last?.timeIntervalSince1970, t.isFinite, t > 0 else { return 0 }
    return Int64(min(t, now.timeIntervalSince1970))
  }

  /** Whether to send for this session: not for the demo, not twice for the same session, not without a time. */
  public static func due(me: Me, sentFor: String?, at: Int64) -> Bool {
    guard !me.isDemo, let s = me.session_id, !s.isEmpty, s != sentFor else { return false }
    return at > 0
  }

  public static func send(api: API, at: Int64) async throws {
    _ = try await api.json("POST", "/api/me/sessions/current/last-upload", body: ["at": at])
  }
}

/** Something the account's devices show once (a new sign-in, two-step sign-in turned off by an admin, the password used
 *  for a sign-in that wasn't finished, a change to two-step sign-in or a new recovery key made on another of its
 *  devices). Dismissing a sign-in, unfinished-password or admin-reset notice dismisses it everywhere; a two-step
 *  change or a new recovery key only on the device that dismisses it. */
public struct Notice: Decodable, Sendable, Equatable, Identifiable {
  public let id: Int64
  public let kind: String
  public let device: String
  public let at: Int64

  public init(id: Int64, kind: String, device: String, at: Int64) { self.id = id; self.kind = kind; self.device = device; self.at = at }

  public static let kinds: Set<String> = ["sign_in", "2fa_reset", "password_used", "totp_added", "totp_removed",
                                           "passkey_added", "passkey_removed", "passkey_unlock", "recovery_codes", "2fa_off", "recovery_key"]
  public var date: Date { Date(timeIntervalSince1970: TimeInterval(at)) }
  /** a sign-in notice leads to the device list */
  public var reviewDevices: Bool { kind == "sign_in" }
  /** the inbox has a button to Settings (the devices, or two-step sign-in); the password and the recovery key are
   *  changed in the browser */
  public var opensSettings: Bool { kind != "password_used" && kind != "recovery_key" }
  /** What that button says: what the notice asks to look at. nil: nothing to open in the app. */
  public var action: String? { reviewDevices ? "Review Devices" : kind == "passkey_unlock" ? "Sign-In Passkeys" : opensSettings ? "Two-Step Sign-In" : nil }

  /** The notices the inbox hasn't shown yet: newer than the newest it showed (seen, an id; ids only grow). */
  public static func unread(_ list: [Notice], seen: Int64) -> Int { list.filter { $0.id > seen }.count }

  /** What the inbox and the notification say; time is the moment as the app shows it. */
  public func text(time: String) -> String {
    let on = device.isEmpty ? "an unknown device" : device
    switch kind {
    case "sign_in": return "New sign-in: \(on), \(time). Not you? Review devices."
    case "password_used": return "Your password was used to start a sign-in that wasn't finished (\(time)). Not you? Change your password in Cipherfilm in the browser."
    case "totp_added": return "An authenticator app was added to two-step sign-in on \(on), \(time). Not you?"
    case "totp_removed": return "The authenticator app was removed from two-step sign-in on \(on), \(time). Not you?"
    case "passkey_added": return "A passkey was added to two-step sign-in on \(on), \(time). Not you?"
    case "passkey_removed": return "A passkey was removed from two-step sign-in on \(on), \(time). Not you?"
    case "passkey_unlock": return "A passkey that signs in and unlocks your library without the password was added on \(on), \(time). Not you?"
    case "recovery_codes": return "New recovery codes were made on \(on), \(time); the old ones no longer work. Not you?"
    case "2fa_off": return "Two-step sign-in was turned off on \(on), \(time). Not you?"
    case "recovery_key": return "A new recovery key was made on \(on), \(time); the old one no longer works. Not you? Make a new one in Cipherfilm in the browser."
    default: return "An administrator turned off two-step sign-in for your account (\(time)). Turn it on again in Settings."
    }
  }

  /** Only the kinds this app knows, newest first (a newer server may add others). */
  public static func shown(_ list: [Notice]) -> [Notice] {
    list.filter { kinds.contains($0.kind) }.sorted { $0.id > $1.id }
  }

  public static func load(api: API, background: Bool = false) async throws -> [Notice] {
    struct L: Decodable { let notices: [Notice] }
    return shown(try JSONDecoder().decode(L.self, from: try await api.json("GET", "/api/me/notices", background: background)).notices)
  }

  public static func dismiss(api: API, id: Int64) async throws {
    _ = try await api.json("POST", "/api/me/notices/\(id)/dismiss")
  }
}

/**
 * Which notices this Mac also shows as a macOS notification, when its window isn't in front (the inbox's bell shows
 * them otherwise): each at most once. Every notice the app has seen is remembered (the newest `keep` ids, per server: ids
 * are the server's), whether it went out as a notification or not. Old ones (from before `recent`) are
 * only remembered: a Mac that was off for a week doesn't get a pile, the inbox still lists them.
 */
public struct NoticeAlerts: Codable, Equatable, Sendable {
  public private(set) var server: String
  public private(set) var ids: [Int64]
  public static let recent: TimeInterval = 3 * 24 * 3600
  public static let keep = 200

  public init(server: String = "", ids: [Int64] = []) { self.server = server; self.ids = ids }

  /** The ones to post now, oldest first; all of list is remembered. visible: the window is in front (its bell shows them). */
  public mutating func take(_ list: [Notice], server: String, now: Date, visible: Bool) -> [Notice] {
    if self.server != server { self.server = server; ids = [] }
    let known = Set(ids)
    let fresh = list.filter { !known.contains($0.id) }
    ids = Array(Set(ids).union(list.map(\.id))).sorted(by: >).prefix(Self.keep).map { $0 }
    if visible { return [] }
    return fresh.filter { $0.date >= now.addingTimeInterval(-Self.recent) }.sorted { ($0.at, $0.id) < ($1.at, $1.id) }
  }

  /** The notification's title; what the lock screen and hidden previews show (never the device or the time). */
  public static func title(_ n: Notice) -> String {
    switch n.kind {
    case "sign_in": return "New sign-in to Cipherfilm"
    case "2fa_reset", "2fa_off": return "Two-step sign-in turned off"
    case "totp_added", "totp_removed", "passkey_added", "passkey_removed": return "Two-step sign-in changed"
    case "passkey_unlock": return "Sign-in passkey added"
    case "recovery_codes": return "New recovery codes made"
    case "recovery_key": return "New recovery key made"
    default: return "Unfinished sign-in to Cipherfilm"
    }
  }
}
