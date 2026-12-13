package guardapi

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

func setup(t *testing.T) (*Preparer, *fakeChain, Fixture) {
	t.Helper()
	chain, f := newFixture()
	return NewPreparer(f.Program, NewReader(chain, time.Minute), curatedSet(t)), chain, f
}

func policyReq(f Fixture, in, out guardcheck.Pubkey) Request {
	p := f.Policy
	return Request{Policy: &p, InMint: in, OutMint: out, InAmount: 1_000_000_000, MinOut: 150_000_000}
}

func u16(v uint16) *uint16 { return &v }

func mustPrepare(t *testing.T, s *Preparer, req Request) *Prepared {
	t.Helper()
	p, fe := s.Prepare(context.Background(), req)
	if fe != nil {
		t.Fatalf("Prepare: %d %s: %s", fe.Status, fe.Code, fe.Message)
	}
	return p
}

func wantErr(t *testing.T, s *Preparer, req Request, bind bool, status int, code string) *Error {
	t.Helper()
	_, fe := s.Prepare(context.Background(), req)
	if fe == nil {
		t.Fatalf("Prepare succeeded, want %d %s", status, code)
	}
	if fe.Status != status || fe.Code != code {
		t.Fatalf("Prepare: %d %s (%s), want %d %s", fe.Status, fe.Code, fe.Message, status, code)
	}
	return fe
}

func TestPolicyOrderPicksTheAggregateCheck(t *testing.T) {
	s, _, f := setup(t)
	p := mustPrepare(t, s, policyReq(f, SOL, USDC))
	if p.Choice.Key != (guardcheck.TemplateKey{Family: 1, Version: 1, Variant: 0}) || p.Choice.Entry != 0 {
		t.Fatalf("choice %+v entry %d", p.Choice.Key, p.Choice.Entry)
	}
	if p.Quorum != 3 || p.Policy == nil || p.Policy.MinSignatures != 3 {
		t.Fatalf("quorum %d", p.Quorum)
	}
	if p.Decimals != (guardcheck.Decimals{In: 9, Out: 6}) {
		t.Fatalf("decimals %+v", p.Decimals)
	}
	if p.Rendered.SourceID != guardcheck.SourceID(p.Rendered.Canonical) {
		t.Fatal("source ID is not keccak of the canonical bytes")
	}
	if !slices.Equal(p.Rendered.Secrets, []string{"CG_KEY"}) {
		t.Fatalf("secrets %v", p.Rendered.Secrets)
	}
	if !strings.Contains(string(p.Rendered.Canonical), SOL.String()) {
		t.Fatal("canonical lacks the in mint")
	}
	// The same as rendering the choice directly.
	want, err := guardcheck.RenderChoice(p.Choice, p.Named, p.Decimals)
	if err != nil || want.SourceID != p.Rendered.SourceID {
		t.Fatalf("direct render %v", err)
	}
}

func TestHintedPoolCheckForAnUnlistedToken(t *testing.T) {
	s, _, f := setup(t)
	req := policyReq(f, USDC, Pump)
	req.Family = u16(2)
	p := mustPrepare(t, s, req)
	if p.Choice.Key != (guardcheck.TemplateKey{Family: 2, Version: 1, Variant: 3}) || p.Choice.Entry != 1 || p.Choice.Hint == nil {
		t.Fatalf("choice %+v entry %d hint %v", p.Choice.Key, p.Choice.Entry, p.Choice.Hint)
	}
	if p.Choice.Params != [8]uint32{150, 1000, 60, 50000, 200, 10, 0, 0} {
		t.Fatalf("params %v", p.Choice.Params)
	}
	if !strings.Contains(string(p.Rendered.Canonical), p.Choice.Hint.Keys[0].String()) {
		t.Fatal("the pool from the hint is not in the source")
	}
	// Without the family filter the policy's first entry (cg.aggregate, no hint needed) wins.
	req.Family = nil
	if p := mustPrepare(t, s, req); p.Choice.Key.Family != 1 {
		t.Fatalf("family %d", p.Choice.Key.Family)
	}
}

func TestNoApplicableCheck(t *testing.T) {
	s, _, f := setup(t)
	// cg.pool variant 3 needs the other mint not to be the hint's counter (SOL); variant 2 is not published.
	req := policyReq(f, SOL, Pump)
	req.Family = u16(2)
	fe := wantErr(t, s, req, false, http.StatusUnprocessableEntity, "no_applicable_check")
	if !strings.Contains(fe.Message, "cg.pool v1") {
		t.Fatalf("message %q", fe.Message)
	}
	// No hint for either mint.
	req = policyReq(f, SOL, USDC)
	req.Family = u16(2)
	wantErr(t, s, req, false, http.StatusUnprocessableEntity, "no_applicable_check")
	// A family the policy has no entry for.
	req.Family = u16(7)
	wantErr(t, s, req, false, http.StatusUnprocessableEntity, "no_applicable_check")
}

