//go:build race

package main

// The race detector makes the code several times slower (argon2 most of all): tests that hold the server to a
// wall-clock budget scale it by this, so `go test -race` checks for races, not for speed.
const raceSlowdown = 10
