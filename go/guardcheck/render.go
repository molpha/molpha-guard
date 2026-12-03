// Package guardcheck renders Molpha Guard check sources from a published Template, the same way
// packages/template (TypeScript) and the Guard program (Rust) do. The shared vectors in
// vectors/render.json hold the three to identical bytes.
package guardcheck

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"strings"

	"golang.org/x/crypto/sha3"
)

// Shapes, by id (the Template account's shape byte).
const (
	ShapeAgg        = 0
	ShapePoolXinYQ  = 1
	ShapePoolXinY   = 2
	ShapePoolXoutYQ = 3
	ShapePoolXoutY  = 4
)

// Slot ids, as in packages/template/src/slots.ts.
const (
	SlotInMint             = 1
	SlotOutMint            = 2
	SlotQMint              = 3
	SlotYMint              = 4
	SlotPoolAddr           = 5
	SlotBaseMint           = 6
	SlotQuoteMint          = 7
	SlotRatioField         = 8
	SlotInTokens           = 9
	SlotInTokens1e4        = 10
	SlotInTokensK          = 11
	SlotMinOutTokens1e4    = 12
	SlotMaxAgeS            = 13
	SlotMinVolumeUsd       = 14
	SlotMaxSizeBpsVolume   = 15
	SlotMaxTradeUsd        = 16
	SlotMinReserveUsd      = 17
	SlotMaxSizeReserveFrac = 18
	SlotMinTx1h            = 19
)

// MaxDecimals is the largest mint decimals the sources' scale budget allows.
const MaxDecimals = 9

// Part is a literal or a slot.
type Part struct {
	Lit  string
	Slot uint8 // 0 for a literal
}

// Template is a shape's canonical source split at its slots.
type Template struct {
	Shape uint8
	Parts []Part
}

// DecodeTemplate reads the Template account body: "MGT1" | u8 shape | u16 count | parts.
func DecodeTemplate(b []byte) (Template, error) {
	if len(b) < 7 || string(b[:4]) != "MGT1" {
		return Template{}, errors.New("not a Guard template")
	}
	t := Template{Shape: b[4]}
	if t.Shape > ShapePoolXoutY {
		return Template{}, errors.New("unknown shape")
	}
	n := int(binary.LittleEndian.Uint16(b[5:7]))
	i := 7
	for k := 0; k < n; k++ {
		if i >= len(b) {
			return Template{}, errors.New("truncated")
		}
		switch b[i] {
		case 0:
			if i+3 > len(b) {
				return Template{}, errors.New("truncated")
			}
			l := int(binary.LittleEndian.Uint16(b[i+1 : i+3]))
			if i+3+l > len(b) {
				return Template{}, errors.New("truncated")
			}
			t.Parts = append(t.Parts, Part{Lit: string(b[i+3 : i+3+l])})
			i += 3 + l
		case 1:
			if i+2 > len(b) || b[i+1] == 0 {
				return Template{}, errors.New("bad slot")
			}
			t.Parts = append(t.Parts, Part{Slot: b[i+1]})
			i += 2
		default:
			return Template{}, errors.New("bad part tag")
		}
	}
	if i != len(b) {
		return Template{}, errors.New("trailing bytes")
	}
	return t, nil
}

// Request is the swap an agent asks about. Mints are base58.
type Request struct {
	InMint, OutMint  string
	InAmount, MinOut uint64
}

// Policy holds the thresholds, with their on-chain widths.
type Policy struct {
	MaxDeviationBps   uint16 // < 10000
	MaxTradeUsd       uint32
	MaxRefAgeS        uint16
	MinVolumeUsd      uint32 // aggregate shape
	MaxSizeBpsVolume  uint16 // aggregate shape
	MinReserveUsd     uint32 // pool shapes
	MaxSizeBpsReserve uint16 // pool shapes
	MinTx1h           uint32 // pool shapes
}

// PoolPin is a curator's pin for an unlisted mint.
type PoolPin struct {
	Unlisted, Pool, Base, Quote string
}

