// Package guardcheck renders Molpha Guard check sources from published Templates (format v2, spec
// v0.2 §8), the same way packages/template (TypeScript) and the Guard program (Rust) do, and chooses
// which template of a policy applies to a swap. Nothing here names a data provider: a family's
// templates carry the provider, and the request, the policy entry's params and a curated hint fill
// them. The shared vectors in vectors/render.json hold the renderers to identical bytes.
//
// The package does no I/O. A caller (the gateway) fetches the accounts Candidates lists and passes
// what it found to Choose.
package guardcheck

import (
	"encoding/binary"
	"errors"
	"fmt"
)

// Slot types, as in packages/template/src/slots.ts. Ids are part of the account format.
const (
	SlotMintIn      = 1 // base58 of the in mint (after a devnet alias)
	SlotMintOut     = 2 // base58 of the out mint
	SlotMintOther   = 3 // base58 of the side that is not the hinted mint
	SlotHintCounter = 4 // base58 of hint.counter
	SlotHintKey     = 5 // arg i (0..3): base58 of hint.keys[i]
	SlotHintText    = 6 // arg i (0..1): hint.texts[i]
	SlotAmountIn    = 7 // arg m: in_amount / 10^dec × {1, 10^4, 10^4 − p0}[m]
	SlotMinOut      = 8 // arg m: min_out / 10^dec × {1, 10^4}[m]
	SlotParam       = 9 // arg index<<4 | scale: params[index] / 10^scale
)

// Applicability: which request mint the hint is for, and how the other mint relates to its counter.
const (
	HintNone = 0
	HintIn   = 1
	HintOut  = 2

	OtherAny        = 0
	OtherIsCounter  = 1
	OtherNotCounter = 2
)

// Families this package knows by name; the name is for display only. Any family renders.
var FamilyNames = map[uint16]string{1: "cg.aggregate", 2: "cg.pool"}

// Slot is a typed hole in a template.
type Slot struct{ Type, Arg uint8 }

// Part is a literal or a slot.
type Part struct {
	Lit  string
	Slot Slot // Type 0 for a literal
}

// Template is a check source split at its slots, with its family and applicability.
type Template struct {
	Family   uint16
	Variant  uint8
	HintSide uint8
	OtherRel uint8
	Parts    []Part
}

var maxArg = map[uint8]uint8{
	SlotMintIn: 0, SlotMintOut: 0, SlotMintOther: 0, SlotHintCounter: 0,
	SlotHintKey: 3, SlotHintText: 1, SlotAmountIn: 2, SlotMinOut: 1, SlotParam: 0x7f,
}

func hinted(t uint8) bool {
	return t == SlotMintOther || t == SlotHintCounter || t == SlotHintKey || t == SlotHintText
}

// Validate applies the rule every renderer checks before using a body: known slot types and args,
// hint slots only in a hinted template, and an applicability pair that means something.
func (t Template) Validate() error {
	if t.Family == 0 {
		return errors.New("family 0 is not valid")
	}
	if t.HintSide > HintOut || t.OtherRel > OtherNotCounter {
		return errors.New("unknown applicability")
	}
	if t.HintSide == HintNone && t.OtherRel != OtherAny {
		return errors.New("other_rel needs a hint")
	}
	for _, p := range t.Parts {
		if p.Slot.Type == 0 {
			continue
		}
		max, ok := maxArg[p.Slot.Type]
		if !ok || p.Slot.Arg > max {
			return fmt.Errorf("bad slot %d.%d", p.Slot.Type, p.Slot.Arg)
		}
		if hinted(p.Slot.Type) && t.HintSide == HintNone {
			return errors.New("hint slot in an unhinted template")
		}
	}
	return nil
}

// DecodeTemplateBody reads a Template account's body:
//
//	"MGT2" | u16 family | u8 variant | u8 hint_side | u8 other_rel | u16 count | parts
//	part: 0, u16 len, bytes  |  1, u8 slot type, u8 arg
func DecodeTemplateBody(b []byte) (Template, error) {
	if len(b) < 11 || string(b[:4]) != "MGT2" {
		return Template{}, errors.New("not a v2 Guard template")
	}
	t := Template{Family: binary.LittleEndian.Uint16(b[4:6]), Variant: b[6], HintSide: b[7], OtherRel: b[8]}
	n := int(binary.LittleEndian.Uint16(b[9:11]))
	i := 11
	for k := 0; k < n; k++ {
		switch {
		case i+3 <= len(b) && b[i] == 0:
			l := int(binary.LittleEndian.Uint16(b[i+1 : i+3]))
			if i+3+l > len(b) {
				return Template{}, errors.New("truncated literal")
			}
			t.Parts = append(t.Parts, Part{Lit: string(b[i+3 : i+3+l])})
			i += 3 + l
		case i+3 <= len(b) && b[i] == 1:
			if b[i+1] == 0 {
				return Template{}, errors.New("slot type 0")
			}
			t.Parts = append(t.Parts, Part{Slot: Slot{Type: b[i+1], Arg: b[i+2]}})
			i += 3
		default:
			return Template{}, errors.New("bad or truncated part")
		}
	}
	if i != len(b) {
		return Template{}, errors.New("trailing bytes")
	}
	if err := t.Validate(); err != nil {
		return Template{}, err
	}
	return t, nil
}
