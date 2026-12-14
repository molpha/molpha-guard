package guardapi

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

// NodeSlots is how many signer bits are operator nodes: bit i < NodeSlots is node slot i, bit
// NodeSlots+p is provider slot p.
const NodeSlots = 64

// Registry is a Molpha Registry snapshot: one version's node and provider records, laid out by
// signer bit. A record with a zero account is a hole.
type Registry struct {
	Version          uint32
	NodeCount        int
	ProviderCount    int
	RedundancyBuffer uint8
	Accounts         [256]guardcheck.Pubkey
	Keys             [256][64]byte // x, y of the signing key
}

const (
	registryHeaderLen = 32 // discriminator + i64, i64, u32, u8 node_count, u8 provider_count, u8 buffer, u8 bump
	registryRecordLen = 96 // account, x, y
)

var registryDiscriminator = accountDiscriminator("Registry")

func accountDiscriminator(name string) [8]byte {
	sum := sha256.Sum256([]byte("account:" + name))
	var d [8]byte
	copy(d[:], sum[:8])
	return d
}

// RegistryPDA is ["molpha_registry", u32le version] under the Molpha program.
func RegistryPDA(program guardcheck.Pubkey, version uint32) guardcheck.Pubkey {
	k, _, err := guardcheck.FindProgramAddress([][]byte{[]byte("molpha_registry"), binary.LittleEndian.AppendUint32(nil, version)}, program)
	if err != nil {
		panic(err) // a PDA with these seeds always exists
	}
	return k
}

// ParseRegistry reads a Registry account (the layout the gateway's solana.parseRegistry reads).
func ParseRegistry(data []byte) (Registry, error) {
	if len(data) < registryHeaderLen || [8]byte(data[:8]) != registryDiscriminator {
		return Registry{}, errors.New("not a Registry account")
	}
	if (len(data)-registryHeaderLen)%registryRecordLen != 0 {
		return Registry{}, fmt.Errorf("Registry length %d is not a header and whole records", len(data))
	}
	capacity := (len(data) - registryHeaderLen) / registryRecordLen
	out := Registry{
		Version:          binary.LittleEndian.Uint32(data[24:28]),
		NodeCount:        int(data[28]),
		ProviderCount:    int(data[29]),
		RedundancyBuffer: data[30],
	}
	if out.NodeCount > NodeSlots || out.ProviderCount > 256-NodeSlots || out.NodeCount+out.ProviderCount > capacity ||
		out.RedundancyBuffer < 1 || out.RedundancyBuffer > 8 {
		return Registry{}, errors.New("invalid Registry counts")
	}
	read := func(bit, record int) {
		off := registryHeaderLen + record*registryRecordLen
		copy(out.Accounts[bit][:], data[off:off+32])
		copy(out.Keys[bit][:], data[off+32:off+96])
	}
	for i := 0; i < out.NodeCount; i++ {
		read(i, i)
	}
	for p := 0; p < out.ProviderCount; p++ {
		read(NodeSlots+p, out.NodeCount+p)
	}
	return out, nil
}

// SignerKeys returns the signing key (x || y) of every set bit of a signers bitmap, in ascending bit
// order: the keys the Guard program sums. A bit past the tables or on a hole is an error.
func (r Registry) SignerKeys(bitmap [32]byte) ([][64]byte, error) {
	var keys [][64]byte
	for bit := 0; bit < 256; bit++ {
		if bitmap[31-bit/8]&(1<<uint(bit%8)) == 0 {
			continue
		}
		if (bit < NodeSlots && bit >= r.NodeCount) || (bit >= NodeSlots && bit-NodeSlots >= r.ProviderCount) {
			return nil, fmt.Errorf("signer bit %d is outside registry version %d", bit, r.Version)
		}
		if r.Accounts[bit] == (guardcheck.Pubkey{}) || r.Keys[bit] == ([64]byte{}) {
			return nil, fmt.Errorf("signer bit %d is a hole in registry version %d", bit, r.Version)
		}
		keys = append(keys, r.Keys[bit])
	}
	if len(keys) == 0 {
		return nil, errors.New("signers bitmap is empty")
	}
	return keys, nil
}

// CoalitionKey is the affine sum of the signers' secp256k1 keys, as guarded_open takes it.
type CoalitionKey struct{ X, Y [32]byte }

// SumKeys adds signing keys (x || y).
func SumKeys(keys [][64]byte) (CoalitionKey, error) {
	if len(keys) == 0 {
		return CoalitionKey{}, errors.New("coalition has no signers")
	}
	var sum secp256k1.JacobianPoint
	for i, key := range keys {
		pub, err := affine(key)
		if err != nil {
			return CoalitionKey{}, fmt.Errorf("signer key %d: %w", i, err)
		}
		var p secp256k1.JacobianPoint
		pub.AsJacobian(&p)
		if i == 0 {
			sum = p
			continue
		}
		secp256k1.AddNonConst(&sum, &p, &sum)
	}
	if (sum.X.IsZero() && sum.Y.IsZero()) || sum.Z.IsZero() {
		return CoalitionKey{}, errors.New("coalition key is the point at infinity")
	}
	sum.ToAffine()
	return CoalitionKey{X: *sum.X.Bytes(), Y: *sum.Y.Bytes()}, nil
}

func affine(key [64]byte) (*secp256k1.PublicKey, error) {
	var x, y secp256k1.FieldVal
	if x.SetByteSlice(key[:32]) || y.SetByteSlice(key[32:]) {
		return nil, errors.New("not a field element")
	}
	pub := secp256k1.NewPublicKey(&x, &y)
	if !pub.IsOnCurve() {
		return nil, errors.New("not on the curve")
	}
	return pub, nil
}

// LiveNodes are the node slots of a version that are not holes.
func (r Registry) LiveNodes() []int {
	var out []int
	for i := 0; i < r.NodeCount; i++ {
		if r.Accounts[i] != (guardcheck.Pubkey{}) {
			out = append(out, i)
		}
	}
	return out
}

// SealKey is a node's key to encrypt a private source for.
type SealKey struct {
	Index uint32
	Key   *secp256k1.PublicKey
}

// CheckNodeKeys compares the gateway's node list against the registry: every live node slot must be
// listed, with the signing key its record holds. The gateway is trusted to carry the round, not to
// name the keys a source is encrypted for, so a key the chain does not hold is refused.
func (r Registry) CheckNodeKeys(nodes []GatewayNode) ([]SealKey, error) {
	listed := map[uint32]string{}
	for _, n := range nodes {
		listed[n.Index] = n.SigningKey
	}
	var out []SealKey
	for _, i := range r.LiveNodes() {
		hexKey, ok := listed[uint32(i)]
		if !ok {
			return nil, fmt.Errorf("the gateway does not list live node %d of registry version %d", i, r.Version)
		}
		raw, err := hex.DecodeString(strings.TrimPrefix(hexKey, "0x"))
		if err != nil {
			return nil, fmt.Errorf("node %d signing key is not hex", i)
		}
		pub, err := secp256k1.ParsePubKey(raw)
		if err != nil {
			return nil, fmt.Errorf("node %d signing key: %v", i, err)
		}
		var xy [64]byte
		copy(xy[:], pub.SerializeUncompressed()[1:])
		if xy != r.Keys[i] {
			return nil, fmt.Errorf("the gateway's key for node %d differs from registry version %d", i, r.Version)
		}
		out = append(out, SealKey{Index: uint32(i), Key: pub})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("registry version %d has no live nodes", r.Version)
	}
	return out, nil
}
