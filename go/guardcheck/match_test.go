package guardcheck

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"
)

// curatedVersion is the version every template of vectors/render.json is published under
// (packages/admin init, TEMPLATE_VERSION default 1; checked on devnet 2026-12-11).
const curatedVersion = 1

// poolFieldTexts are the hint texts a curator can set for cg.pool (PoolHint): the pool field that
// prices the unlisted mint in the other token.
var poolFieldTexts = []string{"base_token_price_quote_token", "quote_token_price_base_token"}

// curatedAllow pins, per family, the slots whose values only a curator chooses. Every hint text slot a
// curated template uses must be pinned: a hint text names a field of the provider's answer.
var curatedAllow = map[uint16]map[string][]string{
	2: {"6.0": poolFieldTexts},
}

func buildCuratedFile(t *testing.T) []byte {
	t.Helper()
	raw, err := os.ReadFile("../../vectors/render.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Templates []struct {
			Name    string `json:"name"`
			Family  uint16 `json:"family"`
			Variant uint8  `json:"variant"`
			BodyHex string `json:"bodyHex"`
			Keccak  string `json:"keccak"`
		} `json:"templates"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	f := curatedFile{Comment: "Generated from vectors/render.json by GUARD_WRITE_CURATED=1 go test ./guardcheck -run TestCuratedFile. " +
		"The templates a gateway may fill its provider keys into; allow pins slots to the values a curator can set."}
	for _, tm := range v.Templates {
		f.Templates = append(f.Templates, curatedEntry{Name: tm.Name, Family: tm.Family, Version: curatedVersion, Variant: tm.Variant,
			BodyHex: tm.BodyHex, Keccak: tm.Keccak, Allow: curatedAllow[tm.Family]})
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(f); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestCuratedFile(t *testing.T) {
	want := buildCuratedFile(t)
	if os.Getenv("GUARD_WRITE_CURATED") == "1" {
		if err := os.WriteFile("curated.json", want, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	if !bytes.Equal(curatedJSON, want) {
		t.Fatal("curated.json differs from vectors/render.json: run GUARD_WRITE_CURATED=1 go test ./guardcheck -run TestCuratedFile")
	}
}

func curatedSet(t *testing.T) CuratedSet {
	t.Helper()
	set, err := CuratedTemplates()
	if err != nil {
		t.Fatal(err)
	}
	return set
}

func TestCuratedTemplates(t *testing.T) {
	set := curatedSet(t)
	if len(set) != 5 {
		t.Fatalf("curated templates: %d, want 5", len(set))
	}
	for _, c := range set {
		for _, p := range c.Template.Parts {
			if p.Slot.Type == SlotHintText {
				if _, ok := c.Allow[p.Slot]; !ok {
					t.Errorf("%s: hint text slot %d.%d is not pinned", c.Name, p.Slot.Type, p.Slot.Arg)
				}
			}
		}
		if !slices.Equal(c.Template.Secrets(), []string{"CG_KEY"}) {
			t.Errorf("%s: secrets %v", c.Name, c.Template.Secrets())
		}
	}
	// What a curator can set for cg.pool is what the pin allows.
	a, b := MustPubkey("So11111111111111111111111111111111111111112"), MustPubkey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
	pool := MustPubkey("DpuKRdaQftG4Q35wkQQvCocSZrsC8si8GMU8sfAjC3zi")
	for _, unlisted := range []Pubkey{a, b} {
		h, err := PoolHint(unlisted, pool, a, b)
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(poolFieldTexts, h.Texts[0]) || h.Texts[1] != "" {
			t.Errorf("PoolHint texts %q are not all pinned", h.Texts)
		}
	}
}

func TestParseCuratedRefuses(t *testing.T) {
	good := buildCuratedFile(t)
	var f curatedFile
	if err := json.Unmarshal(good, &f); err != nil {
		t.Fatal(err)
	}
	edit := func(name string, change func(*curatedFile)) {
		var g curatedFile
		_ = json.Unmarshal(good, &g)
		change(&g)
		raw, _ := json.Marshal(g)
		if _, err := parseCurated(raw); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	edit("none", func(g *curatedFile) { g.Templates = nil })
	edit("keccak of another body", func(g *curatedFile) { g.Templates[0].Keccak = g.Templates[1].Keccak })
	edit("body changed", func(g *curatedFile) {
		b, _ := hex.DecodeString(g.Templates[0].BodyHex)
		b[len(b)-1] ^= 1
		g.Templates[0].BodyHex = hex.EncodeToString(b)
	})
	edit("wrong family", func(g *curatedFile) { g.Templates[0].Family = 2 })
	edit("wrong variant", func(g *curatedFile) { g.Templates[1].Variant = 3 })
	edit("version 0", func(g *curatedFile) { g.Templates[0].Version = 0 })
	edit("listed twice", func(g *curatedFile) { g.Templates = append(g.Templates, g.Templates[0]) })
	edit("allow on an unused slot", func(g *curatedFile) { g.Templates[0].Allow = map[string][]string{"6.1": {"x"}} })
	edit("bad allow key", func(g *curatedFile) { g.Templates[1].Allow = map[string][]string{"six": {"x"}} })
	if _, err := parseCurated(good); err != nil {
		t.Fatal(err)
	}
}

func TestMatchVectors(t *testing.T) {
	v := load(t)
	set := curatedSet(t)
	if len(v.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range v.Cases {
		canonical := []byte(c.Canonical)
		got, values, ok := set.Match(canonical)
		if !ok {
			t.Errorf("%s: no curated template matches", c.Name)
			continue
		}
		if got.Family != c.Family || got.Variant != c.Variant {
			t.Errorf("%s: matched %s", c.Name, got.Name)
		}
		want := map[Slot]string{}
		for k, val := range c.Slots {
			s, err := parseSlotKey(k)
			if err != nil {
				t.Fatal(err)
			}
			want[s] = val
		}
		if !maps.Equal(values, want) {
			t.Errorf("%s: values %v, want %v", c.Name, values, want)
		}
		// Exactly one curated template matches a rendering.
		n := 0
		for _, other := range set {
			if _, ok := other.Match(canonical); ok {
				n++
			}
		}
		if n != 1 {
			t.Errorf("%s: %d curated templates match", c.Name, n)
		}
		// The plain Match agrees on the template.
		if _, ok := Match(got.Template, canonical); !ok {
			t.Errorf("%s: Match refuses what the curated template accepts", c.Name)
		}
	}
}

// slotSpans renders a case's template and returns, for every slot occurrence, its byte range.
func slotSpans(t Template, values map[Slot]string) (spans [][2]int, slots []Slot) {
	at := 0
	for _, p := range t.Parts {
		if p.Slot.Type == 0 {
			at += len(p.Lit)
			continue
		}
		n := len(values[p.Slot])
		spans = append(spans, [2]int{at, at + n})
		slots = append(slots, p.Slot)
		at += n
	}
	return spans, slots
}

func inSlot(spans [][2]int, i int) bool {
	for _, s := range spans {
		if i >= s[0] && i < s[1] {
			return true
		}
	}
	return false
}

// TestMatchRefusesLiteralChanges changes every literal byte of one rendering per template, one at a
// time, and inserts and deletes bytes, and requires no curated template to match.
func TestMatchRefusesLiteralChanges(t *testing.T) {
	v := load(t)
	set := curatedSet(t)
	seen := map[string]bool{}
	for _, c := range v.Cases {
		canonical := []byte(c.Canonical)
		cur, values, ok := set.Match(canonical)
		if !ok || seen[cur.Name] {
			continue
		}
		seen[cur.Name] = true
		spans, _ := slotSpans(cur.Template, values)
		changed := 0
		for i := range canonical {
			if inSlot(spans, i) {
				continue
			}
			for _, b := range []byte{'X', '"', '\\', ' '} {
				if canonical[i] == b {
					continue
				}
				mut := slices.Clone(canonical)
				mut[i] = b
				if c2, _, ok := set.Match(mut); ok {
					t.Fatalf("%s: byte %d changed to %q still matches %s", cur.Name, i, b, c2.Name)
				}
				changed++
			}
			if i%97 == 0 {
				ins := slices.Insert(slices.Clone(canonical), i, ' ')
				del := slices.Delete(slices.Clone(canonical), i, i+1)
				for _, mut := range [][]byte{ins, del} {
					if _, _, ok := set.Match(mut); ok {
						t.Fatalf("%s: insert/delete at %d still matches", cur.Name, i)
					}
				}
			}
		}
		if changed == 0 {
			t.Fatalf("%s: no literal bytes", cur.Name)
		}
	}
	if len(seen) != len(set) {
		t.Fatalf("covered %d of %d templates", len(seen), len(set))
	}
}

// withSlot renders the template with one slot's value replaced.
func withSlot(t *testing.T, tm Template, values map[Slot]string, s Slot, v string) []byte {
	t.Helper()
	vals := maps.Clone(values)
	vals[s] = v
	out, err := Render(tm, vals)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// withOccurrence replaces only the k-th occurrence of a slot, leaving the others.
func withOccurrence(tm Template, values map[Slot]string, s Slot, k int, v string) []byte {
	var sb strings.Builder
	n := 0
	for _, p := range tm.Parts {
		switch {
		case p.Slot.Type == 0:
			sb.WriteString(p.Lit)
		case p.Slot == s && n == k:
			sb.WriteString(v)
			n++
		case p.Slot == s:
			sb.WriteString(values[p.Slot])
			n++
		default:
			sb.WriteString(values[p.Slot])
		}
	}
	return []byte(sb.String())
}

func TestMatchSlotValues(t *testing.T) {
	v := load(t)
	set := curatedSet(t)
	var agg, pool *Curated
	var aggVals, poolVals map[Slot]string
	for _, c := range v.Cases {
		cur, values, ok := set.Match([]byte(c.Canonical))
		if !ok {
			t.Fatal(c.Name)
		}
		if cur.Family == 1 && agg == nil {
			agg, aggVals = cur, values
		}
		if cur.Family == 2 && pool == nil {
			pool, poolVals = cur, values
		}
	}
	if agg == nil || pool == nil {
		t.Fatal("vectors lack an agg or a pool case")
	}
	firstOf := func(tm Template, typ uint8) Slot {
		for _, p := range tm.Parts {
			if p.Slot.Type == typ {
				return p.Slot
			}
		}
		t.Fatalf("no slot of type %d", typ)
		return Slot{}
	}
	mintIn := firstOf(agg.Template, SlotMintIn)
	amount := firstOf(agg.Template, SlotAmountIn)
	param := firstOf(agg.Template, SlotParam)
	text := firstOf(pool.Template, SlotHintText)
	key := firstOf(pool.Template, SlotHintKey)

	cases := []struct {
		name  string
		c     *Curated
		vals  map[Slot]string
		s     Slot
		value string
		ok    bool
	}{
		{"another valid mint", agg, aggVals, mintIn, "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", true},
		{"another valid amount", agg, aggVals, amount, "12.5", true},
		{"zero amount", agg, aggVals, amount, "0", true},
		{"mint with 0", agg, aggVals, mintIn, "So1111111111111111111111111111111111111111O", false},
		{"mint too long", agg, aggVals, mintIn, strings.Repeat("2", 45), false},
		{"mint over 32 bytes", agg, aggVals, mintIn, strings.Repeat("z", 44), false},
		// A leading 1 is a zero byte: 44 characters that decode to the same 32 bytes as the 43-character form.
		{"mint not canonical", agg, aggVals, mintIn, "1JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", false},
		{"mint with a quote", agg, aggVals, mintIn, `So111111111111111111111111111111"1111111112`, false},
		{"amount leading zero", agg, aggVals, amount, "012.5", false},
		{"amount trailing zero", agg, aggVals, amount, "12.50", false},
		{"amount bare point", agg, aggVals, amount, "12.", false},
		{"amount negative", agg, aggVals, amount, "-12", false},
		{"amount exponent", agg, aggVals, amount, "1e5", false},
		{"amount ten fraction digits", agg, aggVals, amount, "1.0000000001", false},
		{"amount 25 integer digits", agg, aggVals, amount, "1" + strings.Repeat("0", 24), false},
		{"param over its scale", agg, aggVals, param, "1.5", param.Arg&0xf > 0},
		{"pinned hint text, the other field", pool, poolVals, text, other(poolFieldTexts, poolVals[text]), true},
		{"hint text not pinned", pool, poolVals, text, "reserve_in_usd", false},
		{"hint text with a quote", pool, poolVals, text, `a":"b`, false},
		{"hint text with regex", pool, poolVals, text, `a.*`, false},
		{"hint key, another pool", pool, poolVals, key, "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", true},
		{"hint key with a slash", pool, poolVals, key, "../../simple/price", false},
	}
	for _, tc := range cases {
		mut := withSlot(t, tc.c.Template, tc.vals, tc.s, tc.value)
		_, ok := tc.c.Match(mut)
		if ok != tc.ok {
			t.Errorf("%s: match %v, want %v", tc.name, ok, tc.ok)
		}
		if ok {
			if _, vals, _ := set.Match(mut); vals[tc.s] != tc.value {
				t.Errorf("%s: value %q", tc.name, vals[tc.s])
			}
		}
	}

	// The plain Match has no pins: any identifier fits a hint text.
	if _, ok := Match(pool.Template, withSlot(t, pool.Template, poolVals, text, "reserve_in_usd")); !ok {
		t.Error("plain Match refuses an unpinned hint text")
	}
	// Without pins the form still decides: a hint text is an identifier of at most 32 characters.
	for _, bad := range []string{`a":"b`, `a.*`, `a\"`, "a/b", strings.Repeat("a", 33)} {
		if _, ok := Match(pool.Template, withSlot(t, pool.Template, poolVals, text, bad)); ok {
			t.Errorf("plain Match accepts hint text %q", bad)
		}
	}
}

