package main

import "time"

// The in-memory stores of short-lived entries (passkey challenges, single sign-on round trips, results and link
// intents) share these: sweeping out what expired, and the source-fair cap that keeps a flood from one source from
// shutting out the others.

func sweepMap[T any](m map[string]*T, expired func(*T) bool) {
	for k, v := range m {
		if expired(v) {
			delete(m, k)
		}
	}
}

// held is what the flood-capped in-memory stores hold (passkey challenges, single sign-on round trips and results):
// whose it is (a source, and for a single sign-on result the IdP's account) and until when.
type held interface {
	heldBy() (source, subject string)
	expiry() time.Time
}

// putHeld stores v under k in m (swept already): a source holds at most perSource entries and an IdP account at most
// perSubject (0: no such cap), a newer one replacing its oldest. When m holds max, the new one takes the place of the
// oldest of the source that holds the most, as long as that is more than the new one's source holds: so many sources
// filling the store never shut out another source, they only end up with equal shares. One that replaced an entry of
// its own source or account needs no more room, even in a store over max. False only when no source holds more than
// the new one's.
func putHeld[T held](m map[string]T, k string, v T, max, perSource, perSubject int) bool {
	src, sub := v.heldBy()
	oldest := func(match func(T) bool) (string, int) {
		o, n := "", 0
		for key, x := range m {
			if match(x) {
				if n++; n == 1 || x.expiry().Before(m[o].expiry()) {
					o = key
				}
			}
		}
		return o, n
	}
	bySource := func(s string) func(T) bool { return func(x T) bool { xs, _ := x.heldBy(); return xs == s } }
	evicted := false // the new one took the place of one of its own: the store doesn't grow
	if sub != "" && perSubject > 0 {
		for {
			o, n := oldest(func(x T) bool { _, xs := x.heldBy(); return xs == sub })
			if n < perSubject {
				break
			}
			delete(m, o)
			evicted = true
		}
	}
	for {
		o, n := oldest(bySource(src))
		if n < perSource {
			break
		}
		delete(m, o)
		evicted = true
	}
	if !evicted && len(m) >= max {
		counts := map[string]int{}
		for _, x := range m {
			s, _ := x.heldBy()
			counts[s]++
		}
		heavy, most := "", -1
		for s, n := range counts {
			if n > most || (n == most && s < heavy) {
				heavy, most = s, n
			}
		}
		if most <= counts[src] {
			return false
		}
		o, _ := oldest(bySource(heavy))
		delete(m, o)
	}
	m[k] = v
	return true
}
