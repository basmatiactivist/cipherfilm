package main

import (
	"encoding/json"
	"sync"
	"time"
)

// ---- round trips, results, link intents (in memory) ----

type ssoFlow struct {
	bind, nonce, verifier, redirect string // bind: SHA-256 of the cookie that started it
	issuer, clientID                string // the configuration it was started with
	app, appState, appChallenge     string // the Android app's request: which app, its state, its challenge
	linkUser                        string // a link asked for under Account (ssoLinkStart)
	source                          string // who started it (challengeSource): its share of the store is capped
	expires                         time.Time
}

func (f *ssoFlow) heldBy() (string, string) { return f.source, "" }
func (f *ssoFlow) expiry() time.Time        { return f.expires }

type ssoResult struct {
	kind              string // "signin", "link" (an account with this verified e-mail, not linked yet), "signup"
	userID, email     string
	issuer, subject   string
	admin             *bool // in the admin groups; nil when none are set
	app, appChallenge string
	claimed           bool   // its code was exchanged for a token (ssoClaim)
	conf              string // the settings it was decided under (ssoConfKey): used only while they are in force
	source            string // whose callback made it (challengeSource): its share of the store is capped
	expires           time.Time
}

func (r *ssoResult) heldBy() (string, string) { return r.source, r.issuer + "\x00" + r.subject }
func (r *ssoResult) expiry() time.Time        { return r.expires }

// ssoConfKey sums up the settings an SSO result is decided under (who may sign in, who is an administrator, whether
// sign-up is open): a result made under other settings is not used (ssoBeforeSession, ssoSignup).
func ssoConfKey(c *ssoConfig) string {
	b, _ := json.Marshal([]any{c.Issuer, c.ClientID, c.GroupsClaim, c.AllowedGroups, c.AdminGroups, c.Signup, c.Mode, c.SecondStep})
	return sha256hex(string(b))
}

type ssoIntent struct {
	userID, sessHash string
	expires          time.Time
}

// ssoAppStart is an Android app's request to start a round trip (ssoAppBegin), made by the app itself (a JSON POST,
// which no other site can send or read): the browser's start takes it by its one-time token.
type ssoAppStart struct {
	app, appState, appChallenge string
	source                      string
	expires                     time.Time
}

func (s *ssoAppStart) heldBy() (string, string) { return s.source, "" }
func (s *ssoAppStart) expiry() time.Time        { return s.expires }

type ssoStore struct {
	mu      sync.Mutex
	flows   map[string]*ssoFlow     // SHA-256 of the state ->
	results map[string]*ssoResult   // SHA-256 of the code, the result cookie or the token ->
	intents map[string]*ssoIntent   // SHA-256 of a link intent ->
	apps    map[string]*ssoAppStart // SHA-256 of an app's start token ->
}

func newSSOStore() *ssoStore {
	return &ssoStore{flows: map[string]*ssoFlow{}, results: map[string]*ssoResult{}, intents: map[string]*ssoIntent{}, apps: map[string]*ssoAppStart{}}
}

func (s *ssoStore) sweep(now time.Time) {
	sweepMap(s.flows, func(f *ssoFlow) bool { return now.After(f.expires) })
	sweepMap(s.results, func(r *ssoResult) bool { return now.After(r.expires) })
	sweepMap(s.intents, func(i *ssoIntent) bool { return now.After(i.expires) })
	sweepMap(s.apps, func(x *ssoAppStart) bool { return now.After(x.expires) })
}

func (s *ssoStore) addAppStart(k string, x *ssoAppStart, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweep(now)
	return putHeld(s.apps, k, x, ssoEntriesMax, ssoPerSource, 0)
}

// takeAppStart: single use, whatever comes of it.
func (s *ssoStore) takeAppStart(k string, now time.Time) *ssoAppStart {
	s.mu.Lock()
	defer s.mu.Unlock()
	x := s.apps[k]
	delete(s.apps, k)
	if x == nil || now.After(x.expires) {
		return nil
	}
	return x
}

func (s *ssoStore) addFlow(k string, f *ssoFlow, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweep(now)
	return putHeld(s.flows, k, f, ssoEntriesMax, ssoPerSource, 0)
}

// takeFlow: single use, whatever comes of it.
func (s *ssoStore) takeFlow(k string, now time.Time) *ssoFlow {
	s.mu.Lock()
	defer s.mu.Unlock()
	f := s.flows[k]
	delete(s.flows, k)
	if f == nil || now.After(f.expires) {
		return nil
	}
	return f
}

func (s *ssoStore) addResult(k string, r *ssoResult, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweep(now)
	return putHeld(s.results, k, r, ssoEntriesMax, ssoPerSource, ssoPerSubject)
}

// takeResult removes and returns the result under k when ok says it is the one asked for; otherwise it stays.
func (s *ssoStore) takeResult(k string, now time.Time, ok func(*ssoResult) bool) *ssoResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.results[k]
	if r == nil || now.After(r.expires) {
		delete(s.results, k)
		return nil
	}
	if !ok(r) {
		return nil
	}
	delete(s.results, k)
	return r
}

// peekResult calls ok with the result under k while holding the lock; the result stays.
func (s *ssoStore) peekResult(k string, now time.Time, ok func(*ssoResult) bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.results[k]
	if r == nil || now.After(r.expires) {
		return false
	}
	return ok(r)
}

func (s *ssoStore) addIntent(k string, i *ssoIntent, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweep(now)
	if len(s.intents) >= ssoEntriesMax {
		return false
	}
	s.intents[k] = i
	return true
}

func (s *ssoStore) takeIntent(k string, now time.Time) *ssoIntent {
	s.mu.Lock()
	defer s.mu.Unlock()
	i := s.intents[k]
	delete(s.intents, k)
	if i == nil || now.After(i.expires) {
		return nil
	}
	return i
}

// dropUser forgets what is open for an account (deleted, disabled, its link removed).
func (s *ssoStore) dropUser(userID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sweepMap(s.results, func(r *ssoResult) bool { return r.userID == userID })
	sweepMap(s.intents, func(i *ssoIntent) bool { return i.userID == userID })
	sweepMap(s.flows, func(f *ssoFlow) bool { return f.linkUser == userID })
}
