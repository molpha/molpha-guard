package guardcheck

import (
	"bytes"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// Matching answers the question a gateway asks before it fills a provider key it holds into a source:
// is this source exactly a rendering of a curated template? A template is literal text and typed
// slots, and every slot type has a narrow form (a base58 address, a short identifier, a canonical
// decimal) that cannot carry JSON structure, a URL or a new field. A source that matches therefore
// differs from the template's other renderings only in the swap's mints and amounts, the params and
// the hint values, and its output is still the template's verdict code.
//
// Matching proves the shape of a source, not that its values describe a real swap or a policy entry:
// that is the Guard program's check, made in guarded_open.

// slotForm is the regular expression a slot's value must match, without anchors.
func slotForm(s Slot) string {
	const b58 = `[1-9A-HJ-NP-Za-km-z]{32,44}`
	switch s.Type {
	case SlotMintIn, SlotMintOut, SlotMintOther, SlotHintCounter, SlotHintKey:
		return b58
	case SlotHintText:
		return `[A-Za-z0-9_]{0,32}`
	case SlotAmountIn, SlotMinOut:
		// u64 × 10^4 has at most 24 integer digits; mint decimals are at most MaxDecimals.
		return decimalForm(24, MaxDecimals)
	case SlotParam:
		// a u32 has at most 10 digits; the scale is the arg's low nibble.
		return decimalForm(10, int(s.Arg&0xf))
	}
	return `[^\x00-\xff]` // unknown type: matches nothing (Validate refuses it first)
}

// decimalForm is a canonical decimal as Dec writes it: no leading zeros, no trailing fractional
// zeros, no bare point.
func decimalForm(intDigits, fracDigits int) string {
	s := fmt.Sprintf(`(?:0|[1-9][0-9]{0,%d})`, intDigits-1)
	if fracDigits > 0 {
		s += fmt.Sprintf(`(?:\.[0-9]{0,%d}[1-9])?`, fracDigits-1)
	}
	return s
}

func isAddress(t uint8) bool {
	return t == SlotMintIn || t == SlotMintOut || t == SlotMintOther || t == SlotHintCounter || t == SlotHintKey
}

// matcher is a template compiled for matching.
type matcher struct {
	t     Template
	re    *regexp.Regexp
	order []Slot // the slot of each capture group, in order
	allow map[Slot][]string
}

func compile(t Template, allow map[Slot][]string) (*matcher, error) {
	if err := t.Validate(); err != nil {
		return nil, err
	}
	var sb strings.Builder
	sb.WriteString(`^`)
	m := &matcher{t: t, allow: allow}
	for _, p := range t.Parts {
		if p.Slot.Type == 0 {
			sb.WriteString(regexp.QuoteMeta(p.Lit))
			continue
		}
		sb.WriteString(`(` + slotForm(p.Slot) + `)`)
		m.order = append(m.order, p.Slot)
	}
	sb.WriteString(`$`)
	re, err := regexp.Compile(sb.String())
	if err != nil {
		return nil, err
	}
	m.re = re
	return m, nil
}

func (m *matcher) match(canonical []byte) (map[Slot]string, bool) {
	sub := m.re.FindSubmatch(canonical)
	if sub == nil {
		return nil, false
	}
	values := map[Slot]string{}
	for i, s := range m.order {
		v := string(sub[i+1])
		if prev, seen := values[s]; seen {
			if prev != v {
				return nil, false
			}
			continue
		}
		if isAddress(s.Type) {
			if _, err := ParsePubkey(v); err != nil {
				return nil, false
			}
		}
		if allowed, pinned := m.allow[s]; pinned && !slices.Contains(allowed, v) {
			return nil, false
		}
		values[s] = v
	}
	// The forms above decide the split; rendering again makes the answer exact whatever the split.
	again, err := Render(m.t, values)
	if err != nil || !bytes.Equal(again, canonical) {
		return nil, false
	}
	return values, true
}

// Match reports whether canonical is exactly a rendering of t: the template's literals in order, each
// slot filled with a value of its type's form, and a slot that appears more than once filled with
// one value. It returns the slot values.
func Match(t Template, canonical []byte) (map[Slot]string, bool) {
	m, err := compile(t, nil)
	if err != nil {
		return nil, false
	}
	return m.match(canonical)
}

// Curated is a published template that a gateway may fill its provider keys into.
type Curated struct {
	Name     string
	Family   uint16
	Version  uint32
	Variant  uint8
	Keccak   [32]byte // keccak256 of the template body, as vectors/render.json and the admin tooling print it
	Template Template
	// Allow pins slots to the values the curator can set. A slot without an entry takes any value of its
	// form.
	Allow map[Slot][]string

	m *matcher
}

// Match is Match for the curated template, with its pinned values applied.
func (c *Curated) Match(canonical []byte) (map[Slot]string, bool) {
	return c.m.match(canonical)
}

// CuratedSet is a list of curated templates.
type CuratedSet []*Curated

// Match returns the curated template canonical is a rendering of, with the slot values.
func (s CuratedSet) Match(canonical []byte) (*Curated, map[Slot]string, bool) {
	for _, c := range s {
		if v, ok := c.Match(canonical); ok {
			return c, v, true
		}
	}
	return nil, nil, false
}

// Only keeps the templates whose body keccaks are listed, in the set's order. A keccak the set does
// not hold is an error, so a configuration cannot name a template this build does not know.
func (s CuratedSet) Only(keccaks [][32]byte) (CuratedSet, error) {
	var out CuratedSet
	for _, k := range keccaks {
		i := slices.IndexFunc(s, func(c *Curated) bool { return c.Keccak == k })
		if i < 0 {
			return nil, fmt.Errorf("no curated template has keccak 0x%x", k)
		}
	}
	for _, c := range s {
		if slices.Contains(keccaks, c.Keccak) {
			out = append(out, c)
		}
	}
	return out, nil
}

// ParseKeccak reads a 0x-prefixed 32-byte hex keccak, as configuration and the vectors write one.
func ParseKeccak(s string) ([32]byte, error) {
	var k [32]byte
	b, err := hex.DecodeString(strings.TrimPrefix(s, "0x"))
	if err != nil || len(b) != 32 || !strings.HasPrefix(s, "0x") {
		return k, fmt.Errorf("%q is not a 0x-prefixed 32-byte keccak", s)
	}
	copy(k[:], b)
	return k, nil
}

// curatedJSON is the embedded list of curated templates. It is generated from vectors/render.json
// (GUARD_WRITE_CURATED=1 go test ./guardcheck -run TestCuratedFile), and a test fails when the two
// differ.
//
//go:embed curated.json
var curatedJSON []byte

type curatedFile struct {
	Comment   string         `json:"comment"`
	Templates []curatedEntry `json:"templates"`
}

type curatedEntry struct {
	Name    string              `json:"name"`
	Family  uint16              `json:"family"`
	Version uint32              `json:"version"`
	Variant uint8               `json:"variant"`
	BodyHex string              `json:"bodyHex"`
	Keccak  string              `json:"keccak"`
	Allow   map[string][]string `json:"allow,omitempty"` // "type.arg" → values
}

var curated = sync.OnceValues(func() (CuratedSet, error) { return parseCurated(curatedJSON) })

// CuratedTemplates is the curated set this build ships: the Guard templates published on chain, each
// with its body checked against its keccak.
func CuratedTemplates() (CuratedSet, error) { return curated() }

func parseCurated(raw []byte) (CuratedSet, error) {
	var f curatedFile
	if err := json.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("curated templates: %w", err)
	}
	if len(f.Templates) == 0 {
		return nil, errors.New("curated templates: none")
	}
	var out CuratedSet
	for _, e := range f.Templates {
		body, err := hex.DecodeString(e.BodyHex)
		if err != nil {
			return nil, fmt.Errorf("curated template %s: body: %w", e.Name, err)
		}
		k, err := ParseKeccak(e.Keccak)
		if err != nil {
			return nil, fmt.Errorf("curated template %s: %w", e.Name, err)
		}
		if SourceID(body) != k {
			return nil, fmt.Errorf("curated template %s: body does not hash to its keccak", e.Name)
		}
		t, err := DecodeTemplateBody(body)
		if err != nil {
			return nil, fmt.Errorf("curated template %s: %w", e.Name, err)
		}
		if t.Family != e.Family || t.Variant != e.Variant || e.Version == 0 {
			return nil, fmt.Errorf("curated template %s: family, variant or version disagree with its body", e.Name)
		}
		allow := map[Slot][]string{}
		for key, values := range e.Allow {
			s, err := parseSlotKey(key)
			if err != nil {
				return nil, fmt.Errorf("curated template %s: allow: %w", e.Name, err)
			}
			if !slices.ContainsFunc(t.Parts, func(p Part) bool { return p.Slot == s }) {
				return nil, fmt.Errorf("curated template %s: allow names slot %s, which the template does not use", e.Name, key)
			}
			allow[s] = values
		}
		m, err := compile(t, allow)
		if err != nil {
			return nil, fmt.Errorf("curated template %s: %w", e.Name, err)
		}
		if slices.ContainsFunc(out, func(c *Curated) bool { return c.Keccak == k }) {
			return nil, fmt.Errorf("curated template %s: listed twice", e.Name)
		}
		out = append(out, &Curated{Name: e.Name, Family: e.Family, Version: e.Version, Variant: e.Variant, Keccak: k, Template: t, Allow: allow, m: m})
	}
	return out, nil
}

// parseSlotKey reads "type.arg", the form the vectors use for slots.
func parseSlotKey(s string) (Slot, error) {
	a, b, ok := strings.Cut(s, ".")
	ta, err1 := strconv.ParseUint(a, 10, 8)
	tb, err2 := strconv.ParseUint(b, 10, 8)
	if !ok || err1 != nil || err2 != nil || ta == 0 {
		return Slot{}, fmt.Errorf("bad slot key %q", s)
	}
	return Slot{Type: uint8(ta), Arg: uint8(tb)}, nil
}
