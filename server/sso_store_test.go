package main

import (
	"fmt"
	"testing"
	"time"
)

// The round-trip and result stores share their room by source (and a result also by the IdP's account): one source,
// or one IdP account, holds only a few entries, a newer one replacing its oldest, and a full store makes room by
// taking from the source that holds the most. So many sources, or one IdP account from many sources, can't fill the
// store and keep everyone else from signing in with SSO.
func TestSSOStoresAreSharedBySource(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	s := newSSOStore()
	flow := func(src string, i int) *ssoFlow {
		return &ssoFlow{source: src, expires: now.Add(ssoFlowTTL + time.Duration(i)*time.Millisecond)}
	}
	for i := 0; i < 3*ssoPerSource; i++ {
		if !s.addFlow(fmt.Sprint("a", i), flow("1.2.3.4", i), now) {
			t.Fatal("one source refused")
		}
	}
	if len(s.flows) != ssoPerSource {
		t.Fatalf("one source holds %d round trips, want %d", len(s.flows), ssoPerSource)
	}
	if s.flows[fmt.Sprint("a", 3*ssoPerSource-1)] == nil || s.flows["a0"] != nil {
		t.Fatal("the oldest should go, the newest stay")
	}

	// results: also at most ssoPerSubject for one IdP account, whatever the sources
	res := func(src, sub string, i int) *ssoResult {
		return &ssoResult{issuer: "https://idp", subject: sub, source: src, expires: now.Add(ssoResultTTL + time.Duration(i)*time.Millisecond)}
	}
	for i := 0; i < 50; i++ {
		if !s.addResult(fmt.Sprint("r", i), res(fmt.Sprintf("10.0.%d.1", i), "attacker", i), now) {
			t.Fatal("refused")
		}
	}
	if len(s.results) != ssoPerSubject {
		t.Fatalf("one IdP account holds %d results, want %d", len(s.results), ssoPerSubject)
	}
	if !s.addResult("victim", res("192.0.2.1", "victim", 0), now) || s.results["victim"] == nil {
		t.Fatal("another person's result was refused")
	}
}

func TestSSOStoreFullMakesRoomFromTheLargestSource(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	m := map[string]*ssoFlow{}
	put := func(k, src string, i int) bool {
		return putHeld(m, k, &ssoFlow{source: src, expires: now.Add(time.Duration(i) * time.Second)}, 100, 20, 0)
	}
	// 5 sources at their cap fill it
	for s := 0; s < 5; s++ {
		for j := 0; j < 20; j++ {
			put(fmt.Sprintf("s%d-%d", s, j), fmt.Sprint("src", s), j)
		}
	}
	if len(m) != 100 {
		t.Fatalf("%d held", len(m))
	}
	// a new source still gets in, taking the oldest of the largest
	if !put("new", "person", 999) || m["new"] == nil || len(m) != 100 {
		t.Fatal("a new source was shut out of a full store")
	}
	counts := map[string]int{}
	for _, f := range m {
		counts[f.source]++
	}
	if counts["person"] != 1 || counts["src0"] != 19 {
		t.Fatalf("counts %v", counts)
	}
	// filling it again from many sources never shuts the person out: shares only even out
	for i := 0; i < 1000; i++ {
		put(fmt.Sprint("x", i), fmt.Sprint("many", i%50), 1000+i)
	}
	if !put("new2", "person", 5000) {
		t.Fatal("refused after the store filled up from many sources")
	}
	// refused only when nobody holds more than the new one's source
	m = map[string]*ssoFlow{}
	for i := 0; i < 100; i++ {
		put(fmt.Sprint("e", i), fmt.Sprint("even", i), i)
	}
	if put("again", "even0", 200) {
		t.Fatal("a source holding as much as any other took another's place")
	}
}
