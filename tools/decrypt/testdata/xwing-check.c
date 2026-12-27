// Checks native libsodium's X-Wing (the C library the Android app runs, modules/cf-native/scripts/build-libsodium.sh)
// against the official vectors in xwing-official.json (xwing-official.txt says where from). Not part of a build; run:
//   cc -I/opt/homebrew/include xwing-check.c -L/opt/homebrew/lib -lsodium -o /tmp/xwing-check && /tmp/xwing-check xwing-official.json
// Prints "ok: 3 vectors" and exits 0, or names the first mismatch and exits 1.

#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

// the hex value of "key" in the n-th object; the file is flat, so a plain search is enough
static int field(const char *json, int n, const char *key, unsigned char *out, size_t len) {
  const char *p = json;
  for (int i = 0; i <= n; i++) { p = strchr(p + 1, '{'); if (!p) return -1; }
  char pat[32]; snprintf(pat, sizeof pat, "\"%s\": \"", key);
  const char *end = strchr(p, '}'), *q = strstr(p, pat);
  if (!q || q > end) return -1;
  q += strlen(pat);
  size_t bin; const char *stop;
  if (sodium_hex2bin(out, len, q, strlen(q), NULL, &bin, &stop) != 0 || bin != len || *stop != '"') return -1;
  return 0;
}

int main(int argc, char **argv) {
  if (argc != 2 || sodium_init() < 0) return 2;
  FILE *f = fopen(argv[1], "rb"); if (!f) return 2;
  static char json[1 << 16]; size_t jl = fread(json, 1, sizeof json - 1, f); fclose(f); json[jl] = 0;
  int n = 0;
  for (; n < 16; n++) {
    unsigned char seed[32], eseed[64], ss[32], sk[32], pk[1216], ct[1120];
    if (field(json, n, "seed", seed, 32)) break;
    if (field(json, n, "eseed", eseed, 64) || field(json, n, "ss", ss, 32) || field(json, n, "sk", sk, 32) ||
        field(json, n, "pk", pk, 1216) || field(json, n, "ct", ct, 1120)) { printf("vector %d: unreadable\n", n); return 1; }
    unsigned char gpk[1216], gsk[32], gct[1120], gss[32], dss[32];
    if (crypto_kem_xwing_seed_keypair(gpk, gsk, seed) || memcmp(gpk, pk, 1216) || memcmp(gsk, sk, 32)) { printf("vector %d: key pair\n", n); return 1; }
    if (crypto_kem_xwing_enc_deterministic(gct, gss, pk, eseed) || memcmp(gct, ct, 1120) || memcmp(gss, ss, 32)) { printf("vector %d: encapsulation\n", n); return 1; }
    if (crypto_kem_xwing_dec(dss, ct, sk) || memcmp(dss, ss, 32)) { printf("vector %d: decapsulation\n", n); return 1; }
    for (int lo = 0; lo < 2; lo++) { // X25519 low-order points: an all-zero shared secret must be refused
      memset(ct + 1088, 0, 32); ct[1088] = (unsigned char)lo;
      if (crypto_kem_xwing_dec(dss, ct, sk) == 0) { printf("vector %d: all-zero X25519 accepted\n", n); return 1; }
    }
  }
  if (n != 3) { printf("found %d vectors, want 3\n", n); return 1; }
  printf("ok: %d vectors (libsodium %s)\n", n, sodium_version_string());
  return 0;
}
