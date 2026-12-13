package guardapi

import (
	"encoding/hex"
	"testing"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
)

// TestRequestAuthGolden is the gateway's own vector (requestauth_test.go, shared with the SDK).
func TestRequestAuthGolden(t *testing.T) {
	hash := RequestAuthHash([32]byte{1}, [32]byte{2}, [32]byte{3}, 4, 1750000000)
	if hex.EncodeToString(hash[:]) != "f4547346ed3c3b332a6a6a9ad41ffcafd39edba5ee1da79636c07ea1285f8f94" {
		t.Fatalf("hash %x", hash)
	}
}

func TestRegistrySigners(t *testing.T) {
	var keys []*secp256k1.PrivateKey
	for range 4 {
		k, _ := secp256k1.GeneratePrivateKey()
		keys = append(keys, k)
	}
	keys[1] = nil
	reg, err := ParseRegistry(registryData(3, 2, keys))
	if err != nil || reg.Version != 3 || reg.NodeCount != 4 || reg.RedundancyBuffer != 2 {
		t.Fatalf("%+v %v", reg, err)
	}
	if live := reg.LiveNodes(); len(live) != 3 || live[0] != 0 || live[1] != 2 {
		t.Fatalf("live %v", live)
	}
	bits := func(b ...int) (m [32]byte) {
		for _, i := range b {
			m[31-i/8] |= 1 << (i % 8)
		}
		return
	}
	got, err := reg.SignerKeys(bits(0, 2, 3))
	if err != nil || len(got) != 3 {
		t.Fatalf("%v", err)
	}
	var want [64]byte
	copy(want[:], keys[2].PubKey().SerializeUncompressed()[1:])
	if got[1] != want {
		t.Fatal("bit 2 is not node 2's key")
	}
	for name, b := range map[string][32]byte{"hole": bits(0, 1), "past the table": bits(0, 4), "provider bit without providers": bits(64), "empty": {}} {
		if _, err := reg.SignerKeys(b); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	for name, data := range map[string][]byte{
		"short":         registryData(3, 2, keys)[:31],
		"torn record":   registryData(3, 2, keys)[:32+96+10],
		"no buffer":     registryData(3, 0, keys),
		"other account": append([]byte{1}, registryData(3, 2, keys)[1:]...),
	} {
		if _, err := ParseRegistry(data); err == nil {
			t.Errorf("%s: parsed", name)
		}
	}
	// A coalition of one is that key.
	ck, err := SumKeys([][64]byte{want})
	if err != nil || [32]byte(want[:32]) != ck.X || [32]byte(want[32:]) != ck.Y {
		t.Fatal("sum of one key")
	}
	if _, err := SumKeys([][64]byte{{}}); err == nil {
		t.Fatal("a key off the curve was summed")
	}
}
