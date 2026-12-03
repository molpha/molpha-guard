package guardcheck

import (
	"encoding/hex"
	"encoding/json"
	"os"
	"strconv"
	"testing"
)

type vectors struct {
	Templates []struct {
		Shape   string `json:"shape"`
		BodyHex string `json:"bodyHex"`
	} `json:"templates"`
	Cases []struct {
		Name    string `json:"name"`
		Shape   string `json:"shape"`
		Request struct {
			InMint, OutMint  string
			InAmount, MinOut string
		} `json:"request"`
		Decimals  struct{ In, Out uint8 } `json:"decimals"`
		Policy    Policy                  `json:"policy"`
		Pin       *PoolPin                `json:"pin"`
		Slots     map[string]string       `json:"slots"`
		Canonical string                  `json:"canonical"`
		SourceID  string                  `json:"sourceId"`
	} `json:"cases"`
}

var shapeIDs = map[string]uint8{"agg": ShapeAgg, "pool_xin_yq": ShapePoolXinYQ, "pool_xin_y": ShapePoolXinY, "pool_xout_yq": ShapePoolXoutYQ, "pool_xout_y": ShapePoolXoutY}

func load(t *testing.T) vectors {
	raw, err := os.ReadFile("../../vectors/render.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func TestVectors(t *testing.T) {
	v := load(t)
	templates := map[uint8]Template{}
	for _, tv := range v.Templates {
		b, _ := hex.DecodeString(tv.BodyHex)
		tpl, err := DecodeTemplate(b)
		if err != nil {
			t.Fatalf("%s: %v", tv.Shape, err)
		}
		if tpl.Shape != shapeIDs[tv.Shape] {
			t.Fatalf("%s: shape byte %d", tv.Shape, tpl.Shape)
		}
		templates[tpl.Shape] = tpl
	}
	for _, c := range v.Cases {
		in, _ := strconv.ParseUint(c.Request.InAmount, 10, 64)
		mo, _ := strconv.ParseUint(c.Request.MinOut, 10, 64)
		req := Request{InMint: c.Request.InMint, OutMint: c.Request.OutMint, InAmount: in, MinOut: mo}
		shape, err := ShapeOf(req, c.Pin)
		if err != nil || shape != shapeIDs[c.Shape] {
			t.Fatalf("%s: shape %d %v", c.Name, shape, err)
		}
		vals, err := SlotValues(shape, req, c.Decimals.In, c.Decimals.Out, c.Policy, c.Pin)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		for k, want := range c.Slots {
			id, _ := strconv.Atoi(k)
			if vals[uint8(id)] != want {
				t.Errorf("%s: slot %d = %q, want %q", c.Name, id, vals[uint8(id)], want)
			}
		}
		out, err := Render(templates[shape], vals)
		if err != nil {
			t.Fatalf("%s: %v", c.Name, err)
		}
		if string(out) != c.Canonical {
			t.Fatalf("%s: render differs", c.Name)
		}
		id := SourceID(out)
		if "0x"+hex.EncodeToString(id[:]) != c.SourceID {
			t.Fatalf("%s: sourceId differs", c.Name)
		}
	}
}

func TestRefusals(t *testing.T) {
	r := Request{InMint: "So11111111111111111111111111111111111111112", OutMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", InAmount: 1, MinOut: 1}
	if _, err := SlotValues(ShapeAgg, r, 10, 6, Policy{}, nil); err == nil {
		t.Error("decimals above 9 accepted")
	}
	if _, err := SlotValues(ShapeAgg, r, 9, 6, Policy{MaxDeviationBps: 10000}, nil); err == nil {
		t.Error("max_deviation_bps 10000 accepted")
	}
	if _, err := SlotValues(ShapePoolXinYQ, r, 9, 6, Policy{}, nil); err == nil {
		t.Error("wrong shape accepted")
	}
	if _, err := DecodeTemplate([]byte("MGT1\x00\x01\x00\x07")); err == nil {
		t.Error("bad tag accepted")
	}
}