// ShapeOf picks the shape: aggregate unless one side has a pin.
func ShapeOf(r Request, pin *PoolPin) (uint8, error) {
	if r.InMint == r.OutMint {
		return 0, errors.New("in and out mint are the same")
	}
	if pin == nil {
		return ShapeAgg, nil
	}
	if pin.Base == pin.Quote || (pin.Unlisted != pin.Base && pin.Unlisted != pin.Quote) {
		return 0, errors.New("pin: the unlisted mint must be exactly one of the pool's base and quote")
	}
	q := pin.Base
	if pin.Unlisted == pin.Base {
		q = pin.Quote
	}
	xIn := r.InMint == pin.Unlisted
	if !xIn && r.OutMint != pin.Unlisted {
		return 0, errors.New("pin does not belong to either mint")
	}
	y := r.InMint
	if xIn {
		y = r.OutMint
	}
	switch {
	case xIn && y == q:
		return ShapePoolXinYQ, nil
	case xIn:
		return ShapePoolXinY, nil
	case y == q:
		return ShapePoolXoutYQ, nil
	default:
		return ShapePoolXoutY, nil
	}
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

// SlotValues formats every slot for a request.
func SlotValues(shape uint8, r Request, inDec, outDec uint8, p Policy, pin *PoolPin) (map[uint8]string, error) {
	if p.MaxDeviationBps >= 10000 {
		return nil, errors.New("max_deviation_bps must be below 10000")
	}
	if inDec > MaxDecimals || outDec > MaxDecimals {
		return nil, fmt.Errorf("mint decimals must be at most %d", MaxDecimals)
	}
	got, err := ShapeOf(r, pin)
	if err != nil {
		return nil, err
	}
	if got != shape {
		return nil, fmt.Errorf("request is shape %d, not %d", got, shape)
	}
	u := func(x uint64) *big.Int { return new(big.Int).SetUint64(x) }
	mul := func(a *big.Int, b uint64) *big.Int { return new(big.Int).Mul(a, u(b)) }
	v := map[uint8]string{
		SlotInMint:             r.InMint,
		SlotOutMint:            r.OutMint,
		SlotInTokens:           Dec(u(r.InAmount), int(inDec)),
		SlotInTokens1e4:        Dec(mul(u(r.InAmount), 10000), int(inDec)),
		SlotInTokensK:          Dec(mul(u(r.InAmount), uint64(10000-p.MaxDeviationBps)), int(inDec)),
		SlotMinOutTokens1e4:    Dec(mul(u(r.MinOut), 10000), int(outDec)),
		SlotMaxAgeS:            strconv.FormatUint(uint64(p.MaxRefAgeS), 10),
		SlotMinVolumeUsd:       strconv.FormatUint(uint64(p.MinVolumeUsd), 10),
		SlotMaxSizeBpsVolume:   strconv.FormatUint(uint64(p.MaxSizeBpsVolume), 10),
		SlotMaxTradeUsd:        strconv.FormatUint(uint64(p.MaxTradeUsd), 10),
		SlotMinReserveUsd:      strconv.FormatUint(uint64(p.MinReserveUsd), 10),
		SlotMaxSizeReserveFrac: Dec(u(uint64(p.MaxSizeBpsReserve)), 4),
		SlotMinTx1h:            strconv.FormatUint(uint64(p.MinTx1h), 10),
	}
	if shape != ShapeAgg {
		q, y, ratio := pin.Base, r.InMint, "base_token_price_quote_token"
		if pin.Unlisted == pin.Base {
			q, ratio = pin.Quote, "quote_token_price_base_token"
		}
		if r.InMint == pin.Unlisted {
			y = r.OutMint
		}
		v[SlotQMint], v[SlotYMint], v[SlotPoolAddr] = q, y, pin.Pool
		v[SlotBaseMint], v[SlotQuoteMint], v[SlotRatioField] = pin.Base, pin.Quote, ratio
	}
	return v, nil
}

// Render concatenates the template's parts with the slot values.
func Render(t Template, values map[uint8]string) ([]byte, error) {
	var sb strings.Builder
	for _, p := range t.Parts {
		if p.Slot == 0 {
			sb.WriteString(p.Lit)
			continue
		}
		v, ok := values[p.Slot]
		if !ok {
			return nil, fmt.Errorf("no value for slot %d", p.Slot)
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