func TestUnfinalizedTemplateIsSkipped(t *testing.T) {
	s, chain, f := setup(t)
	data := chain.Data(f.AggTpl)
	data[TemplateFinalizedOffset] = 0
	chain.Put(f.AggTpl, f.Program, data)
	// The aggregate entry has no usable template: the pool entry applies to a hinted swap.
	p := mustPrepare(t, s, policyReq(f, USDC, Pump))
	if p.Choice.Key.Family != 2 {
		t.Fatalf("family %d", p.Choice.Key.Family)
	}
	fe := wantErr(t, s, policyReq(f, SOL, USDC), false, http.StatusUnprocessableEntity, "no_applicable_check")
	if !strings.Contains(fe.Message, "no published template") {
		t.Fatalf("message %q", fe.Message)
	}
}

func TestTemplateOfAnotherProgramIsIgnored(t *testing.T) {
	s, chain, f := setup(t)
	chain.Put(f.AggTpl, TokenProgram, chain.Data(f.AggTpl))
	wantErr(t, s, policyReq(f, SOL, USDC), false, http.StatusUnprocessableEntity, "no_applicable_check")
}

func TestAliasRendersTheRealMint(t *testing.T) {
	s, _, f := setup(t)
	p := mustPrepare(t, s, policyReq(f, TestUSDC, SOL))
	if p.Named.InMint != USDC || p.Named.OutMint != SOL {
		t.Fatalf("named %s -> %s", p.Named.InMint, p.Named.OutMint)
	}
	if strings.Contains(string(p.Rendered.Canonical), TestUSDC.String()) {
		t.Fatal("the test mint is in the source")
	}
	// A test mint aliased to the other side of the swap is the same mint.
	wantErr(t, s, policyReq(f, TestUSDC, USDC), false, http.StatusBadRequest, "same_mint")
}

func TestAliasOfAnotherMintIsIgnored(t *testing.T) {
	s, chain, f := setup(t)
	// The alias account of TestUSDC copied to Unknown's alias address names TestUSDC, not Unknown.
	chain.Put(guardcheck.AliasPDA(f.Program, Unknown), f.Program, chain.Data(f.Alias))
	p := mustPrepare(t, s, policyReq(f, Unknown, SOL))
	if p.Named.InMint != Unknown {
		t.Fatalf("named %s", p.Named.InMint)
	}
}

func TestQuorum(t *testing.T) {
	s, _, f := setup(t)
	req := policyReq(f, SOL, USDC)
	req.SignaturesRequired = 2
	wantErr(t, s, req, false, http.StatusBadRequest, "quorum_below_policy")
	req.SignaturesRequired = 5
	if p := mustPrepare(t, s, req); p.Quorum != 5 {
		t.Fatalf("quorum %d", p.Quorum)
	}
}

func TestPolicyRefusals(t *testing.T) {
	t.Run("paused policy", func(t *testing.T) {
		s, chain, f := setup(t)
		data := chain.Data(f.Policy)
		data[PolicyPausedOffset] = 1
		chain.Put(f.Policy, f.Program, data)
		wantErr(t, s, policyReq(f, SOL, USDC), false, http.StatusConflict, "policy_paused")
	})
	t.Run("paused guard", func(t *testing.T) {
		s, chain, f := setup(t)
		data := chain.Data(f.Config)
		data[ConfigPausedOffset] = 1
		chain.Put(f.Config, f.Program, data)
		wantErr(t, s, policyReq(f, SOL, USDC), false, http.StatusConflict, "guard_paused")
	})
	t.Run("no config", func(t *testing.T) {
		s, chain, f := setup(t)
		chain.Delete(f.Config)
		wantErr(t, s, policyReq(f, SOL, USDC), false, http.StatusNotFound, "guard_not_found")
	})
	t.Run("no policy", func(t *testing.T) {
		s, chain, f := setup(t)
		chain.Delete(f.Policy)
		wantErr(t, s, policyReq(f, SOL, USDC), false, http.StatusNotFound, "policy_not_found")
	})
	t.Run("policy of another program", func(t *testing.T) {
		s, chain, f := setup(t)
		chain.Put(f.Policy, TokenProgram, chain.Data(f.Policy))
		wantErr(t, s, policyReq(f, SOL, USDC), false, http.StatusNotFound, "policy_not_found")
	})
	t.Run("policy data away from its address", func(t *testing.T) {
		s, chain, f := setup(t)
		elsewhere := Unknown
		chain.Put(elsewhere, f.Program, chain.Data(f.Policy))
		req := policyReq(f, SOL, USDC)
		req.Policy = &elsewhere
		wantErr(t, s, req, false, http.StatusNotFound, "policy_not_found")
	})
	t.Run("not a policy", func(t *testing.T) {
		s, _, f := setup(t)
		req := policyReq(f, SOL, USDC)
		req.Policy = &f.Config
		wantErr(t, s, req, false, http.StatusNotFound, "policy_not_found")
	})
}

