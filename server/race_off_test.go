//go:build !race

package main

// raceDetector: the tests run with -race, which makes the server several times slower (timing limits are looser).
const raceDetector = false