func other(list []string, v string) string {
	for _, x := range list {
		if x != v {
			return x
		}
	}
	return v
}

func TestMatchRepeatedSlot(t *testing.T) {
	v := load(t)
	set := curatedSet(t)
	tested := 0
	for _, c := range v.Cases {
		cur, values, ok := set.Match([]byte(c.Canonical))
		if !ok {
			t.Fatal(c.Name)
		}
		count := map[Slot]int{}
		for _, p := range cur.Template.Parts {
			if p.Slot.Type != 0 {
				count[p.Slot]++
			}
		}
		for s, n := range count {
			if n < 2 || (s.Type != SlotMintIn && s.Type != SlotMintOut && s.Type != SlotHintKey) {
				continue
			}
			for k := range n {
				mut := withOccurrence(cur.Template, values, s, k, "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN")
				if _, ok := cur.Match(mut); ok {
					t.Errorf("%s: slot %d.%d occurrence %d differs and still matches", cur.Name, s.Type, s.Arg, k)
				}
				tested++
			}
		}
	}
	if tested == 0 {
		t.Fatal("no template repeats an address slot")
	}
}

func TestMatchEdges(t *testing.T) {
	v := load(t)
	set := curatedSet(t)
	canonical := []byte(v.Cases[0].Canonical)
	for name, mut := range map[string][]byte{
		"empty":          nil,
		"trailing space": append(slices.Clone(canonical), ' '),
		"trailing NUL":   append(slices.Clone(canonical), 0),
		"leading space":  append([]byte{' '}, canonical...),
		"newline":        append(slices.Clone(canonical), '\n'),
		"truncated":      canonical[:len(canonical)-1],
		"doubled":        append(slices.Clone(canonical), canonical...),
	} {
		if _, _, ok := set.Match(mut); ok {
			t.Errorf("%s: matched", name)
		}
	}
	if _, ok := Match(Template{}, canonical); ok {
		t.Error("an invalid template matched")
	}
}

func TestOnly(t *testing.T) {
	set := curatedSet(t)
	only, err := set.Only([][32]byte{set[2].Keccak, set[0].Keccak})
	if err != nil {
		t.Fatal(err)
	}
	if len(only) != 2 || only[0] != set[0] || only[1] != set[2] {
		t.Fatalf("Only kept %v", only)
	}
	if _, err := set.Only([][32]byte{{1}}); err == nil {
		t.Fatal("an unknown keccak was accepted")
	}
	if none, err := set.Only(nil); err != nil || len(none) != 0 {
		t.Fatalf("Only(nil) = %v, %v", none, err)
	}
	k, err := ParseKeccak(fmt.Sprintf("0x%x", set[1].Keccak))
	if err != nil || k != set[1].Keccak {
		t.Fatal("ParseKeccak round trip")
	}
	for _, bad := range []string{"", "0x", "0x12", strings.Repeat("ab", 32), "0x" + strings.Repeat("zz", 32)} {
		if _, err := ParseKeccak(bad); err == nil {
			t.Errorf("ParseKeccak(%q) accepted", bad)
		}
	}
}
