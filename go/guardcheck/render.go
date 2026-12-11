package guardcheck

import (
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"slices"
	"strings"

	"golang.org/x/crypto/sha3"
)

// MaxDecimals is the largest mint decimals the sources' scale budget allows.
const MaxDecimals = 9

// Request is the swap an agent asks about. Mints are as rendered: the caller replaces a devnet test
// mint by its alias (AliasPDA) before Candidates, so hints and templates see the real mint.
type Request struct {
	InMint, OutMint  Pubkey
	InAmount, MinOut uint64
}

// Decimals of the request's mints, read from the mint accounts (not the aliases).
type Decimals struct{ In, Out uint8 }

// Params of a policy check entry. p0 max_deviation_bps (< 10000), p1 max_trade_usd and
// p2 max_ref_age_s are common to every family; p3..p7 are the family's own.
type Params [8]uint32

// Hint is a curator's facts about one mint for one family.
type Hint struct {
	Subject Pubkey    // the mint the hint is for
	Counter Pubkey    // the mint it is quoted against
	Keys    [4]Pubkey // unused ones are zero
	Texts   [2]string // unused ones are ""
}

// hintText: texts go inside JSON strings and regexes, so they are plain identifiers.
var hintText = regexp.MustCompile(`^[A-Za-z0-9_]{0,32}$`)

// Validate checks the hint's texts.
func (h Hint) Validate() error {
	for _, t := range h.Texts {
		if !hintText.MatchString(t) {
			return errors.New("hint text must be at most 32 letters, digits or underscores")
		}
	}
	return nil
}

// PoolHint is a cg.pool hint for an unlisted mint pinned to a pool against base and quote, one of
// which is the mint: keys [pool, base, quote], texts [the pool field that prices the mint in the
// other token], counter = the pool's other token.
func PoolHint(unlisted, pool, base, quote Pubkey) (Hint, error) {
	if base == quote || (unlisted != base && unlisted != quote) {
		return Hint{}, errors.New("the unlisted mint must be exactly one of the pool's base and quote")
	}
	h := Hint{Subject: unlisted, Keys: [4]Pubkey{pool, base, quote}}
	if unlisted == base {
		h.Counter, h.Texts[0] = quote, "quote_token_price_base_token"
	} else {
		h.Counter, h.Texts[0] = base, "base_token_price_quote_token"
	}
	return h, nil
}

// Applies is a template's applicability rule for a request and the hint found for its hinted side
// (nil if none).
func Applies(t Template, r Request, h *Hint) bool {
	if r.InMint == r.OutMint {
		return false
	}
	if t.HintSide == HintNone {
		return true
	}
	if h == nil {
		return false
	}
	hintedMint, other := r.InMint, r.OutMint
	if t.HintSide == HintOut {
		hintedMint, other = r.OutMint, r.InMint
	}
	if h.Subject != hintedMint {
		return false
	}
	switch t.OtherRel {
	case OtherIsCounter:
		return other == h.Counter
	case OtherNotCounter:
		return other != h.Counter
	}
	return true
}

// Dec writes n * 10^-d as a canonical decimal constant.
func Dec(n *big.Int, d int) string {
	s := n.String()
	if d <= 0 {
		return s
	}
	for len(s) <= d {
		s = "0" + s
	}
	whole, frac := s[:len(s)-d], strings.TrimRight(s[len(s)-d:], "0")
	if frac == "" {
		return whole
	}
	return whole + "." + frac
}

// SlotValues formats every slot the template uses.
func SlotValues(t Template, r Request, d Decimals, p Params, h *Hint) (map[Slot]string, error) {
	if err := t.Validate(); err != nil {
		return nil, err
	}
	if p[0] >= 10000 {
		return nil, errors.New("p0 (max_deviation_bps) must be below 10000")
	}
	if d.In > MaxDecimals || d.Out > MaxDecimals {
		return nil, fmt.Errorf("mint decimals must be at most %d", MaxDecimals)
	}
	if h != nil {
		if err := h.Validate(); err != nil {
			return nil, err
		}
	}
	if !Applies(t, r, h) {
		return nil, errors.New("the template does not apply to this request and hint")
	}
	other := r.InMint
	if t.HintSide == HintIn {
		other = r.OutMint
	}
	u := func(x uint64) *big.Int { return new(big.Int).SetUint64(x) }
	mul := func(x, m uint64) *big.Int { return new(big.Int).Mul(u(x), u(m)) }
	amountMul := [3]uint64{1, 10000, 10000 - uint64(p[0])}
	minOutMul := [2]uint64{1, 10000}

	out := map[Slot]string{}
	for _, part := range t.Parts {
		s := part.Slot
		if s.Type == 0 {
			continue
		}
		var v string
		switch s.Type {
		case SlotMintIn:
			v = r.InMint.String()
		case SlotMintOut:
			v = r.OutMint.String()
		case SlotMintOther:
			v = other.String()
		case SlotHintCounter:
			v = h.Counter.String()
		case SlotHintKey:
			v = h.Keys[s.Arg].String()
		case SlotHintText:
			v = h.Texts[s.Arg]
		case SlotAmountIn:
			v = Dec(mul(r.InAmount, amountMul[s.Arg]), int(d.In))
		case SlotMinOut:
			v = Dec(mul(r.MinOut, minOutMul[s.Arg]), int(d.Out))
		case SlotParam:
			v = Dec(u(uint64(p[s.Arg>>4])), int(s.Arg&0xf))
		}
		out[s] = v
	}
	return out, nil
}

// Render concatenates the template's parts with the slot values.
func Render(t Template, values map[Slot]string) ([]byte, error) {
	var sb strings.Builder
	for _, p := range t.Parts {
		if p.Slot.Type == 0 {
			sb.WriteString(p.Lit)
			continue
		}
		v, ok := values[p.Slot]
		if !ok {
			return nil, fmt.Errorf("no value for slot %d.%d", p.Slot.Type, p.Slot.Arg)
		}
		sb.WriteString(v)
	}
	return []byte(sb.String()), nil
}

// SourceID is keccak256 of the rendered canonical bytes.
func SourceID(canonical []byte) [32]byte {
	h := sha3.NewLegacyKeccak256()
	h.Write(canonical)
	var id [32]byte
	copy(id[:], h.Sum(nil))
	return id
}

var placeholder = regexp.MustCompile(`\{\{secret\.([A-Za-z0-9_]+)\}\}`)

// Secrets lists the {{secret.NAME}} placeholders in the template's literals, sorted: the keys a
// gateway must bind to the rendered source (slot values never contain braces).
func (t Template) Secrets() []string {
	var names []string
	for _, p := range t.Parts {
		for _, m := range placeholder.FindAllStringSubmatch(p.Lit, -1) {
			if !slices.Contains(names, m[1]) {
				names = append(names, m[1])
			}
		}
	}
	slices.Sort(names)
	return names
}
