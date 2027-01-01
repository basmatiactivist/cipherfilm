package app.cipherfilm.cfnative

import com.sun.jna.NativeLong
import com.sun.jna.ptr.NativeLongByReference
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.ModuleDefinitionBuilder

// The module's libsodium functions (CfNativeModule.kt), with the same names and arguments as libsodium.js, so the app
// runs the web client's crypto code unchanged. Sodium.kt maps the C functions; arguments are checked here before any
// reaches them.

internal class SodiumFailed(what: String) : CodedException("ERR_SODIUM", "$what failed", null)

private val na get() = Sodium.lib
private val sha256State by lazy { na.crypto_hash_sha256_statebytes().toInt() }
private fun check(rc: Int, what: String) { if (rc != 0) throw SodiumFailed(what) }
private fun n(v: Int) = NativeLong(v.toLong())
private fun len(b: ByteArray?) = (b?.size ?: 0).toLong()
private fun bounded(v: Int, range: IntRange, what: String) { if (v !in range) throw SodiumFailed(what) }

/** The libsodium functions, apart from definition(): all in one body they make a method larger than the JVM allows
 *  ("Method too large"). */
internal fun ModuleDefinitionBuilder.sodiumFunctions() {
  // ---- libsodium (same names and argument order as libsodium.js) ----
  Function("sodium_version_string") { na.sodium_version_string() }
  Function("randombytes_buf") { size: Int -> bounded(size, 0..(16 shl 20), "randombytes"); ByteArray(size).also { na.randombytes_buf(it, n(size)) } }
  Function("memcmp") { a: ByteArray, b: ByteArray -> a.size == b.size && na.sodium_memcmp(a, b, n(a.size)) == 0 }
  Function("crypto_hash_sha256") { m: ByteArray -> ByteArray(32).also { check(na.crypto_hash_sha256(it, m, len(m)), "sha256") } }
  // SHA-256 fed part by part (an upload's original, src/upload.ts): the state crosses into JavaScript and back
  Function("sha256_init") { ByteArray(sha256State).also { check(na.crypto_hash_sha256_init(it), "sha256_init") } }
  Function("sha256_update") { state: ByteArray, m: ByteArray ->
    if (state.size != sha256State) throw SodiumFailed("sha256_update")
    check(na.crypto_hash_sha256_update(state, m, len(m)), "sha256_update")
    state
  }
  Function("sha256_final") { state: ByteArray ->
    if (state.size != sha256State) throw SodiumFailed("sha256_final")
    ByteArray(32).also { check(na.crypto_hash_sha256_final(state, it), "sha256_final") }
  }
  Function("crypto_generichash") { outLen: Int, m: ByteArray, key: ByteArray? ->
    bounded(outLen, 16..64, "generichash")
    ByteArray(outLen).also { check(na.crypto_generichash(it, n(outLen), m, len(m), key, n(key?.size ?: 0)), "generichash") }
  }
  Function("crypto_pwhash") { outLen: Int, password: ByteArray, salt: ByteArray, ops: Long, mem: Long, alg: Int ->
    if (salt.size != 16) throw SodiumFailed("pwhash salt") // the C function reads exactly 16 bytes
    bounded(outLen, 16..64, "pwhash")
    ByteArray(outLen).also { check(na.crypto_pwhash(it, outLen.toLong(), password, len(password), salt, ops, NativeLong(mem), alg), "pwhash") }
  }
  Function("crypto_kdf_derive_from_key") { outLen: Int, id: Long, ctx: String, key: ByteArray ->
    val c = ctx.toByteArray(Charsets.US_ASCII)
    if (c.size != 8 || key.size != 32) throw SodiumFailed("kdf")
    bounded(outLen, 16..64, "kdf")
    ByteArray(outLen).also { check(na.crypto_kdf_derive_from_key(it, n(outLen), id, c, key), "kdf") }
  }
  Function("crypto_box_keypair") {
    val pk = ByteArray(32); val sk = ByteArray(32)
    check(na.crypto_box_keypair(pk, sk), "box_keypair")
    mapOf("publicKey" to pk, "privateKey" to sk)
  }
  // sealed boxes: item keys from the background backup, sealed to the account's public key (src/backup.ts)
  Function("crypto_box_seal") { m: ByteArray, pk: ByteArray ->
    if (pk.size != 32) throw SodiumFailed("box_seal")
    ByteArray(m.size + 48).also { check(na.crypto_box_seal(it, m, len(m), pk), "box_seal") }
  }
  Function("crypto_box_seal_open") { c: ByteArray, pk: ByteArray, sk: ByteArray ->
    try {
      if (c.size < 48 || pk.size != 32 || sk.size != 32) throw SodiumFailed("box_seal_open")
      ByteArray(c.size - 48).also { check(na.crypto_box_seal_open(it, c, len(c), pk, sk), "box_seal_open") }
    } finally {
      sk.fill(0) // the bridge's copy of the secret key; JavaScript keeps its own
    }
  }
  // X-Wing: version 3 sealed blobs (docs/CRYPTO.md section 3); the key pair comes from a seed derived from the master key
  Function("crypto_kem_xwing_seed_keypair") { seed: ByteArray ->
    if (seed.size != Sodium.XWING_SEED) throw SodiumFailed("xwing_seed_keypair")
    val pk = ByteArray(Sodium.XWING_PK); val sk = ByteArray(Sodium.XWING_SK)
    try {
      check(na.crypto_kem_xwing_seed_keypair(pk, sk, seed), "xwing_seed_keypair")
      mapOf("publicKey" to pk, "privateKey" to sk) // handed to JavaScript, which wipes its copy
    } finally {
      seed.fill(0) // the bridge's copy of the seed
    }
  }
  Function("crypto_kem_xwing_enc") { pk: ByteArray ->
    if (pk.size != Sodium.XWING_PK) throw SodiumFailed("xwing_enc")
    val ct = ByteArray(Sodium.XWING_CT); val ss = ByteArray(Sodium.XWING_SS)
    check(na.crypto_kem_xwing_enc(ct, ss, pk), "xwing_enc")
    mapOf("ciphertext" to ct, "sharedSecret" to ss) // handed to JavaScript, which wipes its copy
  }
  Function("crypto_kem_xwing_enc_deterministic") { pk: ByteArray, seed: ByteArray ->
    if (pk.size != Sodium.XWING_PK || seed.size != Sodium.XWING_ENC_SEED) throw SodiumFailed("xwing_enc_deterministic")
    val ct = ByteArray(Sodium.XWING_CT); val ss = ByteArray(Sodium.XWING_SS)
    try {
      check(na.crypto_kem_xwing_enc_deterministic(ct, ss, pk, seed), "xwing_enc_deterministic")
      mapOf("ciphertext" to ct, "sharedSecret" to ss)
    } finally {
      seed.fill(0)
    }
  }
  Function("crypto_kem_xwing_dec") { ct: ByteArray, sk: ByteArray ->
    try {
      if (ct.size != Sodium.XWING_CT || sk.size != Sodium.XWING_SK) throw SodiumFailed("xwing_dec")
      ByteArray(Sodium.XWING_SS).also { check(na.crypto_kem_xwing_dec(it, ct, sk), "xwing_dec") }
    } finally {
      sk.fill(0) // the bridge's copy of the secret key; JavaScript keeps its own
    }
  }
  // the account's signing key, Ed25519 + ML-DSA-44 (docs/SHARING.md section 2.2): seeds derived from the master key
  Function("crypto_sign_seed_keypair") { seed: ByteArray ->
    if (seed.size != Sodium.ED_SEED) throw SodiumFailed("sign_seed_keypair")
    val pk = ByteArray(Sodium.ED_PK); val sk = ByteArray(Sodium.ED_SK)
    try {
      check(na.crypto_sign_seed_keypair(pk, sk, seed), "sign_seed_keypair")
      mapOf("publicKey" to pk, "privateKey" to sk) // handed to JavaScript, which wipes its copy
    } finally {
      seed.fill(0) // the bridge's copy of the seed
    }
  }
  Function("crypto_sign_detached") { m: ByteArray, sk: ByteArray ->
    try {
      if (sk.size != Sodium.ED_SK) throw SodiumFailed("sign_detached")
      ByteArray(Sodium.ED_SIG).also { check(na.crypto_sign_detached(it, null, m, len(m), sk), "sign_detached") }
    } finally {
      sk.fill(0)
    }
  }
  Function("crypto_sign_verify_detached") { sig: ByteArray, m: ByteArray, pk: ByteArray ->
    if (sig.size != Sodium.ED_SIG || pk.size != Sodium.ED_PK) throw SodiumFailed("sign_verify_detached")
    na.crypto_sign_verify_detached(sig, m, len(m), pk) == 0
  }
  Function("crypto_pqsign_mldsa44_seed_keypair") { seed: ByteArray ->
    if (seed.size != Sodium.MLDSA_SEED) throw SodiumFailed("mldsa44_seed_keypair")
    val pk = ByteArray(Sodium.MLDSA_PK); val sk = ByteArray(Sodium.MLDSA_SK)
    try {
      check(na.crypto_pqsign_mldsa44_seed_keypair(pk, sk, seed), "mldsa44_seed_keypair")
      mapOf("publicKey" to pk, "privateKey" to sk)
    } finally {
      seed.fill(0)
    }
  }
  Function("crypto_pqsign_mldsa44_detached_ctx") { m: ByteArray, ctx: ByteArray, sk: ByteArray ->
    try {
      if (sk.size != Sodium.MLDSA_SK || ctx.size > Sodium.MLDSA_CTX_MAX) throw SodiumFailed("mldsa44_detached_ctx")
      ByteArray(Sodium.MLDSA_SIG).also { check(na.crypto_pqsign_mldsa44_detached_ctx(it, null, m, len(m), ctx, n(ctx.size), sk), "mldsa44_detached_ctx") }
    } finally {
      sk.fill(0)
    }
  }
  Function("crypto_pqsign_mldsa44_verify_detached_ctx") { sig: ByteArray, m: ByteArray, ctx: ByteArray, pk: ByteArray ->
    if (sig.size != Sodium.MLDSA_SIG || pk.size != Sodium.MLDSA_PK || ctx.size > Sodium.MLDSA_CTX_MAX) throw SodiumFailed("mldsa44_verify_detached_ctx")
    na.crypto_pqsign_mldsa44_verify_detached_ctx(sig, m, len(m), ctx, n(ctx.size), pk) == 0
  }
  Function("crypto_scalarmult_base") { n: ByteArray ->
    if (n.size != 32) throw SodiumFailed("scalarmult_base")
    ByteArray(32).also { check(na.crypto_scalarmult_base(it, n), "scalarmult_base") }
  }
  Function("aead_encrypt") { m: ByteArray, ad: ByteArray?, nonce: ByteArray, key: ByteArray ->
    if (nonce.size != 24 || key.size != 32) throw SodiumFailed("aead_encrypt")
    ByteArray(m.size + 16).also { check(na.crypto_aead_xchacha20poly1305_ietf_encrypt(it, null, m, len(m), ad, len(ad), null, nonce, key), "aead_encrypt") }
  }
  Function("aead_decrypt") { c: ByteArray, ad: ByteArray?, nonce: ByteArray, key: ByteArray ->
    if (c.size < 16 || nonce.size != 24 || key.size != 32) throw SodiumFailed("aead_decrypt")
    ByteArray(c.size - 16).also { check(na.crypto_aead_xchacha20poly1305_ietf_decrypt(it, null, null, c, len(c), ad, len(ad), nonce, key), "aead_decrypt") }
  }
  // the 52-byte state crosses into JavaScript and back, like libsodium.js keeps it in its own heap
  Function("ss_init_push") { key: ByteArray ->
    if (key.size != 32) throw SodiumFailed("init_push")
    val st = ByteArray(Sodium.STATE_BYTES); val header = ByteArray(24)
    check(na.crypto_secretstream_xchacha20poly1305_init_push(st, header, key), "init_push")
    mapOf("state" to st, "header" to header)
  }
  Function("ss_push") { state: ByteArray, m: ByteArray, ad: ByteArray?, tag: Int ->
    if (state.size != Sodium.STATE_BYTES) throw SodiumFailed("push")
    val c = ByteArray(m.size + 17)
    check(na.crypto_secretstream_xchacha20poly1305_push(state, c, null, m, len(m), ad, len(ad), tag.toByte()), "push")
    mapOf("state" to state, "c" to c)
  }
  Function("ss_init_pull") { header: ByteArray, key: ByteArray ->
    if (header.size != 24 || key.size != 32) throw SodiumFailed("init_pull")
    ByteArray(Sodium.STATE_BYTES).also { check(na.crypto_secretstream_xchacha20poly1305_init_pull(it, header, key), "init_pull") }
  }
  Function("ss_pull") { state: ByteArray, c: ByteArray, ad: ByteArray? ->
    if (state.size != Sodium.STATE_BYTES || c.size < 17) return@Function null
    val m = ByteArray(c.size - 17); val tag = ByteArray(1)
    if (na.crypto_secretstream_xchacha20poly1305_pull(state, m, null, tag, c, len(c), ad, len(ad)) != 0) return@Function null
    mapOf("state" to state, "message" to m, "tag" to tag[0].toInt())
  }
  Function("pad") { buf: ByteArray, block: Int ->
    bounded(block, 1..65536, "pad")
    val work = buf.copyOf(buf.size + block); val out = NativeLongByReference()
    check(na.sodium_pad(out, work, n(buf.size), n(block), n(work.size)), "pad")
    work.copyOf(out.value.toInt())
  }
  Function("unpad") { buf: ByteArray, block: Int ->
    bounded(block, 1..65536, "unpad")
    val out = NativeLongByReference()
    check(na.sodium_unpad(out, buf, n(buf.size), n(block)), "unpad")
    buf.copyOf(out.value.toInt())
  }
}
