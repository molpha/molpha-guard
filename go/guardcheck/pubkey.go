package guardcheck

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"math/big"

	"filippo.io/edwards25519"
)

// Pubkey is a Solana address.
type Pubkey [32]byte

const b58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"

var b58Index = func() (m [256]int8) {
	for i := range m {
		m[i] = -1
	}
	for i, c := range b58Alphabet {
		m[c] = int8(i)
	}
	return
}()

// String is the base58 form.
func (p Pubkey) String() string {
	n := new(big.Int).SetBytes(p[:])
	var out []byte
	mod, base := new(big.Int), big.NewInt(58)
	for n.Sign() > 0 {
		n.DivMod(n, base, mod)
		out = append(out, b58Alphabet[mod.Int64()])
	}
	for _, b := range p {
		if b != 0 {
			break
		}
		out = append(out, '1')
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	return string(out)
}

// ParsePubkey reads a base58 address. It accepts only the canonical form of 32 bytes.
func ParsePubkey(s string) (Pubkey, error) {
	if s == "" || len(s) > 44 {
		return Pubkey{}, errors.New("not a base58 address")
	}
	n := new(big.Int)
	base := big.NewInt(58)
	for i := 0; i < len(s); i++ {
		d := b58Index[s[i]]
		if d < 0 {
			return Pubkey{}, errors.New("not a base58 address")
		}
		n.Mul(n, base).Add(n, big.NewInt(int64(d)))
	}
	if n.BitLen() > 256 {
		return Pubkey{}, errors.New("not a 32-byte address")
	}
	var p Pubkey
	n.FillBytes(p[:])
	if p.String() != s {
		return Pubkey{}, errors.New("not a canonical 32-byte address")
	}
	return p, nil
}

// MustPubkey parses a constant address and panics on a bad one.
func MustPubkey(s string) Pubkey {
	p, err := ParsePubkey(s)
	if err != nil {
		panic(err)
	}
	return p
}

// FindProgramAddress is Solana's PDA derivation: the highest bump whose hash is off the ed25519 curve.
func FindProgramAddress(seeds [][]byte, program Pubkey) (Pubkey, uint8, error) {
	for bump := 255; bump >= 0; bump-- {
		h := sha256.New()
		for _, s := range seeds {
			h.Write(s)
		}
		h.Write([]byte{byte(bump)})
		h.Write(program[:])
		h.Write([]byte("ProgramDerivedAddress"))
		var p Pubkey
		copy(p[:], h.Sum(nil))
		if _, err := new(edwards25519.Point).SetBytes(p[:]); err != nil {
			return p, uint8(bump), nil
		}
	}
	return Pubkey{}, 0, errors.New("no viable bump")
}

func mustPDA(program Pubkey, seeds ...[]byte) Pubkey {
	p, _, err := FindProgramAddress(seeds, program)
	if err != nil {
		panic(err) // no bump in 256 is off the curve: does not happen
	}
	return p
}

func le16(v uint16) []byte { return binary.LittleEndian.AppendUint16(nil, v) }
func le32(v uint32) []byte { return binary.LittleEndian.AppendUint32(nil, v) }
func le64(v uint64) []byte { return binary.LittleEndian.AppendUint64(nil, v) }

// PDAs of the Guard program's accounts (spec v0.2 §9.1).
func ConfigPDA(program Pubkey) Pubkey { return mustPDA(program, []byte("config")) }

func TemplatePDA(program Pubkey, family uint16, version uint32, variant uint8) Pubkey {
	return mustPDA(program, []byte("template"), le16(family), le32(version), []byte{variant})
}

func HintPDA(program Pubkey, family uint16, mint Pubkey) Pubkey {
	return mustPDA(program, []byte("hint"), le16(family), mint[:])
}

func AliasPDA(program Pubkey, mint Pubkey) Pubkey { return mustPDA(program, []byte("alias"), mint[:]) }

func PolicyPDA(program Pubkey, owner Pubkey, id uint64) Pubkey {
	return mustPDA(program, []byte("policy"), owner[:], le64(id))
}

func VaultPDA(program Pubkey, policy Pubkey) Pubkey {
	return mustPDA(program, []byte("vault"), policy[:])
}
