// Sign-in passkeys (server/signinpasskeys.go): a list apart from two-step sign-in's. The copy of the master key is made
// here, bound to the e-mail and the credential id the server named, and nothing of the PRF secret goes to the server.
import Foundation
import Testing
@testable import CipherfilmCore

@Suite struct SigninPasskeysTests {
  private let credId = Passkeys.b64url(Data(repeating: 9, count: 16))

  private func answer(rawId: String, extra: [String: Any] = [:]) throws -> Data {
    var a: [String: Any] = ["id": rawId, "rawId": rawId, "type": "public-key", "response": ["clientDataJSON": "e30"],
                            "clientExtensionResults": ["prf": ["results": ["first": "leak"]]], "sealed_prf": "c2VhbGVk"]
    a.merge(extra) { $1 }
    return try JSONSerialization.data(withJSONObject: a)
  }

  @Test func listDecodes() throws {
    let l = try JSONDecoder().decode(SigninPasskeys.List.self, from: Data(#"""
      {"passkeys":[{"id":"0123456789abcdef0123456789abcdef","name":"Mac","rp_id":"photos.example","here":true,"created_at":10,"last_used_at":20}],"available":true,"max":10}
      """#.utf8))
    #expect(l.available && l.max == 10 && l.passkeys.count == 1 && l.passkeys[0].name == "Mac" && l.passkeys[0].last_used_at == 20)
    // the two-step list no longer has "unlock"; an older server's extra field is ignored
    let k = try JSONDecoder().decode([Passkeys.Item].self, from: Data(#"[{"id":"a","name":"n","rp_id":"r","here":false,"created_at":1,"last_used_at":0,"unlock":true}]"#.utf8))
    #expect(k.count == 1 && !k[0].here)
  }

  @Test func checkAnswerParsed() throws {
    let c = try SigninPasskeys.parseCheck(Data(#"{"options":{"challenge":"abc","allowCredentials":[]},"cred_id":"\#(credId)","salt_v":1}"#.utf8))
    #expect(c.credId == credId)
    let o = try #require(try JSONSerialization.jsonObject(with: c.options) as? [String: Any])
    #expect(o["challenge"] as? String == "abc")
    // a salt this app doesn't know, or no credential id: refused
    #expect(throws: APIError.self) { try SigninPasskeys.parseCheck(Data(#"{"options":{"challenge":"abc"},"cred_id":"\#(credId)","salt_v":2}"#.utf8)) }
    #expect(throws: APIError.self) { try SigninPasskeys.parseCheck(Data(#"{"options":{"challenge":"abc"},"salt_v":1}"#.utf8)) }
  }

  @Test func newPasskeyGoesWithoutExtensionResults() throws {
    let a = try SigninPasskeys.bare(try answer(rawId: credId))
    #expect(a["sealed_prf"] == nil)
    #expect((a["clientExtensionResults"] as? [String: Any])?.isEmpty == true)
    #expect(a["rawId"] as? String == credId)
  }

  @Test func copyBoundToEmailAndTheServersCredentialId() throws {
    let master = Sodium.random(32), prf = Sodium.random(32)
    let check = SigninPasskeys.Check(options: Data("{}".utf8), credId: credId)
    let (cred, wrapped) = try SigninPasskeys.wrap(email: "A@B.org", check: check, master: master, answer: try answer(rawId: credId), secret: prf)
    #expect(try Crypto.unlockWithPasskey(email: "a@b.org", credId: credId, prf: prf, wrapped: wrapped) == master)
    #expect(throws: CryptoError.self) { try Crypto.unlockWithPasskey(email: "a@b.org", credId: credId + "A", prf: prf, wrapped: wrapped) }
    #expect(throws: CryptoError.self) { try Crypto.unlockWithPasskey(email: "c@b.org", credId: credId, prf: prf, wrapped: wrapped) }
    // what goes to the server carries nothing of the secret
    #expect(cred["sealed_prf"] == nil && (cred["clientExtensionResults"] as? [String: Any])?.isEmpty == true)
    let sent = String(decoding: try JSONSerialization.data(withJSONObject: cred), as: UTF8.self)
    #expect(!sent.contains(Passkeys.b64url(prf)) && !sent.contains(prf.base64EncodedString()))
  }

  @Test func anotherPasskeysAnswerRefused() throws {
    let check = SigninPasskeys.Check(options: Data("{}".utf8), credId: credId)
    let other = Passkeys.b64url(Data(repeating: 8, count: 16))
    #expect(throws: APIError.self) { try SigninPasskeys.wrap(email: "a@b.org", check: check, master: Sodium.random(32), answer: try answer(rawId: other), secret: Sodium.random(32)) }
    // rawId right, id another
    #expect(throws: APIError.self) { try SigninPasskeys.wrap(email: "a@b.org", check: check, master: Sodium.random(32), answer: try answer(rawId: credId, extra: ["id": other]), secret: Sodium.random(32)) }
    #expect(throws: APIError.self) { try SigninPasskeys.wrap(email: "a@b.org", check: check, master: Sodium.random(32), answer: Data(#"{"id":"x"}"#.utf8), secret: Sodium.random(32)) }
  }

  @Test func idsCheckedBeforeAnyRequest() async {
    let api = API(base: URL(string: "https://127.0.0.1:9")!)
    await #expect(throws: APIError.self) { try await SigninPasskeys.rename(api: api, id: "../2fa", name: "x") }
    await #expect(throws: APIError.self) { try await SigninPasskeys.remove(api: api, id: "nope") }
  }

  @Test func answersWorded() {
    let e = Passkeys.problem(APIError(status: 403, message: "x", code: "passkey_no_unlock"))
    #expect(e.errorDescription == "This passkey is for two-step sign-in only. Sign in with your password, or add a passkey in Settings › Security, Sign In with Passkey.")
    #expect(Passkeys.noSecret == "This passkey can't sign in on its own: the password manager or device it's in can't give it the secret it needs. Use another one, like this Mac's own, or a newer password manager.")
    #expect(Passkeys.problem(APIError(status: 409, message: "x", code: "passkey_expired")).code == "passkey_expired")
  }

  @Test func addedNoticeWorded() {
    let n = Notice(id: 1, kind: "passkey_unlock", device: "Pixel 8 (Android app)", at: 100)
    #expect(Notice.shown([n]) == [n])
    #expect(n.text(time: "Nov 11, 10:00") == "A passkey that signs in and unlocks your library without the password was added on Pixel 8 (Android app), Nov 11, 10:00. Not you?")
    #expect(NoticeAlerts.title(n) == "Sign-in passkey added")
    #expect(n.opensSettings && !n.reviewDevices && n.action == "Sign-In Passkeys")
  }
}
