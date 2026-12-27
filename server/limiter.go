package main

import (
	"slices"
	"sync"
	"time"
)

// limiter counts failures per key within a window; blocks once max is reached.
// In-memory: fine for a single instance; resets on restart.
type limiter struct {
	mu     sync.Mutex
	window time.Duration
	max    int
	m      map[string]*entry
	now    func() time.Time
	swept  time.Time // last sweep of expired entries
	keys   int       // most entries kept at once; 0: no bound (keys of accounts or sessions, see newSourceLimiter)
}

// limiterKeys bounds the keys a limiter keyed by the client's source keeps within a window (newSourceLimiter), so a
// flood of new keys (a new e-mail address with every request, from many sources) can't grow the server's memory
// without end. When that many are counted, expired ones go first, then the oldest (those whose window ends soonest)
// make room: refusing new keys instead would let such a flood turn away every sign-in from a new browser. Dropping
// an entry gives its count back, so these limiters only hold counts that someone with many sources could multiply
// anyway; the limits that matter against guessing from many sources are kept by account or session (the second-step
// codes, the known browsers, the password proofs) in limiters without that bound, which can't be flooded: their keys
// are as many as the accounts and their sessions.
const limiterKeys = 100000

type entry struct {
	count int
	reset time.Time
}

// newLimiter is a limiter whose keys name an account or a session: as many as those, so no bound.
func newLimiter(window time.Duration, max int) *limiter {
	return &limiter{window: window, max: max, m: map[string]*entry{}, now: time.Now}
}

// newSourceLimiter is a limiter whose keys include the client's source (or an e-mail address it sends): bounded at
// limiterKeys, the oldest going first.
func newSourceLimiter(window time.Duration, max int) *limiter {
	l := newLimiter(window, max)
	l.keys = limiterKeys
	return l
}

func (l *limiter) allowed(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.m[key]
	if e == nil || l.now().After(e.reset) {
		return true
	}
	return e.count < l.max
}

func (l *limiter) fail(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	t := l.now()
	l.sweep(t)
	l.entry(key, t).count++
}

// entry is key's entry in the current window, made if needed (making room first when the limiter is full).
func (l *limiter) entry(key string, t time.Time) *entry {
	e := l.m[key]
	if e != nil && !t.After(e.reset) {
		return e
	}
	if e == nil && l.keys > 0 && len(l.m) >= l.keys {
		l.makeRoom(t)
	}
	e = &entry{reset: t.Add(l.window)}
	l.m[key] = e
	return e
}

// makeRoom drops the expired entries of a full limiter and, if that isn't enough to bring it below 7/8 of its bound,
// the oldest ones as well (those whose window ends soonest), in one pass: each pass walks the map under the lock, so it
// frees room for many new keys at once rather than for one.
func (l *limiter) makeRoom(t time.Time) {
	l.drop(t)
	target := l.keys - l.keys/8
	if len(l.m) < target {
		return
	}
	resets := make([]int64, 0, len(l.m))
	for _, e := range l.m {
		resets = append(resets, e.reset.UnixNano())
	}
	slices.Sort(resets)
	cut := resets[len(resets)-target] // keep the newest target entries
	for k, e := range l.m {
		if e.reset.UnixNano() < cut {
			delete(l.m, k)
		}
	}
	for k, e := range l.m { // ties with the cut, as far as needed
		if len(l.m) < target {
			break
		}
		if e.reset.UnixNano() == cut {
			delete(l.m, k)
		}
	}
}

// sweep drops expired entries once the map is large, at most once a minute: a sweep walks the whole map under the
// lock, and doing that on every call would make each request as slow as the number of sources seen.
func (l *limiter) sweep(t time.Time) {
	if len(l.m) <= 10000 || t.Sub(l.swept) < time.Minute {
		return
	}
	l.drop(t)
}

func (l *limiter) drop(t time.Time) {
	l.swept = t
	for k, e := range l.m {
		if t.After(e.reset) {
			delete(l.m, k)
		}
	}
}

func (l *limiter) clear(key string) {
	l.mu.Lock()
	delete(l.m, key)
	l.mu.Unlock()
}

// take atomically counts one attempt for key and reports whether it was within the limit. Unlike allowed()+fail(),
// concurrent requests cannot all pass the check before any of them is counted.
func (l *limiter) take(key string) bool {
	_, ok := l.takeIn(key)
	return ok
}

// takeIn is take, also saying which window the attempt was counted in (its entry's reset), for giveIn.
func (l *limiter) takeIn(key string) (time.Time, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	t := l.now()
	l.sweep(t)
	e := l.entry(key, t)
	if e.count >= l.max {
		return time.Time{}, false
	}
	e.count++
	return e.reset, true
}

// give returns one counted attempt (used to refund a successful or rejected request). An entry whose count is back
// at 0 goes: it counts nothing, and refunded attempts must not leave keys behind.
func (l *limiter) give(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.giveLocked(key, time.Time{})
}

// giveIn returns an attempt takeIn counted, only to the window it was counted in: once that window has ended (the
// request waited across its end), the entry under the key is a new window's, whose count holds other attempts, and
// lowering it would give a guess more.
func (l *limiter) giveIn(key string, reset time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.giveLocked(key, reset)
}

func (l *limiter) giveLocked(key string, reset time.Time) {
	e := l.m[key]
	if e == nil || e.count <= 0 || (!reset.IsZero() && !e.reset.Equal(reset)) {
		return
	}
	if e.count--; e.count == 0 {
		delete(l.m, key)
	}
}

// slot is one limiter bucket an attempt must fit into; clearOnOK resets it on success, otherwise it is refunded.
type slot struct {
	l         *limiter
	key       string
	clearOnOK bool
}

// attempt: the slots it was counted in, and the window of each (resets[i] for slots[i]): a refund goes only there.
type attempt struct {
	slots  []slot
	resets []time.Time
}

// reserve counts the attempt in every bucket before the expensive credential check runs. If any bucket is full,
// everything already counted is refunded and ok is false.
func reserve(slots ...slot) (*attempt, bool) {
	at := &attempt{}
	for _, s := range slots {
		reset, ok := s.l.takeIn(s.key)
		if !ok {
			at.refund()
			return nil, false
		}
		at.slots = append(at.slots, s)
		at.resets = append(at.resets, reset)
	}
	return at, true
}

// refund returns the attempt to every bucket, for a request that was turned away before anything was checked.
func (at *attempt) refund() {
	for i, s := range at.slots {
		s.l.giveIn(s.key, at.resets[i])
	}
}

// success is called after the credential was verified: per-account buckets reset, shared buckets are refunded.
func (at *attempt) success() {
	for i, s := range at.slots {
		if s.clearOnOK {
			s.l.clear(s.key)
		} else {
			s.l.giveIn(s.key, at.resets[i])
		}
	}
}
