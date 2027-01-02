#!/bin/sh
# End-to-end test of the cipherfilm CLI (import and export), against a throwaway server in Docker (never a real
# instance). Everything runs in containers, the CLI as its Linux build, so it needs nothing but Docker:
# imports synthetic photos (one twice), makes an album and trashes a photo, exports and compares byte for byte, exports
# again (nothing new), interrupts an export of a 100 MB file and continues it, exports with two-step sign-in (a code on
# standard input), and checks that every run signed out. Its own compose project, port and image; all removed after.
#   tools/e2e/cli.sh
set -eu
cd "$(dirname "$0")"
tools=$(cd .. && pwd)
rnd=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
project="cfcli-$rnd"
port=${PORT:-$((20000 + $(od -An -N2 -tu2 /dev/urandom | tr -d ' ') % 20000))}
work=$(mktemp -d "${TMPDIR:-/tmp}/cfcli-e2e.XXXXXX")
printf 'services:\n  app:\n    image: cipherfilm:%s\n  proxy:\n    ports: !override\n      - "127.0.0.1:%s:443"\n' "$project" "$port" >"$work/override.yaml"
C="docker compose -p $project -f compose.yaml -f $work/override.yaml"
net="${project}_default"
export CF_EMAIL=cli@example.org CF_PASSWORD="e2e-only password ü"
cleanup() {
  docker rm -f "$project-export" >/dev/null 2>&1 || true
  $C down -v --remove-orphans >/dev/null 2>&1 || true
  docker image rm "cipherfilm:$project" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
# gotest NAME [env...]: one of the e2e_test.go helpers, on the test network
gotest() {
  name=$1; shift
  docker run --rm --network "$net" -v gocache:/go/pkg/mod -v "$tools:/tools" -v "$work:/work" -w /tools/cmd/cipherfilm \
    -e CF_URL=https://proxy -e CF_CA=/work/ca.pem -e CF_EMAIL -e CF_PASSWORD -e CF_WORK=/work "$@" \
    golang:1.27-alpine go test -tags e2e -count=1 -run "^$name\$" . >"$work/gotest.log" 2>&1 || { cat "$work/gotest.log"; exit 1; }
}
# cli [docker options] -- args: the CLI, on the test network
cli() {
  opts=""
  while [ "$1" != -- ]; do opts="$opts $1"; shift; done
  shift
  # shellcheck disable=SC2086
  docker run --rm $opts --network "$net" -v "$work:/work" -e CIPHERFILM_UPLOAD_STATE=/work/state golang:1.27-alpine /work/cipherfilm "$@"
}
common="--server https://proxy --email $CF_EMAIL --password-file /work/pw --ca-file /work/ca.pem"

echo "== server ($project, port $port)"
$C up -d --build --wait >/dev/null 2>&1 || { $C up -d --build --wait; exit 1; }
token=$($C logs app | grep -o 'token: .*' | tail -1 | cut -c8-)
for _ in 1 2 3 4 5 6 7 8 9 10; do
  curl -sk "https://localhost:$port/healthz" >/dev/null && $C exec -T proxy cat /data/caddy/pki/authorities/local/root.crt >"$work/ca.pem" 2>/dev/null && break
  sleep 1
done
printf %s "$CF_PASSWORD" >"$work/pw"
gotest TestE2ECreateAccount -e CF_SETUP_TOKEN="$token"

echo "== build the CLI and the test photos"
docker run --rm -v gocache:/go/pkg/mod -v "$tools:/tools" -v "$work:/work" -w /tools/cmd/cipherfilm -e CGO_ENABLED=0 golang:1.27-alpine \
  go build -o /work/cipherfilm .
gotest TestE2EMakeSamples

echo "== import"
cli -- import $common /work/photos >"$work/import.log" 2>&1 || { cat "$work/import.log"; exit 1; }
tail -2 "$work/import.log"
grep -q "Uploaded 4, already done earlier 0, already in the library 1, failed 0 (of 5)" "$work/import.log" || { echo "FAIL: import"; exit 1; }
gotest TestE2EAlbumAndTrash

echo "== export"
cli -- export $common --out /work/out >"$work/export1.log" 2>&1 || { cat "$work/export1.log"; exit 1; }
tail -3 "$work/export1.log"
gotest TestE2ECheckExport
cli -- export $common --out /work/out >"$work/export2.log" 2>&1 || { cat "$work/export2.log"; exit 1; }
grep -q "Exported 0 new, 3 already in the folder" "$work/export2.log" || { cat "$work/export2.log"; echo "FAIL: second export fetched again"; exit 1; }
echo "second export: nothing new"

echo "== export, interrupted, then continued"
cli -- import $common /work/big >"$work/import2.log" 2>&1 || { cat "$work/import2.log"; exit 1; }
docker run -d --name "$project-export" --network "$net" -v "$work:/work" golang:1.27-alpine \
  /work/cipherfilm export $common --out /work/out --parallel 1 >/dev/null
caught=0
for _ in $(seq 1 1000); do
  if ls "$work"/out/.cipherfilm-export/partial/*.n >/dev/null 2>&1; then caught=1; break; fi
  sleep 0.01
done
# a local server is too fast to stop by hand mid-file: freeze it (the download hangs as on a dead line), then stop the run
$C pause proxy >/dev/null 2>&1
sleep 1
docker kill -s TERM "$project-export" >/dev/null 2>&1 || true
$C unpause proxy >/dev/null 2>&1
code=$(docker wait "$project-export")
docker logs "$project-export" 2>&1 | tr '\r' '\n' | grep -v '^\s*$' | tail -3
docker rm "$project-export" >/dev/null
[ "$caught" = 1 ] && [ "$code" = 130 ] || { echo "FAIL: the export was not caught mid-file (caught $caught, exit code $code)"; exit 1; }
cli -- export $common --out /work/out --include-trash >"$work/export3.log" 2>&1 || { cat "$work/export3.log"; exit 1; }
tail -3 "$work/export3.log"
grep -q "Exported 2 new, 3 already in the folder, 0 failed (of 5). 1 continued" "$work/export3.log" || { echo "FAIL: not continued"; exit 1; }
gotest TestE2ECheckExport -e CF_BIG=1 -e CF_TRASH=1
gotest TestE2ENoCLISession

echo "== two-step sign-in: the code on standard input"
gotest TestE2EEnableTOTP
gotest TestE2ETOTPCode
cli -i -- export $common --out /work/out --include-trash <"$work/code" >"$work/export4.log" 2>&1 || { cat "$work/export4.log"; exit 1; }
grep -q "Exported 0 new, 5 already in the folder" "$work/export4.log" || { cat "$work/export4.log"; echo "FAIL: export with two-step sign-in"; exit 1; }
echo "export with an authenticator code: fine"
gotest TestE2ENoCLISession
echo "every run signed out"
echo "cipherfilm CLI end-to-end test passed"
