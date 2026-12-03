package guardcheck

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
)

// Decoders for the Guard program's accounts (Anchor/Borsh, spec v0.2 §9.1). vectors/accounts.json
// holds account bytes the program wrote, and the tests decode them here.

// Discriminator is Anchor's 8-byte account tag: sha256("account:<Name>")[:8].
func Discriminator(name string) [8]byte {
	h := sha256.Sum256([]byte("account:" + name))
	var d [8]byte
	copy(d[:], h[:8])
	return d
}

var (
	discConfig   = Discriminator("GuardConfig")
	discTemplate = Discriminator("Template")
	discHint     = Discriminator("Hint")
	discAlias    = Discriminator("MintAlias")
	discPolicy   = Discriminator("Policy")
)

// TemplateBodyOffset is where a Template account's body starts: discriminator plus header.
const TemplateBodyOffset = 8 + 2 + 4 + 1 + 1 + 1 + 4

// Config is the GuardConfig account.
type Config struct {
	Admin, Curator Pubkey
	Paused         bool
	Bump           uint8
}

// TemplateAccount is a Template account: its header and raw body.
type TemplateAccount struct {
	Family    uint16
	Version   uint32
	Variant   uint8
	Finalized bool
	Bump      uint8
	Body      []byte
}

// Decode parses the body and checks it names the account's family and variant (the program
// checked this when it finalized the template).
func (t TemplateAccount) Decode() (Template, error) {
	tpl, err := DecodeTemplateBody(t.Body)
	if err != nil {
		return Template{}, err
	}
	if tpl.Family != t.Family || tpl.Variant != t.Variant {
		return Template{}, errors.New("template body names another family or variant than its account")
	}
	return tpl, nil
}

// HintAccount is a Hint account.
type HintAccount struct {
	Family uint16
	Hint   Hint
	Bump   uint8
}

// MintAlias is a devnet MintAlias account: Mint renders as Real.
type MintAlias struct {
	Mint, Real Pubkey
	Bump       uint8
}

// OpenSwap is the record guarded_open leaves for guarded_close.
type OpenSwap struct {
	InMint, OutMint, AgentIn, AgentOut Pubkey
	InAmount, MinOut                   uint64
	AgentInBefore, AgentOutBefore      uint64
}

// Policy is a Policy account.
type Policy struct {
	Owner              Pubkey
	ID                 uint64
	Agent              Pubkey
	Paused             bool
	Bump, VaultBump    uint8
	Checks             []CheckEntry
	MinSignatures      uint8
	MaxAttestationAgeS uint32
	MaxFutureDriftS    uint32
	MaxSwapsPerDay     uint16
	Day                int64
	SwapsToday         uint16
	LastAttestationMs  uint64
	Open               *OpenSwap
}

// reader reads Borsh fields and remembers the first short read.
type reader struct {
	b   []byte
	err error
}

func (r *reader) take(n int) []byte {
	if r.err != nil {
		return make([]byte, n)
	}
	if len(r.b) < n {
		r.err = errors.New("account data too short")
		return make([]byte, n)
	}
	out := r.b[:n]
	r.b = r.b[n:]
	return out
}

func (r *reader) u8() uint8   { return r.take(1)[0] }
func (r *reader) u16() uint16 { return binary.LittleEndian.Uint16(r.take(2)) }
func (r *reader) u32() uint32 { return binary.LittleEndian.Uint32(r.take(4)) }
func (r *reader) u64() uint64 { return binary.LittleEndian.Uint64(r.take(8)) }
func (r *reader) key() (p Pubkey) {
	copy(p[:], r.take(32))
	return
}

func (r *reader) boolean() bool {
	switch v := r.u8(); v {
	case 0:
		return false
	case 1:
		return true
	default:
		if r.err == nil {
			r.err = fmt.Errorf("bad bool %d", v)
		}
		return false
	}
}

