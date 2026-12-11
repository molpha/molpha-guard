package guardcheck

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
)

type jsonHint struct {
	Subject, Counter string
	Keys             []string
	Texts            []string
}

type vectors struct {
	ProgramID string `json:"programId"`
	Templates []struct {
		Name     string `json:"name"`
		Family   uint16 `json:"family"`
		Variant  uint8  `json:"variant"`
		HintSide uint8  `json:"hintSide"`
		OtherRel uint8  `json:"otherRel"`
		BodyHex  string `json:"bodyHex"`
	} `json:"templates"`
	Cases []struct {
		Name    string `json:"name"`
		Shape   string `json:"shape"`
		Family  uint16 `json:"family"`
		Variant uint8  `json:"variant"`
		Request struct {
			InMint, OutMint  string
			InAmount, MinOut string
		} `json:"request"`
		Decimals  struct{ In, Out uint8 } `json:"decimals"`
		Params    Params                  `json:"params"`
		Hint      *jsonHint               `json:"hint"`
		Applies   []string                `json:"applies"`
		Slots     map[string]string       `json:"slots"`
		Canonical string                  `json:"canonical"`
		SourceID  string                  `json:"sourceId"`
	} `json:"cases"`
	PDAs []struct {
		Kind    string         `json:"kind"`
		Args    map[string]any `json:"args"`
		Address string         `json:"address"`
		Bump    uint8          `json:"bump"`
	} `json:"pdas"`
}

