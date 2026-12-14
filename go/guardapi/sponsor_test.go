package guardapi

import (
	"crypto/ed25519"
	"testing"
	"time"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

func anySponsor(t *testing.T, listed []guardcheck.Pubkey, perDay, anyPerDay, anyTotal int) *Sponsor {
	t.Helper()
	_, key, _ := ed25519.GenerateKey(nil)
	s, err := NewSponsor(SponsorOptions{SubscriptionOwner: guardcheck.Pubkey{9}, DelegateKey: key, Policies: listed, PerDay: perDay, AnyPerDay: anyPerDay, AnyTotal: anyTotal})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestSponsorUnlistedPoliciesShareACap(t *testing.T) {
	demo, a, b := guardcheck.Pubkey{1}, guardcheck.Pubkey{2}, guardcheck.Pubkey{3}
	s := anySponsor(t, []guardcheck.Pubkey{demo}, 5, 2, 3)
	if !s.Covers(a) || !s.Covers(demo) || s.PerDayOf(a) != 2 || s.PerDayOf(demo) != 5 {
		t.Fatal("covers")
	}
	// a: its own cap of 2.
	for range 2 {
		if _, _, ok := s.Reserve(a); !ok {
			t.Fatal("a under its cap")
		}
	}
	if _, _, ok := s.Reserve(a); ok {
		t.Fatal("a over its cap")
	}
	// b: the shared cap of 3 leaves it one.
	if s.Remaining(b) != 1 || s.AnyRemaining() != 1 {
		t.Fatalf("remaining b %d, shared %d", s.Remaining(b), s.AnyRemaining())
	}
	rel, _, ok := s.Reserve(b)
	if !ok {
		t.Fatal("b under the shared cap")
	}
	if _, retry, ok := s.Reserve(b); ok || retry <= 0 {
		t.Fatal("b over the shared cap")
	}
	// The listed policy has its own cap, untouched by the shared one.
	for range 5 {
		if _, _, ok := s.Reserve(demo); !ok {
			t.Fatal("demo under its cap")
		}
	}
	// A released round goes back to both counts.
	rel()
	rel()
	if s.Remaining(b) != 1 || s.AnyRemaining() != 1 {
		t.Fatalf("after release: b %d, shared %d", s.Remaining(b), s.AnyRemaining())
	}
}

func TestSponsorUnlistedCapsResetDaily(t *testing.T) {
	a := guardcheck.Pubkey{2}
	s := anySponsor(t, nil, 0, 1, 0)
	now := time.Date(2026, 12, 14, 23, 59, 0, 0, time.UTC)
	s.now = func() time.Time { return now }
	if s.AnyTotal() != DefaultAnyPolicyTotalPerDay {
		t.Fatal("default total")
	}
	if _, _, ok := s.Reserve(a); !ok {
		t.Fatal("first")
	}
	if _, _, ok := s.Reserve(a); ok {
		t.Fatal("second, same day")
	}
	now = now.Add(2 * time.Minute)
	if _, _, ok := s.Reserve(a); !ok || s.AnyRemaining() != DefaultAnyPolicyTotalPerDay-1 {
		t.Fatal("next day")
	}
}

func TestSponsorWithoutAnyKeepsTheList(t *testing.T) {
	s := anySponsor(t, []guardcheck.Pubkey{{1}}, 0, 0, 0)
	if s.Covers(guardcheck.Pubkey{2}) || s.AnyPerDay() != 0 {
		t.Fatal("an unlisted policy is covered")
	}
	_, key, _ := ed25519.GenerateKey(nil)
	if _, err := NewSponsor(SponsorOptions{SubscriptionOwner: guardcheck.Pubkey{9}, DelegateKey: key}); err == nil {
		t.Fatal("no policies and no AnyPerDay")
	}
	if _, err := NewSponsor(SponsorOptions{SubscriptionOwner: guardcheck.Pubkey{9}, DelegateKey: key, AnyPerDay: -1}); err == nil {
		t.Fatal("negative cap")
	}
}