func TestMintRefusals(t *testing.T) {
	missing := guardcheck.MustPubkey("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU")
	uninit := mintData(6)
	uninit[45] = 0
	for _, c := range []struct {
		name   string
		owner  guardcheck.Pubkey
		data   []byte
		status int
		code   string
	}{
		{"missing", guardcheck.Pubkey{}, nil, http.StatusUnprocessableEntity, "mint_not_found"},
		{"not a token program", guardcheck.Pubkey{1}, mintData(6), http.StatusUnprocessableEntity, "mint_not_found"},
		{"uninitialized", TokenProgram, uninit, http.StatusUnprocessableEntity, "mint_not_found"},
		{"short", TokenProgram, mintData(6)[:60], http.StatusUnprocessableEntity, "mint_not_found"},
		{"too many decimals", TokenProgram, mintData(12), http.StatusUnprocessableEntity, "render_failed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			s, chain, f := setup(t)
			if c.data != nil {
				chain.Put(missing, c.owner, c.data)
			}
			wantErr(t, s, policyReq(f, missing, USDC), false, c.status, c.code)
		})
	}
}

func TestRequestRefusals(t *testing.T) {
	s, _, f := setup(t)
	req := policyReq(f, SOL, SOL)
	wantErr(t, s, req, false, http.StatusBadRequest, "same_mint")
	req = policyReq(f, SOL, USDC)
	req.InAmount = 0
	wantErr(t, s, req, false, http.StatusBadRequest, "zero_amount")
	req = policyReq(f, SOL, USDC)
	req.Advisory = &guardcheck.CheckEntry{Family: 1, TemplateVersion: 1}
	wantErr(t, s, req, false, http.StatusBadRequest, "bad_request")
	req.Policy, req.Advisory = nil, nil
	wantErr(t, s, req, false, http.StatusBadRequest, "bad_request")
}

func TestAdvisoryCheck(t *testing.T) {
	s, _, f := setup(t)
	req := Request{InMint: SOL, OutMint: USDC, InAmount: 1_000_000_000, MinOut: 150_000_000,
		Advisory: &guardcheck.CheckEntry{Family: 1, TemplateVersion: 1, Params: [8]uint32{150, 1000, 60, 1000000, 10}}}
	p := mustPrepare(t, s, req)
	if p.Policy != nil || p.Quorum != DefaultAdvisoryQuorum || p.Choice.Key.Family != 1 {
		t.Fatalf("policy %v quorum %d", p.Policy, p.Quorum)
	}
	// The same entry as the fixture policy's first: the same source.
	pp := mustPrepare(t, s, policyReq(f, SOL, USDC))
	if pp.Rendered.SourceID != p.Rendered.SourceID {
		t.Fatal("advisory and policy renders differ")
	}
	req.Advisory.Params[0] = 10_000
	wantErr(t, s, req, false, http.StatusBadRequest, "bad_request")
	req.Advisory.Params[0], req.Advisory.TemplateVersion = 150, 9
	wantErr(t, s, req, false, http.StatusUnprocessableEntity, "no_applicable_check")
}

func TestChainUnavailable(t *testing.T) {
	s, chain, f := setup(t)
	chain.Err = errors.New("boom")
	fe := wantErr(t, s, policyReq(f, SOL, USDC), false, http.StatusServiceUnavailable, "chain_unavailable")
	if fe.RetryAfter == "" {
		t.Fatal("no Retry-After")
	}
	chain.Err = context.Canceled
	wantErr(t, s, policyReq(f, SOL, USDC), false, 499, "canceled")
}