func (r *reader) str(max int) string {
	n := r.u32()
	if r.err == nil && int(n) > max {
		r.err = fmt.Errorf("string of %d bytes, at most %d", n, max)
		return ""
	}
	return string(r.take(int(n)))
}

func open(data []byte, disc [8]byte, name string) (*reader, error) {
	if len(data) < 8 || !bytes.Equal(data[:8], disc[:]) {
		return nil, fmt.Errorf("not a Guard %s account", name)
	}
	return &reader{b: data[8:]}, nil
}

// DecodeConfig reads a GuardConfig account.
func DecodeConfig(data []byte) (Config, error) {
	r, err := open(data, discConfig, "GuardConfig")
	if err != nil {
		return Config{}, err
	}
	c := Config{Admin: r.key(), Curator: r.key(), Paused: r.boolean(), Bump: r.u8()}
	return c, r.err
}

// DecodeTemplateAccount reads a Template account and slices its body.
func DecodeTemplateAccount(data []byte) (TemplateAccount, error) {
	r, err := open(data, discTemplate, "Template")
	if err != nil {
		return TemplateAccount{}, err
	}
	t := TemplateAccount{Family: r.u16(), Version: r.u32(), Variant: r.u8(), Finalized: r.boolean(), Bump: r.u8()}
	n := int(r.u32())
	if r.err != nil {
		return TemplateAccount{}, r.err
	}
	if TemplateBodyOffset+n > len(data) {
		return TemplateAccount{}, errors.New("template body runs past the account")
	}
	t.Body = data[TemplateBodyOffset : TemplateBodyOffset+n]
	return t, nil
}

// DecodeHint reads a Hint account.
func DecodeHint(data []byte) (HintAccount, error) {
	r, err := open(data, discHint, "Hint")
	if err != nil {
		return HintAccount{}, err
	}
	h := HintAccount{Family: r.u16()}
	h.Hint.Subject, h.Hint.Counter = r.key(), r.key()
	for i := range h.Hint.Keys {
		h.Hint.Keys[i] = r.key()
	}
	for i := range h.Hint.Texts {
		h.Hint.Texts[i] = r.str(32)
	}
	h.Bump = r.u8()
	if r.err != nil {
		return HintAccount{}, r.err
	}
	return h, h.Hint.Validate()
}

// DecodeMintAlias reads a MintAlias account.
func DecodeMintAlias(data []byte) (MintAlias, error) {
	r, err := open(data, discAlias, "MintAlias")
	if err != nil {
		return MintAlias{}, err
	}
	a := MintAlias{Mint: r.key(), Real: r.key(), Bump: r.u8()}
	return a, r.err
}

// DecodePolicy reads a Policy account.
func DecodePolicy(data []byte) (Policy, error) {
	r, err := open(data, discPolicy, "Policy")
	if err != nil {
		return Policy{}, err
	}
	p := Policy{Owner: r.key(), ID: r.u64(), Agent: r.key(), Paused: r.boolean(), Bump: r.u8(), VaultBump: r.u8()}
	n := r.u32()
	if r.err == nil && n > MaxEntries {
		return Policy{}, fmt.Errorf("%d check entries, at most %d", n, MaxEntries)
	}
	for range n {
		e := CheckEntry{Family: r.u16(), TemplateVersion: r.u32()}
		for i := range e.Params {
			e.Params[i] = r.u32()
		}
		p.Checks = append(p.Checks, e)
	}
	p.MinSignatures, p.MaxAttestationAgeS, p.MaxFutureDriftS, p.MaxSwapsPerDay = r.u8(), r.u32(), r.u32(), r.u16()
	p.Day, p.SwapsToday, p.LastAttestationMs = int64(r.u64()), r.u16(), r.u64()
	if r.boolean() {
		p.Open = &OpenSwap{
			InMint: r.key(), OutMint: r.key(), AgentIn: r.key(), AgentOut: r.key(),
			InAmount: r.u64(), MinOut: r.u64(), AgentInBefore: r.u64(), AgentOutBefore: r.u64(),
		}
	}
	return p, r.err
}