func load(t *testing.T) vectors {
	t.Helper()
	raw, err := os.ReadFile("../../vectors/render.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func (h *jsonHint) hint(t *testing.T) *Hint {
	if h == nil {
		return nil
	}
	out := Hint{Subject: MustPubkey(h.Subject), Counter: MustPubkey(h.Counter)}
	for i, k := range h.Keys {
		out.Keys[i] = MustPubkey(k)
	}
	copy(out.Texts[:], h.Texts)
	return &out
}

func templates(t *testing.T, v vectors) map[string]Template {
	t.Helper()
	out := map[string]Template{}
	for _, tv := range v.Templates {
		b, _ := hex.DecodeString(tv.BodyHex)
		tpl, err := DecodeTemplateBody(b)
		if err != nil {
			t.Fatalf("%s: %v", tv.Name, err)
		}
		if tpl.Family != tv.Family || tpl.Variant != tv.Variant || tpl.HintSide != tv.HintSide || tpl.OtherRel != tv.OtherRel {
			t.Fatalf("%s: header %+v", tv.Name, tpl)
		}
		out[tv.Name] = tpl
	}
	return out
}

func TestVectors(t *testing.T) {
	v := load(t)
	tpls := templates(t, v)
	names := make([]string, 0, len(tpls))
	for _, tv := range v.Templates {
		names = append(names, tv.Name)
	}
	for _, c := range v.Cases {
		in, _ := strconv.ParseUint(c.Request.InAmount, 10, 64)
		mo, _ := strconv.ParseUint(c.Request.MinOut, 10, 64)
		req := Request{InMint: MustPubkey(c.Request.InMint), OutMint: MustPubkey(c.Request.OutMint), InAmount: in, MinOut: mo}
		h := c.Hint.hint(t)

		var applies []string
		for _, n := range names {
			if Applies(tpls[n], req, h) {
				applies = append(applies, n)
			}
		}
		if !slices.Equal(applies, c.Applies) {
			t.Fatalf("%s: applies %v, want %v", c.Name, applies, c.Applies)
		}

		tpl := tpls[c.Shape]
		vals, err := SlotValues(tpl, req, Decimals{c.Decimals.In, c.Decimals.Out}, c.Params, h)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		if len(vals) != len(c.Slots) {
			t.Fatalf("%s: %d slots, want %d", c.Name, len(vals), len(c.Slots))
		}
		for s, got := range vals {
			if want := c.Slots[fmt.Sprintf("%d.%d", s.Type, s.Arg)]; got != want {
				t.Errorf("%s: slot %d.%d = %q, want %q", c.Name, s.Type, s.Arg, got, want)
			}
		}
		out, err := Render(tpl, vals)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		if string(out) != c.Canonical {
			t.Fatalf("%s: render differs", c.Name)
		}
		id := SourceID(out)
		if "0x"+hex.EncodeToString(id[:]) != c.SourceID {
			t.Fatalf("%s: sourceId differs", c.Name)
		}
	}
}

func TestPDAs(t *testing.T) {
	v := load(t)
	program := MustPubkey(v.ProgramID)
	num := func(a any) uint64 {
		switch x := a.(type) {
		case float64:
			return uint64(x)
		case string:
			n, err := strconv.ParseUint(x, 10, 64)
			if err != nil {
				t.Fatal(err)
			}
			return n
		}
		t.Fatalf("bad number %v", a)
		return 0
	}
	key := func(a any) Pubkey { return MustPubkey(a.(string)) }
	if len(v.PDAs) == 0 {
		t.Fatal("no PDA vectors")
	}
	for _, p := range v.PDAs {
		var got Pubkey
		switch p.Kind {
		case "config":
			got = ConfigPDA(program)
		case "template":
			got = TemplatePDA(program, uint16(num(p.Args["family"])), uint32(num(p.Args["version"])), uint8(num(p.Args["variant"])))
		case "hint":
			got = HintPDA(program, uint16(num(p.Args["family"])), key(p.Args["mint"]))
		case "alias":
			got = AliasPDA(program, key(p.Args["mint"]))
		case "policy":
			got = PolicyPDA(program, key(p.Args["owner"]), num(p.Args["id"]))
		case "vault":
			got = VaultPDA(program, key(p.Args["policy"]))
		default:
			t.Fatalf("unknown PDA kind %s", p.Kind)
		}
		if got.String() != p.Address {
			t.Errorf("%s %v: %s, want %s", p.Kind, p.Args, got, p.Address)
		}
	}
}

func TestPubkeyBase58(t *testing.T) {
	for _, s := range []string{"11111111111111111111111111111111", "So11111111111111111111111111111111111111112", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"} {
		p, err := ParsePubkey(s)
		if err != nil || p.String() != s {
			t.Fatalf("%s: %v %s", s, err, p)
		}
	}
	for _, s := range []string{"", "0OIl", "1111111111111111111111111111111", "So1111111111111111111111111111111111111111112", "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"} {
		if _, err := ParsePubkey(s); err == nil {
			t.Errorf("%q accepted", s)
		}
	}
}

var (
	sol  = MustPubkey("So11111111111111111111111111111111111111112")
	usdc = MustPubkey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
	pump = MustPubkey("7u5N2a6aRjL3EpmvFp5LL7dNBHqeC6EAhZ6MMsUspump")
	pool = MustPubkey("EvsNVnUzckXUndTwga3bDmKygQLbYDARAjHz6DikQp6b")
)

// fetched builds what a caller would find for the vectors' templates published at version 1, and a
// cg.pool hint for pump (pinned against SOL).
func fetched(t *testing.T) Fetched {
	t.Helper()
	f := Fetched{Templates: map[TemplateKey]Template{}, Hints: map[HintKey]Hint{}}
	for _, tpl := range templates(t, load(t)) {
		f.Templates[TemplateKey{tpl.Family, 1, tpl.Variant}] = tpl
	}
	h, err := PoolHint(pump, pool, pump, sol)
	if err != nil {
		t.Fatal(err)
	}
	f.Hints[HintKey{2, pump}] = h
	return f
}

func TestChoose(t *testing.T) {
	f := fetched(t)
	agg := CheckEntry{Family: 1, TemplateVersion: 1, Params: Params{150, 1000, 60, 1_000_000, 10}}
	pl := CheckEntry{Family: 2, TemplateVersion: 1, Params: Params{150, 1000, 60, 50_000, 200, 10}}
	plan := []CheckEntry{pl, agg} // the default order: pool (hinted tokens only), then aggregate
	r := func(in, out Pubkey) Request { return Request{InMint: in, OutMint: out, InAmount: 1_000_000, MinOut: 1} }

	for _, tc := range []struct {
		name    string
		req     Request
		entries []CheckEntry
		family  *uint16
		want    TemplateKey
	}{
		{"listed pair skips the pool family", r(sol, usdc), plan, nil, TemplateKey{1, 1, 0}},
		{"hinted mint sold for its counter", r(pump, sol), plan, nil, TemplateKey{2, 1, 0}},
		{"hinted mint sold for another token", r(pump, usdc), plan, nil, TemplateKey{2, 1, 1}},
		{"hinted mint bought with its counter", r(sol, pump), plan, nil, TemplateKey{2, 1, 2}},
		{"hinted mint bought with another token", r(usdc, pump), plan, nil, TemplateKey{2, 1, 3}},
		{"owner prefers the aggregate", r(pump, sol), []CheckEntry{agg, pl}, nil, TemplateKey{1, 1, 0}},
		{"family narrows the plan", r(pump, sol), plan, ptr(uint16(1)), TemplateKey{1, 1, 0}},
	} {
		c, err := Choose(tc.entries, tc.req, f, tc.family)
		if err != nil || c.Key != tc.want {
			t.Errorf("%s: %+v %v, want %+v", tc.name, c.Key, err, tc.want)
			continue
		}
		if c.Params != tc.entries[c.Entry].Params {
			t.Errorf("%s: params of another entry", tc.name)
		}
		// The accounts Candidates lists cover what Choose used.
		acc := Candidates(MustPubkey("GHdJWu8oah7ALUKpbPwLHrbksYTd9KdNcjZ1BCsosVgg"), tc.entries, tc.req, tc.family)
		if _, ok := acc.Templates[c.Key]; !ok {
			t.Errorf("%s: template not among the candidates", tc.name)
		}
		if c.Hint != nil {
			if _, ok := acc.Hints[HintKey{c.Key.Family, c.Hint.Subject}]; !ok {
				t.Errorf("%s: hint not among the candidates", tc.name)
			}
		}
		rendered, err := RenderChoice(c, tc.req, Decimals{9, 6})
		if err != nil || !slices.Equal(rendered.Secrets, []string{"CG_KEY"}) || rendered.SourceID != SourceID(rendered.Canonical) {
			t.Errorf("%s: render %v %v", tc.name, err, rendered.Secrets)
		}
	}

	// Only a pool entry, for a listed pair: nothing applies, and the error says what was tried.
	if _, err := Choose([]CheckEntry{pl}, r(sol, usdc), f, nil); !errors.Is(err, ErrNoApplicableCheck) {
		t.Errorf("listed pair with a pool-only plan: %v", err)
	}
	// A version nobody published.
	_, err := Choose([]CheckEntry{{Family: 1, TemplateVersion: 7}}, r(sol, usdc), f, nil)
	if !errors.Is(err, ErrNoApplicableCheck) || !strings.Contains(err.Error(), "no published template") {
		t.Errorf("unpublished version: %v", err)
	}
	// A body that names another variant than its address is not used.
	g := fetched(t)
	bad := g.Templates[TemplateKey{1, 1, 0}]
	bad.Variant = 5
	g.Templates[TemplateKey{1, 1, 0}] = bad
	if _, err := Choose([]CheckEntry{agg}, r(sol, usdc), g, nil); err == nil {
		t.Error("used a template whose body disagrees with its address")
	}
	// The same mint on both sides never applies.
	if _, err := Choose(plan, r(sol, sol), f, nil); err == nil {
		t.Error("chose a check for a swap of a mint for itself")
	}
}

func TestRefusals(t *testing.T) {
	tpls := templates(t, load(t))
	r := Request{InMint: sol, OutMint: usdc, InAmount: 1, MinOut: 1}
	if _, err := SlotValues(tpls["agg"], r, Decimals{10, 6}, Params{}, nil); err == nil {
		t.Error("decimals above 9 accepted")
	}
	if _, err := SlotValues(tpls["agg"], r, Decimals{9, 6}, Params{10000}, nil); err == nil {
		t.Error("p0 10000 accepted")
	}
	if _, err := SlotValues(tpls["pool_xin_yq"], r, Decimals{9, 6}, Params{}, nil); err == nil {
		t.Error("hinted template without a hint accepted")
	}
	h, _ := PoolHint(sol, pool, sol, usdc)
	h.Texts[0] = `a"b`
	if _, err := SlotValues(tpls["pool_xin_yq"], r, Decimals{9, 6}, Params{}, &h); err == nil {
		t.Error("a hint text that breaks out of its string accepted")
	}
	if _, err := PoolHint(pump, pool, sol, usdc); err == nil {
		t.Error("a pool that does not hold the mint accepted")
	}
	for name, body := range map[string]string{
		"v1 magic":         "MGT1\x01\x00\x00\x00\x00\x00\x00",
		"bad tag":          "MGT2\x01\x00\x00\x00\x00\x01\x00\x07",
		"unknown slot":     "MGT2\x01\x00\x00\x00\x00\x01\x00\x01\x63\x00",
		"hint key arg 4":   "MGT2\x01\x00\x00\x01\x00\x01\x00\x01\x05\x04",
		"hint, unhinted":   "MGT2\x01\x00\x00\x00\x00\x01\x00\x01\x05\x00",
		"rel without hint": "MGT2\x01\x00\x00\x00\x01\x00\x00",
		"trailing":         "MGT2\x01\x00\x00\x00\x00\x00\x00\x00",
		"family 0":         "MGT2\x00\x00\x00\x00\x00\x00\x00",
	} {
		if _, err := DecodeTemplateBody([]byte(body)); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestDec(t *testing.T) {
	for _, tc := range []struct {
		n    string
		d    int
		want string
	}{{"0", 6, "0"}, {"1", 6, "0.000001"}, {"1500000", 6, "1.5"}, {"123", 0, "123"}, {"200", 4, "0.02"}, {"184467440737095516150000", 9, "184467440737095.51615"}} {
		n, _ := new(big.Int).SetString(tc.n, 10)
		if got := Dec(n, tc.d); got != tc.want {
			t.Errorf("Dec(%s, %d) = %s, want %s", tc.n, tc.d, got, tc.want)
		}
	}
}

func ptr[T any](v T) *T { return &v }
