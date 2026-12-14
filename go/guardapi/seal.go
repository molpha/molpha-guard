package guardapi

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strconv"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"golang.org/x/crypto/sha3"
)

// KeyPlaceholder is how a curated template names Molpha's CoinGecko key.
const KeyPlaceholder = "{{secret.CG_KEY}}"

// Bundle is an encKeyBundle as the gateway's execute routes take it: hex fields, envelopes keyed by
// node index.
type Bundle struct {
	EphemeralPub string            `json:"ephemeralPub"`
	NonceSym     string            `json:"nonceSym"`
	Ciphertext   string            `json:"ciphertext"`
	Envelopes    map[string]string `json:"envelopes"`
}

// Fill replaces every placeholder in the canonical source with key. A source without one is refused:
// it would not need sealing, and a check template always names the key.
func Fill(canonical []byte, key string) ([]byte, error) {
	if key == "" {
		return nil, errors.New("no key to fill")
	}
	if !bytes.Contains(canonical, []byte(KeyPlaceholder)) {
		return nil, errors.New("the source names no key")
	}
	return bytes.ReplaceAll(canonical, []byte(KeyPlaceholder), []byte(key)), nil
}

// Seal encrypts plaintext the way the SDK's encryptForNodes does and the node's codec.DecryptSource
// reads it: AES-256-GCM under a fresh key, and that key wrapped for each node with AES-256-GCM under
// keccak256 of the compressed ECDH point of a fresh secp256k1 key and the node's signing key.
func Seal(plaintext []byte, nodes []SealKey) (*Bundle, error) {
	if len(nodes) == 0 {
		return nil, errors.New("no nodes to seal for")
	}
	symKey := make([]byte, 32)
	nonceSym := make([]byte, 12)
	if _, err := rand.Read(symKey); err != nil {
		return nil, err
	}
	if _, err := rand.Read(nonceSym); err != nil {
		return nil, err
	}
	ciphertext, err := gcmSeal(symKey, nonceSym, plaintext)
	if err != nil {
		return nil, err
	}
	eph, err := secp256k1.GeneratePrivateKey()
	if err != nil {
		return nil, err
	}
	b := &Bundle{
		EphemeralPub: hex.EncodeToString(eph.PubKey().SerializeCompressed()),
		NonceSym:     hex.EncodeToString(nonceSym),
		Ciphertext:   hex.EncodeToString(ciphertext),
		Envelopes:    make(map[string]string, len(nodes)),
	}
	for _, n := range nodes {
		nonceEnv := make([]byte, 12)
		if _, err := rand.Read(nonceEnv); err != nil {
			return nil, err
		}
		wrapped, err := gcmSeal(sharedKey(&eph.Key, n.Key), nonceEnv, symKey)
		if err != nil {
			return nil, err
		}
		b.Envelopes[strconv.FormatUint(uint64(n.Index), 10)] = hex.EncodeToString(append(nonceEnv, wrapped...))
	}
	return b, nil
}

// sharedKey is keccak256 of the compressed point scalar·pub.
func sharedKey(scalar *secp256k1.ModNScalar, pub *secp256k1.PublicKey) []byte {
	var p, shared secp256k1.JacobianPoint
	pub.AsJacobian(&p)
	secp256k1.ScalarMultNonConst(scalar, &p, &shared)
	shared.ToAffine()
	h := sha3.NewLegacyKeccak256()
	h.Write(secp256k1.NewPublicKey(&shared.X, &shared.Y).SerializeCompressed())
	return h.Sum(nil)
}

func gcmSeal(key, nonce, plaintext []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	g, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	return g.Seal(nil, nonce, plaintext, nil), nil
}
