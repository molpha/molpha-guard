package guardapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

// Account is an account's owner and data.
type Account struct {
	Owner guardcheck.Pubkey
	Data  []byte
}

// Chain reads accounts; a missing account is nil.
type Chain interface {
	GetAccounts(ctx context.Context, keys []guardcheck.Pubkey) ([]*Account, error)
}

// RPC is a Solana JSON-RPC client for getMultipleAccounts. Its URL may carry a key: it is never logged
// and never quoted in an error.
type RPC struct {
	url    string
	client *http.Client
}

// NewRPC returns a client for url.
func NewRPC(url string, client *http.Client) *RPC {
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	return &RPC{url: url, client: client}
}

// maxAccountsPerCall is getMultipleAccounts' limit.
const maxAccountsPerCall = 100

// GetAccounts reads keys at confirmed commitment.
func (c *RPC) GetAccounts(ctx context.Context, keys []guardcheck.Pubkey) ([]*Account, error) {
	out := make([]*Account, 0, len(keys))
	for start := 0; start < len(keys); start += maxAccountsPerCall {
		end := min(start+maxAccountsPerCall, len(keys))
		got, err := c.getMultiple(ctx, keys[start:end])
		if err != nil {
			return nil, err
		}
		out = append(out, got...)
	}
	return out, nil
}

func (c *RPC) getMultiple(ctx context.Context, keys []guardcheck.Pubkey) ([]*Account, error) {
	addrs := make([]string, len(keys))
	for i, k := range keys {
		addrs[i] = k.String()
	}
	body, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": "getMultipleAccounts",
		"params": []any{addrs, map[string]string{"encoding": "base64", "commitment": "confirmed"}},
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url, bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("rpc: bad request")
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New("rpc: unreachable") // the error would quote the URL
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return nil, errors.New("rpc: reading the answer failed")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("rpc: HTTP %d", resp.StatusCode)
	}
	var r struct {
		Result *struct {
			Value []*struct {
				Owner string    `json:"owner"`
				Data  [2]string `json:"data"`
			} `json:"value"`
		} `json:"result"`
		Error *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(raw, &r); err != nil {
		return nil, errors.New("rpc: answer is not JSON-RPC")
	}
	if r.Error != nil {
		return nil, fmt.Errorf("rpc: error %d", r.Error.Code)
	}
	if r.Result == nil || len(r.Result.Value) != len(keys) {
		return nil, errors.New("rpc: answer has the wrong number of accounts")
	}
	out := make([]*Account, len(keys))
	for i, v := range r.Result.Value {
		if v == nil {
			continue
		}
		owner, err := guardcheck.ParsePubkey(v.Owner)
		if err != nil || v.Data[1] != "base64" {
			return nil, errors.New("rpc: malformed account")
		}
		data, err := base64.StdEncoding.DecodeString(v.Data[0])
		if err != nil {
			return nil, errors.New("rpc: malformed account data")
		}
		out[i] = &Account{Owner: owner, Data: data}
	}
	return out, nil
}

// DefaultAccountTTL is how long a policy, hint, alias, mint, config or registry read is reused. A stale
// read can only render a source the program refuses (WrongSource), never a pass it would not give.
const DefaultAccountTTL = 2 * time.Second

const (
	maxRecent = 4096
	maxFinal  = 512
)

type recent struct {
	acc *Account // nil: the account did not exist
	at  time.Time
}

// Reader reads accounts with two caches: accounts that change for a short TTL, and accounts that can
// no longer change (finalized templates, registry snapshots) for as long as the process lives
// (bounded).
type Reader struct {
	chain Chain
	ttl   time.Duration
	now   func() time.Time

	mu     sync.Mutex
	recent map[guardcheck.Pubkey]recent
	final  map[guardcheck.Pubkey]*Account
}

// NewReader returns a reader over chain; ttl <= 0 means DefaultAccountTTL.
func NewReader(chain Chain, ttl time.Duration) *Reader {
	if ttl <= 0 {
		ttl = DefaultAccountTTL
	}
	return &Reader{chain: chain, ttl: ttl, now: time.Now,
		recent: map[guardcheck.Pubkey]recent{}, final: map[guardcheck.Pubkey]*Account{}}
}

// Get returns the accounts at keys (nil for a missing one), reading what neither cache holds in one
// batched call.
func (r *Reader) Get(ctx context.Context, keys []guardcheck.Pubkey) (map[guardcheck.Pubkey]*Account, error) {
	out := make(map[guardcheck.Pubkey]*Account, len(keys))
	var missing []guardcheck.Pubkey
	now := r.now()
	r.mu.Lock()
	for _, k := range keys {
		if _, done := out[k]; done {
			continue
		}
		if a, ok := r.final[k]; ok {
			out[k] = a
			continue
		}
		if c, ok := r.recent[k]; ok && now.Sub(c.at) < r.ttl {
			out[k] = c.acc
			continue
		}
		out[k] = nil
		missing = append(missing, k)
	}
	r.mu.Unlock()
	if len(missing) == 0 {
		return out, nil
	}
	got, err := r.chain.GetAccounts(ctx, missing)
	if err != nil {
		return nil, err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.recent)+len(got) > maxRecent {
		clear(r.recent)
	}
	for i, k := range missing {
		var a *Account
		if i < len(got) {
			a = got[i]
		}
		out[k] = a
		r.recent[k] = recent{acc: a, at: now}
	}
	return out, nil
}

// KeepFinal holds an account whose bytes can no longer change.
func (r *Reader) KeepFinal(key guardcheck.Pubkey, acc *Account) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.final) >= maxFinal {
		clear(r.final)
	}
	r.final[key] = acc
}
