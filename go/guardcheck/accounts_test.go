package guardcheck

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strconv"
	"testing"
)

type accountVectors struct {
	ProgramID string `json:"programId"`
	Accounts  []struct {
		Kind    string          `json:"kind"`
		Address string          `json:"address"`
		DataHex string          `json:"dataHex"`
		Fields  json.RawMessage `json:"fields"`
	} `json:"accounts"`
}

func loadAccounts(t *testing.T) accountVectors {
	t.Helper()
	raw, err := os.ReadFile("../../vectors/accounts.json")
	if err != nil {
		t.Fatal(err)
	}
	var v accountVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func keys(ks []Pubkey) []string {
	out := make([]string, len(ks))
	for i, k := range ks {
		out[i] = k.String()
	}
	return out
}

// fieldsOf decodes an account and lays its fields out as tests/tests/accounts.rs does, plus the
// address the decoded fields derive.
func fieldsOf(t *testing.T, program Pubkey, kind string, data []byte) (map[string]any, Pubkey) {
	t.Helper()
	u64 := func(v uint64) string { return strconv.FormatUint(v, 10) }
	switch kind {
	case "config":
		c, err := DecodeConfig(data)
		if err != nil {
			t.Fatal(err)
		}
		return map[string]any{"admin": c.Admin.String(), "curator": c.Curator.String(), "paused": c.Paused, "bump": c.Bump}, ConfigPDA(program)
	case "template":
		a, err := DecodeTemplateAccount(data)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := a.Decode(); err != nil {
			t.Fatal(err)
		}
		id := SourceID(a.Body) // keccak256 of the body bytes
		return map[string]any{
			"family": a.Family, "version": a.Version, "variant": a.Variant, "finalized": a.Finalized,
			"bump": a.Bump, "len": len(a.Body), "bodyKeccak": "0x" + hex.EncodeToString(id[:]),
		}, TemplatePDA(program, a.Family, a.Version, a.Variant)
	case "hint":
		h, err := DecodeHint(data)
		if err != nil {
			t.Fatal(err)
		}
		return map[string]any{
			"family": h.Family, "subject": h.Hint.Subject.String(), "counter": h.Hint.Counter.String(),
			"keys": keys(h.Hint.Keys[:]), "texts": h.Hint.Texts[:], "bump": h.Bump,
		}, HintPDA(program, h.Family, h.Hint.Subject)
	case "alias":
		a, err := DecodeMintAlias(data)
		if err != nil {
			t.Fatal(err)
		}
		return map[string]any{"mint": a.Mint.String(), "real": a.Real.String(), "bump": a.Bump}, AliasPDA(program, a.Mint)
	case "policy":
		p, err := DecodePolicy(data)
		if err != nil {
			t.Fatal(err)
		}
		checks := []any{}
		for _, e := range p.Checks {
			checks = append(checks, map[string]any{"family": e.Family, "templateVersion": e.TemplateVersion, "params": e.Params[:]})
		}
		var open any
		if o := p.Open; o != nil {
			open = map[string]any{
				"inMint": o.InMint.String(), "outMint": o.OutMint.String(),
				"agentIn": o.AgentIn.String(), "agentOut": o.AgentOut.String(),
				"inAmount": u64(o.InAmount), "minOut": u64(o.MinOut),
				"agentInBefore": u64(o.AgentInBefore), "agentOutBefore": u64(o.AgentOutBefore),
			}
		}
		return map[string]any{
			"owner": p.Owner.String(), "id": u64(p.ID), "agent": p.Agent.String(), "paused": p.Paused,
			"bump": p.Bump, "vaultBump": p.VaultBump, "checks": checks,
			"minSignatures": p.MinSignatures, "maxAttestationAgeS": p.MaxAttestationAgeS,
			"maxFutureDriftS": p.MaxFutureDriftS, "maxSwapsPerDay": p.MaxSwapsPerDay,
			"day": strconv.FormatInt(p.Day, 10), "swapsToday": p.SwapsToday,
			"lastAttestationMs": u64(p.LastAttestationMs), "open": open,
		}, PolicyPDA(program, p.Owner, p.ID)
	}
	t.Fatalf("unknown kind %s", kind)
	return nil, Pubkey{}
}

// normalize round-trips through JSON so numbers and slices compare by value.
func normalize(t *testing.T, v any) any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestAccountVectors(t *testing.T) {
	v := loadAccounts(t)
	program := MustPubkey(v.ProgramID)
	kinds := map[string]int{}
	for _, a := range v.Accounts {
		data, err := hex.DecodeString(a.DataHex)
		if err != nil {
			t.Fatal(err)
		}
		got, addr := fieldsOf(t, program, a.Kind, data)
		var want any
		if err := json.Unmarshal(a.Fields, &want); err != nil {
			t.Fatal(err)
		}
		if g := normalize(t, got); !reflect.DeepEqual(g, want) {
			t.Errorf("%s %s:\n got %v\nwant %v", a.Kind, a.Address, g, want)
		}
		if addr.String() != a.Address {
			t.Errorf("%s: fields derive %s, account is at %s", a.Kind, addr, a.Address)
		}
		kinds[a.Kind]++
	}
	if fmt.Sprint(kinds) != "map[alias:1 config:1 hint:1 policy:2 template:2]" {
		t.Errorf("vector kinds %v", kinds)
	}
}

// The gateway's path end to end on program-written bytes: decode the policy, templates and hint,
// choose, and render.
func TestChooseFromAccounts(t *testing.T) {
	v := loadAccounts(t)
	var pol Policy
	f := Fetched{Templates: map[TemplateKey]Template{}, Hints: map[HintKey]Hint{}}
	for _, a := range v.Accounts {
		data, _ := hex.DecodeString(a.DataHex)
		switch a.Kind {
		case "policy":
			pol, _ = DecodePolicy(data)
		case "template":
			ta, _ := DecodeTemplateAccount(data)
			tpl, err := ta.Decode()
			if err != nil {
				t.Fatal(err)
			}
			f.Templates[TemplateKey{ta.Family, ta.Version, ta.Variant}] = tpl
		case "hint":
			h, _ := DecodeHint(data)
			f.Hints[HintKey{h.Family, h.Hint.Subject}] = h.Hint
		}
	}
	usdc := MustPubkey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
	catboy := MustPubkey("7u5N2a6aRjL3EpmvFp5LL7dNBHqeC6EAhZ6MMsUspump")
	r := Request{InMint: usdc, OutMint: catboy, InAmount: 100_000_000, MinOut: 1_000_000}

	c, err := Choose(pol.Checks, r, f, nil)
	if err != nil || c.Key != (TemplateKey{1, 1, 0}) {
		t.Fatalf("policy order: got %+v, %v; want the aggregate", c.Key, err)
	}
	pool := uint16(2)
	c, err = Choose(pol.Checks, r, f, &pool)
	if err != nil || c.Key != (TemplateKey{2, 1, 3}) || c.Hint == nil || c.Params != pol.Checks[1].Params {
		t.Fatalf("pool family: got %+v, %v; want variant 3 with the hint", c.Key, err)
	}
	if _, err := RenderChoice(c, r, Decimals{In: 6, Out: 6}); err != nil {
		t.Fatal(err)
	}
}

func TestDecodersRefuse(t *testing.T) {
	v := loadAccounts(t)
	for _, a := range v.Accounts {
		data, _ := hex.DecodeString(a.DataHex)
		other := append([]byte{}, data...)
		other[0] ^= 1
		short := data[:len(data)/2]
		var e1, e2 error
		switch a.Kind {
		case "config":
			_, e1 = DecodeConfig(other)
			_, e2 = DecodeConfig(data[:40])
		case "template":
			_, e1 = DecodeTemplateAccount(other)
			_, e2 = DecodeTemplateAccount(short)
		case "hint":
			_, e1 = DecodeHint(other)
			_, e2 = DecodeHint(short)
		case "alias":
			_, e1 = DecodeMintAlias(other)
			_, e2 = DecodeMintAlias(short)
		case "policy":
			_, e1 = DecodePolicy(other)
			_, e2 = DecodePolicy(data[:100]) // a policy without an open swap fills under half its space
		}
		if e1 == nil || e2 == nil {
			t.Errorf("%s: wrong tag %v, truncated %v", a.Kind, e1, e2)
		}
	}
	// A config decoded as a policy is refused by its tag.
	for _, a := range v.Accounts {
		if a.Kind == "config" {
			data, _ := hex.DecodeString(a.DataHex)
			if _, err := DecodePolicy(data); err == nil {
				t.Error("config decoded as a policy")
			}
		}
	}
}
