package guardapi

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"os"
	"sync"
	"testing"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

// The fake chain serves the account bytes the Guard program itself wrote (vectors/accounts.json, which
// the program's LiteSVM harness generates) plus SPL mints.

// Mints and other keys the fixture names.
var (
	SOL      = guardcheck.MustPubkey("So11111111111111111111111111111111111111112")
	USDC     = guardcheck.MustPubkey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v")
	Pump     = guardcheck.MustPubkey("7u5N2a6aRjL3EpmvFp5LL7dNBHqeC6EAhZ6MMsUspump") // a cg.pool hint subject, counter SOL
	TestUSDC = guardcheck.MustPubkey("111FJo4zLAGU9nzTWa6EnbV4VAmtG4FR8kcokrtZYr")   // aliased to USDC
	Unknown  = guardcheck.MustPubkey("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin") // a mint with no hint

	TokenProgram = tokenProgram
)

// Account layout offsets the tests flip.
const (
	ConfigPausedOffset      = 8 + 32 + 32
	PolicyPausedOffset      = 8 + 32 + 8 + 32
	TemplateFinalizedOffset = 8 + 2 + 4 + 1
)

// Fixture is the program-written accounts by kind.
type Fixture struct {
	Program  guardcheck.Pubkey
	Config   guardcheck.Pubkey
	Policy   guardcheck.Pubkey // [cg.aggregate v1, cg.pool v1], min_signatures 3, no open swap
	AggTpl   guardcheck.Pubkey // cg.aggregate v1 variant 0
	PoolTpl  guardcheck.Pubkey // cg.pool v1 variant 3
	PumpHint guardcheck.Pubkey
	Alias    guardcheck.Pubkey
}

// fakeChain serves accounts from a map and counts what it was asked.
type fakeChain struct {
	mu       sync.Mutex
	accounts map[guardcheck.Pubkey]*Account
	Calls    int
	Reads    map[guardcheck.Pubkey]int
	Err      error
}

func newFixture() (*fakeChain, Fixture) {
	raw, err := os.ReadFile("../../vectors/accounts.json")
	if err != nil {
		panic(err)
	}
	var doc struct {
		ProgramID string `json:"programId"`
		Accounts  []struct {
			Address string `json:"address"`
			DataHex string `json:"dataHex"`
			Kind    string `json:"kind"`
			Fields  struct {
				Variant *int            `json:"variant"`
				Open    json.RawMessage `json:"open"`
			} `json:"fields"`
		} `json:"accounts"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		panic(err)
	}
	c := &fakeChain{accounts: map[guardcheck.Pubkey]*Account{}, Reads: map[guardcheck.Pubkey]int{}}
	f := Fixture{Program: guardcheck.MustPubkey(doc.ProgramID)}
	for _, a := range doc.Accounts {
		key := guardcheck.MustPubkey(a.Address)
		data, err := hex.DecodeString(a.DataHex)
		if err != nil {
			panic(err)
		}
		switch a.Kind {
		case "config":
			f.Config = key
		case "template":
			if *a.Fields.Variant == 0 {
				f.AggTpl = key
			} else {
				f.PoolTpl = key
			}
		case "hint":
			f.PumpHint = key
		case "alias":
			f.Alias = key
		case "policy":
			if string(a.Fields.Open) != "null" {
				continue // the same policy mid-swap
			}
			f.Policy = key
		}
		c.Put(key, f.Program, data)
	}
	for m, d := range map[guardcheck.Pubkey]uint8{SOL: 9, USDC: 6, Pump: 6, TestUSDC: 6, Unknown: 6} {
		c.Put(m, TokenProgram, mintData(d))
	}
	return c, f
}

// mintData is an initialized SPL mint's data.
func mintData(decimals uint8) []byte {
	b := make([]byte, 82)
	b[44], b[45] = decimals, 1
	return b
}

func (c *fakeChain) Put(key, owner guardcheck.Pubkey, data []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.accounts[key] = &Account{Owner: owner, Data: append([]byte(nil), data...)}
}

func (c *fakeChain) Data(key guardcheck.Pubkey) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.accounts[key].Data...)
}

func (c *fakeChain) Delete(key guardcheck.Pubkey) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.accounts, key)
}

func (c *fakeChain) GetAccounts(_ context.Context, keys []guardcheck.Pubkey) ([]*Account, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.Calls++
	if c.Err != nil {
		return nil, c.Err
	}
	out := make([]*Account, len(keys))
	for i, k := range keys {
		c.Reads[k]++
		if a, ok := c.accounts[k]; ok {
			cp := *a
			cp.Data = append([]byte(nil), a.Data...)
			out[i] = &cp
		}
	}
	return out, nil
}

func curatedSet(t testing.TB) guardcheck.CuratedSet {
	t.Helper()
	set, err := guardcheck.CuratedTemplates()
	if err != nil {
		t.Fatal(err)
	}
	return set
}
