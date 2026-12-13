package guardapi

import (
	"crypto/ed25519"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/mr-tron/base58"
	"golang.org/x/crypto/sha3"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

// DefaultSponsoredRoundsPerDay bounds each sponsored policy's rounds per UTC day when no cap is set.
const DefaultSponsoredRoundsPerDay = 500

// RequestAuthHash is keccak256("MOLPHA_REQAUTH_V1" || programId || gatewayPda || sourceId || u8 quorum
// || u64le(authTimestamp)), the digest the gateway verifies.
func RequestAuthHash(program, gateway, sourceID [32]byte, quorum uint8, authTimestamp uint64) [32]byte {
	h := sha3.NewLegacyKeccak256()
	h.Write([]byte("MOLPHA_REQAUTH_V1"))
	h.Write(program[:])
	h.Write(gateway[:])
	h.Write(sourceID[:])
	h.Write([]byte{quorum})
	h.Write(binary.LittleEndian.AppendUint64(nil, authTimestamp))
	var out [32]byte
	h.Sum(out[:0])
	return out
}

// Sponsor runs the checks of a few listed policies (the demo's) on Molpha's subscription: it signs
// RequestAuth as a delegate of that subscription. Rounds are counted per policy per UTC day in memory;
// the delegate's on-chain max_data_requests is the hard bound behind it.
type Sponsor struct {
	owner, delegate [32]byte
	key             ed25519.PrivateKey
	perDay          int
	policies        map[guardcheck.Pubkey]bool
	now             func() time.Time

	mu   sync.Mutex
	day  int64
	used map[guardcheck.Pubkey]int
}

// SponsorOptions configure a Sponsor.
type SponsorOptions struct {
	SubscriptionOwner guardcheck.Pubkey
	DelegateKey       ed25519.PrivateKey // ParseDelegateKey
	Policies          []guardcheck.Pubkey
	PerDay            int // per policy; 0: DefaultSponsoredRoundsPerDay
}

// NewSponsor returns a sponsor, or an error when the options cannot sign.
func NewSponsor(o SponsorOptions) (*Sponsor, error) {
	if len(o.DelegateKey) != ed25519.PrivateKeySize {
		return nil, errors.New("the delegate key must be a 64-byte Ed25519 key")
	}
	if o.SubscriptionOwner == (guardcheck.Pubkey{}) {
		return nil, errors.New("no subscription owner")
	}
	if len(o.Policies) == 0 {
		return nil, errors.New("no sponsored policies")
	}
	if o.PerDay < 0 {
		return nil, errors.New("the daily cap must not be negative")
	}
	if o.PerDay == 0 {
		o.PerDay = DefaultSponsoredRoundsPerDay
	}
	s := &Sponsor{owner: o.SubscriptionOwner, key: o.DelegateKey, perDay: o.PerDay,
		policies: map[guardcheck.Pubkey]bool{}, used: map[guardcheck.Pubkey]int{}, now: time.Now}
	copy(s.delegate[:], o.DelegateKey.Public().(ed25519.PublicKey))
	for _, p := range o.Policies {
		s.policies[p] = true
	}
	return s, nil
}

// ParseDelegateKey reads a Solana keypair: the keygen file's JSON array of 64 bytes, or base58 of the
// 64 bytes. The public half must match the seed. Errors never quote the input.
func ParseDelegateKey(s string) (ed25519.PrivateKey, error) {
	s = strings.TrimSpace(s)
	var raw []byte
	if strings.HasPrefix(s, "[") {
		var arr []int
		if err := json.Unmarshal([]byte(s), &arr); err != nil {
			return nil, errors.New("the delegate key is not a JSON byte array")
		}
		for _, v := range arr {
			if v < 0 || v > 255 {
				return nil, errors.New("the delegate key array holds a value outside 0..255")
			}
			raw = append(raw, byte(v))
		}
	} else {
		b, err := base58.Decode(s)
		if err != nil {
			return nil, errors.New("the delegate key is neither a JSON byte array nor base58")
		}
		raw = b
	}
	if len(raw) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("the delegate key is %d bytes, want 64", len(raw))
	}
	key := ed25519.NewKeyFromSeed(raw[:32])
	if string(key[32:]) != string(raw[32:]) {
		return nil, errors.New("the delegate key's public half does not match its seed")
	}
	return key, nil
}

// Delegate is the consumer authority the sponsor signs as.
func (s *Sponsor) Delegate() guardcheck.Pubkey { return s.delegate }

// Owner is the sponsoring subscription's owner.
func (s *Sponsor) Owner() guardcheck.Pubkey { return s.owner }

// PerDay is each policy's daily cap.
func (s *Sponsor) PerDay() int { return s.perDay }

// Policies lists the sponsored policies.
func (s *Sponsor) Policies() []guardcheck.Pubkey {
	out := make([]guardcheck.Pubkey, 0, len(s.policies))
	for p := range s.policies {
		out = append(out, p)
	}
	return out
}

// Covers reports whether the policy's checks are sponsored.
func (s *Sponsor) Covers(policy guardcheck.Pubkey) bool { return s != nil && s.policies[policy] }

func (s *Sponsor) roll() int64 {
	day := s.now().UTC().Unix() / 86400
	if day != s.day {
		s.day = day
		clear(s.used)
	}
	return day
}

// Reserve takes one of today's rounds of the policy. release gives it back (the round did not reach
// the nodes); ok is false when the cap is spent, and retryAfter is the seconds to the next UTC day.
func (s *Sponsor) Reserve(policy guardcheck.Pubkey) (release func(), retryAfter int64, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	day := s.roll()
	if s.used[policy] >= s.perDay {
		return nil, (day+1)*86400 - s.now().UTC().Unix(), false
	}
	s.used[policy]++
	var once sync.Once
	return func() {
		once.Do(func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.day == day && s.used[policy] > 0 {
				s.used[policy]--
			}
		})
	}, 0, true
}

// Remaining is what is left of the policy's cap today.
func (s *Sponsor) Remaining(policy guardcheck.Pubkey) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.roll()
	return s.perDay - s.used[policy]
}

// Auth is RequestAuth as the execute route takes it.
type Auth struct {
	ConsumerAuthority string `json:"consumerAuthority"`
	SubscriptionOwner string `json:"subscriptionOwner"`
	AuthSig           string `json:"authSig"`
	AuthTimestamp     uint64 `json:"authTimestamp"`
}

// Sign signs RequestAuth for a round of sourceID at quorum on the gateway at gatewayPDA of program.
func (s *Sponsor) Sign(program, gatewayPDA, sourceID [32]byte, quorum uint8) Auth {
	ts := uint64(max(s.now().Unix(), 0))
	hash := RequestAuthHash(program, gatewayPDA, sourceID, quorum, ts)
	return Auth{
		ConsumerAuthority: base58.Encode(s.delegate[:]),
		SubscriptionOwner: base58.Encode(s.owner[:]),
		AuthSig:           base58.Encode(ed25519.Sign(s.key, hash[:])),
		AuthTimestamp:     ts,
	}
}