func TestReaderCaches(t *testing.T) {
	chain, f := newFixture()
	reader := NewReader(chain, time.Hour)
	s := NewPreparer(f.Program, reader, curatedSet(t))
	req := policyReq(f, SOL, USDC)
	mustPrepare(t, s, req)
	calls := chain.Calls
	if calls != 2 {
		t.Fatalf("first prepare made %d chain calls, want 2 (accounts, then templates and hints)", calls)
	}
	mustPrepare(t, s, req)
	if chain.Calls != calls {
		t.Fatalf("a repeat within the TTL read the chain again (%d calls)", chain.Calls)
	}

	// With no TTL to speak of, accounts are read again but the finalized template is kept.
	chain, f = newFixture()
	reader = NewReader(chain, time.Nanosecond)
	s = NewPreparer(f.Program, reader, curatedSet(t))
	mustPrepare(t, s, req)
	time.Sleep(time.Millisecond)
	mustPrepare(t, s, req)
	if chain.Reads[f.Policy] != 2 || chain.Reads[f.AggTpl] != 1 {
		t.Fatalf("policy read %d times, template %d", chain.Reads[f.Policy], chain.Reads[f.AggTpl])
	}
}

// TestPolicyWithoutChecks: a policy with no check entries (the program keeps 1 to 4, but the bytes are
// read, not trusted) is a 422 with or without a family filter, never a panic.
func TestPolicyWithoutChecks(t *testing.T) {
	s, chain, f := setup(t)
	data := chain.Data(f.Policy)
	const countAt = 8 + 32 + 8 + 32 + 1 + 1 + 1 // owner, id, agent, paused, bump, vault_bump
	p, err := guardcheck.DecodePolicy(data)
	if err != nil {
		t.Fatal(err)
	}
	entryLen := 2 + 4 + 4*len(guardcheck.Params{})
	empty := append(append(append([]byte(nil), data[:countAt]...), 0, 0, 0, 0), data[countAt+4+len(p.Checks)*entryLen:]...)
	if q, err := guardcheck.DecodePolicy(empty); err != nil || len(q.Checks) != 0 || q.MinSignatures != p.MinSignatures {
		t.Fatalf("emptied policy %+v: %v", q, err)
	}
	chain.Put(f.Policy, f.Program, empty)
	fe := wantErr(t, s, policyReq(f, SOL, USDC), false, http.StatusUnprocessableEntity, "no_applicable_check")
	if !strings.Contains(fe.Message, "no check entries") {
		t.Fatalf("message %q", fe.Message)
	}
	req := policyReq(f, SOL, USDC)
	req.Family = u16(1)
	wantErr(t, s, req, false, http.StatusUnprocessableEntity, "no_applicable_check")
}

func TestOpenAccounts(t *testing.T) {
	s, chain, f := setup(t)
	p := mustPrepare(t, s, policyReq(f, SOL, USDC))
	a := p.Accounts
	if a.Template != f.AggTpl || a.Hint != nil || a.InAlias != nil || a.OutAlias != nil {
		t.Fatalf("aggregate accounts %+v", a)
	}
	if a.InTokenProgram != TokenProgram || a.OutTokenProgram != TokenProgram {
		t.Fatalf("token programs %s %s", a.InTokenProgram, a.OutTokenProgram)
	}

	// A hinted check names the hint the render used, at its PDA.
	req := policyReq(f, USDC, Pump)
	req.Family = u16(2)
	a = mustPrepare(t, s, req).Accounts
	if a.Template != f.PoolTpl || a.Hint == nil || *a.Hint != f.PumpHint {
		t.Fatalf("pool accounts %+v", a)
	}

	// An aliased mint names its alias; a mint whose alias account names another mint does not.
	a = mustPrepare(t, s, policyReq(f, TestUSDC, SOL)).Accounts
	if a.InAlias == nil || *a.InAlias != f.Alias || a.OutAlias != nil {
		t.Fatalf("alias accounts %+v", a)
	}
	a = mustPrepare(t, s, policyReq(f, SOL, TestUSDC)).Accounts
	if a.OutAlias == nil || *a.OutAlias != f.Alias || a.InAlias != nil {
		t.Fatalf("out alias accounts %+v", a)
	}
	chain.Put(guardcheck.AliasPDA(f.Program, Unknown), f.Program, chain.Data(f.Alias))
	if a = mustPrepare(t, s, policyReq(f, Unknown, SOL)).Accounts; a.InAlias != nil {
		t.Fatalf("foreign alias passed %+v", a)
	}

	// A Token-2022 mint names its own program.
	s, chain, f = setup(t)
	chain.Put(USDC, token2022Program, chain.Data(USDC))
	if a = mustPrepare(t, s, policyReq(f, SOL, USDC)).Accounts; a.OutTokenProgram != token2022Program || a.InTokenProgram != TokenProgram {
		t.Fatalf("token-2022 accounts %+v", a)
	}
}
