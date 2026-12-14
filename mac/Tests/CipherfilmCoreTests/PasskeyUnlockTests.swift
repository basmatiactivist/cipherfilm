// Sign-in passkeys (docs/CRYPTO.md §1, §5): the Mac opens the copy the web client made (tools/decrypt/testdata/prf.json,
// written by web/src/crypto/prf.test.ts), and the /passkey page's sealed secret comes off the answer it carries.
import Foundation
import Testing
@testable import CipherfilmCore

private struct PRFVector: Decodable {
  let email: String; let cred_id: String; let salt: String; let prf: String; let wrap_key: String; let master_key: String; let wrapped_master_prf: String
}

private let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../..").standardized

@Suite struct PasskeyUnlockTests {
  @Test func webVector() throws {
    let v = try JSONDecoder().decode(PRFVector.self, from: Data(contentsOf: repo.appendingPathComponent("tools/decrypt/testdata/prf.json")))
    let prf = try B64.decode(v.prf)
    #expect(Hex.encode(Crypto.prfSalt) == v.salt)
    #expect(Hex.encode(try Crypto.prfWrapKey(prf)) == v.wrap_key)
    #expect(Hex.encode(try Crypto.unlockWithPasskey(email: v.email, credId: v.cred_id, prf: prf, wrapped: v.wrapped_master_prf)) == v.master_key)
    #expect(throws: CryptoError.self) { try Crypto.unlockWithPasskey(email: v.email, credId: v.cred_id + "A", prf: prf, wrapped: v.wrapped_master_prf) }
    #expect(throws: CryptoError.self) { try Crypto.unlockWithPasskey(email: "other@example.org", credId: v.cred_id, prf: prf, wrapped: v.wrapped_master_prf) }
  }

  @Test func roundTrip() throws {
    let master = Sodium.random(32), prf = Sodium.random(32)
    let w = try Crypto.wrapForPasskey(email: "A@B.org ", credId: "cred", master: master, prf: prf)
    #expect(try Crypto.unlockWithPasskey(email: "a@b.org", credId: "cred", prf: prf, wrapped: w) == master)
    #expect(throws: CryptoError.self) { try Crypto.unlockWithPasskey(email: "a@b.org", credId: "cred", prf: Sodium.random(32), wrapped: w) }
    #expect(throws: CryptoError.self) { try Crypto.prfWrapKey(Sodium.random(16)) }
  }

  @Test func sealedSecretComesOffTheAnswer() throws {
    let pair = Sodium.boxKeypair()
    let secret = Sodium.random(32)
    let sealed = try Sodium.boxSeal(secret, pk: pair.pk)
    let answer = try JSONSerialization.data(withJSONObject: ["id": "x", "rawId": "x", "response": ["clientDataJSON": "e30"], "sealed_prf": Passkeys.b64url(sealed),
                                                             "clientExtensionResults": ["prf": ["results": ["first": "leak"]]]])
    let (out, got) = try Passkeys.splitSecret(answer, pair: pair)
    #expect(got == secret)
    let o = try #require(try JSONSerialization.jsonObject(with: out) as? [String: Any])
    #expect(o["sealed_prf"] == nil)
    #expect((o["clientExtensionResults"] as? [String: Any])?.isEmpty == true)
    // sealed to another key, or none at all: no secret, and still nothing of it in the answer
    let other = Sodium.boxKeypair()
    #expect(try Passkeys.splitSecret(answer, pair: other).secret == nil)
    let plain = try JSONSerialization.data(withJSONObject: ["id": "x"])
    #expect(try Passkeys.splitSecret(plain, pair: pair).secret == nil)
  }

  @Test func handoffCarriesTheOneTimeKey() throws {
    let key = Data(repeating: 7, count: 32)
    let u = try Passkeys.handoffURL(server: URL(string: "https://photos.example.org")!, op: "get", options: Data(#"{"challenge":"abc"}"#.utf8), unlockKey: key)
    let frag = try #require(u.fragment.flatMap(Passkeys.unb64url))
    let h = try #require(try JSONSerialization.jsonObject(with: frag) as? [String: Any])
    #expect(h["pk"] as? String == Passkeys.b64url(key))
    #expect(throws: (any Error).self) { try Passkeys.handoffURL(server: URL(string: "https://photos.example.org")!, op: "create", options: Data(#"{"challenge":"abc"}"#.utf8), unlockKey: key) }
  }
}
