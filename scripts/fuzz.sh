#!/bin/sh
# Runs every Go fuzz target (func FuzzX in a _test.go file) of the given modules, one after the other, each for the
# same time budget. A target that finds a failing input fails, and Go writes that input to
# <package>/testdata/fuzz/FuzzX/<hash>: commit it (it becomes a seed that `go test` runs every time) once the bug is
# fixed. The remaining targets still run; the exit status is 1 if any target failed.
#   scripts/fuzz.sh [-t 3m] server tools/decrypt tools/upload
# Used by `make fuzz` (Docker, 30s per target) and .github/workflows/fuzz.yml (weekly, 3m per target).
set -eu
time=30s
if [ "${1:-}" = -t ]; then time=$2; shift 2; fi
[ $# -gt 0 ] || { echo "usage: scripts/fuzz.sh [-t 3m] MODULE_DIR..."; exit 2; }
root=$(pwd)
failed=""
n=0
for mod in "$@"; do
	cd "$root/$mod"
	for pkg in $(go list ./...); do
		# -list prints the matching names, then "ok <package> ..."
		for target in $(go test -list '^Fuzz' "$pkg" | grep '^Fuzz' || true); do
			n=$((n + 1))
			echo "== $pkg $target ($time)"
			if ! go test -run '^$' -fuzz "^$target\$" -fuzztime "$time" "$pkg"; then
				failed="$failed $mod:$target"
			fi
		done
	done
done
[ "$n" -gt 0 ] || { echo "no fuzz targets found"; exit 1; }
if [ -n "$failed" ]; then
	echo "fuzzing found failing inputs in:$failed (see the testdata/fuzz/ folders)"
	exit 1
fi
echo "all $n fuzz targets ran for $time each without a failure"
