package guardapi

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ed25519"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"github.com/mr-tron/base58"
	"golang.org/x/crypto/sha3"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

// testKey stands for Molpha's CoinGecko key. It is not a real key.
const testKey = "test-cg-key-not-real-0001"

var (
	molphaProgram = guardcheck.Pubkey{0x4d, 0x6f, 1}
	gatewayPDA    = guardcheck.Pubkey{0x67, 0x77, 2}
)

// registryData builds a Registry account: node slots, a hole where key is nil.
func registryData(version uint32, buffer uint8, keys []*secp256k1.PrivateKey) []byte {
	d := registryDiscriminator
	b := append([]byte(nil), d[:]...)
	b = append(b, make([]byte, 16)...) // grace_active_until, active_from
	b = binary.LittleEndian.AppendUint32(b, version)
	b = append(b, byte(len(keys)), 0, buffer, 255)
	for i, k := range keys {
		rec := make([]byte, registryRecordLen)
		if k != nil {
			rec[0], rec[1] = byte(i+1), 0xAA // any nonzero account
			copy(rec[32:], k.PubKey().SerializeUncompressed()[1:])
		}
		b = append(b, rec...)
	}
	return b
}

// gatewayMock is a gateway: /v1/info, /v1/nodes, and both execute routes, answering as answer says.
type gatewayMock struct {
	t       *testing.T
	nodes   []*secp256k1.PrivateKey
	version uint32
	program guardcheck.Pubkey
	// listKey overrides a node's listed key (index → hex).
	listKey map[uint32]string

	mu     sync.Mutex
	calls  []*http.Request
	bodies [][]byte
	// answer writes an execute answer; nil answers a PASS signed by bits 0..2.
	answer func(w http.ResponseWriter, r *http.Request, body map[string]any)
}

func (g *gatewayMock) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/v1/info":
		writeJSON(w, 200, map[string]any{"status": "ok", "data": map[string]any{
			"programId": g.program.String(), "gatewayPda": gatewayPDA.String(), "network": "solana:test"}})
	case "/v1/nodes":
		var nodes []map[string]any
		for i, k := range g.nodes {
			if k == nil {
				continue
			}
			key := hex.EncodeToString(k.PubKey().SerializeCompressed())
			if v, ok := g.listKey[uint32(i)]; ok {
				key = v
			}
			nodes = append(nodes, map[string]any{"index": i, "peerId": "p", "address": "a", "signingKey": key})
		}
		writeJSON(w, 200, map[string]any{"status": "ok", "data": map[string]any{"nodes": nodes,
			"registry": map[string]any{"version": g.version, "nodeCount": len(g.nodes), "slotCount": len(g.nodes), "redundancyBuffer": 2}}})
	case "/v1/round/execute", "/v1/x402/execute":
		raw, _ := io.ReadAll(r.Body)
		g.mu.Lock()
		g.calls = append(g.calls, r)
		g.bodies = append(g.bodies, raw)
		g.mu.Unlock()
		var body map[string]any
		if err := json.Unmarshal(raw, &body); err != nil {
			g.t.Errorf("execute body: %v", err)
		}
		if g.answer != nil {
			g.answer(w, r, body)
			return
		}
		g.pass(w, body, 1, 0b111)
	default:
		http.NotFound(w, r)
	}
}

// pass answers a round as the gateway does: the attestation's shape (field sizes as on chain), the
// sourceId the request named, and every hex field without a 0x prefix, as the gateway writes them. The
// signature material is filler.
func (g *gatewayMock) pass(w http.ResponseWriter, body map[string]any, value byte, bitmap byte) {
	var v, bm [32]byte
	v[31], bm[31] = value, bitmap
	sourceID, _ := body["sourceId"].(string)
	writeJSON(w, 200, map[string]any{"status": "completed", "data": map[string]any{
		"roundId": strings.Repeat("ab", 32),
		"attestation": map[string]any{
			"payload": map[string]any{"value": hex.EncodeToString(v[:]), "sourceId": strings.TrimPrefix(sourceID, "0x"), "registryVersion": g.version,
				"signaturesRequired": 3, "timestamp": 1765000000100},
			"signature": map[string]any{"signature": strings.Repeat("11", 32), "commitment": strings.Repeat("22", 20),
				"signersBitmap": hex.EncodeToString(bm[:])},
		},
	}})
}

func (g *gatewayMock) executes() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return len(g.calls)
}

func (g *gatewayMock) last() (*http.Request, []byte, map[string]any) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.calls) == 0 {
		g.t.Fatal("the gateway was not asked to run a round")
	}
	raw := g.bodies[len(g.bodies)-1]
	var body map[string]any
	_ = json.Unmarshal(raw, &body)
	return g.calls[len(g.calls)-1], raw, body
}

// fixedBudget is a per-second budget whose clock stands still, so a test never straddles a window.
func fixedBudget(perSecond uint64) *Budget {
	b := NewBudget(perSecond, 0, 0)
	b.now = func() time.Time { return time.Unix(1000, 0) }
	return b
}

type harness struct {
	f       Fixture
	chain   *fakeChain
	gw      *gatewayMock
	svc     *Service
	srv     *httptest.Server
	logs    *bytes.Buffer
	sponsor ed25519.PrivateKey
}

func newHarness(t *testing.T, sponsored bool) *harness {
	t.Helper()
	chain, f := newFixture()
	var nodes []*secp256k1.PrivateKey
	for range 5 {
		k, err := secp256k1.GeneratePrivateKey()
		if err != nil {
			t.Fatal(err)
		}
		nodes = append(nodes, k)
	}
	nodes[3] = nil // a hole: a removed node's slot
	chain.Put(RegistryPDA(molphaProgram, 7), molphaProgram, registryData(7, 2, nodes))
	gw := &gatewayMock{t: t, nodes: nodes, version: 7, program: molphaProgram}
	gws := httptest.NewServer(gw)
	t.Cleanup(gws.Close)

	logs := &bytes.Buffer{}
	reader := NewReader(chain, time.Minute)
	svc := &Service{
		Preparer: NewPreparer(f.Program, reader, curatedSet(t)), Reader: reader, Gateway: NewGateway(gws.URL, nil),
		MolphaProgram: molphaProgram, Key: testKey, Budget: fixedBudget(1000), Metrics: NewMetrics(),
		Log: slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}
	h := &harness{f: f, chain: chain, gw: gw, svc: svc, logs: logs}
	if sponsored {
		_, key, _ := ed25519.GenerateKey(nil)
		sp, err := NewSponsor(SponsorOptions{SubscriptionOwner: guardcheck.Pubkey{9}, DelegateKey: key, Policies: []guardcheck.Pubkey{f.Policy}, PerDay: 2})
		if err != nil {
			t.Fatal(err)
		}
		svc.Sponsor, h.sponsor = sp, key
	}
	h.srv = httptest.NewServer((&Server{Service: svc}).Handler())
	t.Cleanup(h.srv.Close)
	t.Cleanup(func() {
		if strings.Contains(logs.String(), testKey) {
			t.Error("the key is in the logs")
		}
	})
	return h
}

func (h *harness) body(in, out guardcheck.Pubkey, extra map[string]any) map[string]any {
	b := map[string]any{"policy": h.f.Policy.String(), "inMint": in.String(), "outMint": out.String(), "inAmount": "1000000000", "minOut": "150000000"}
	for k, v := range extra {
		b[k] = v
	}
	return b
}

func (h *harness) post(t *testing.T, path string, body map[string]any, header map[string]string) (*http.Response, map[string]any, []byte) {
	t.Helper()
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, h.srv.URL+path, bytes.NewReader(raw))
	for k, v := range header {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	if bytes.Contains(out, []byte(testKey)) {
		t.Fatalf("the key is in the answer: %s", out)
	}
	var m map[string]any
	_ = json.Unmarshal(out, &m)
	return resp, m, out
}

func errCode(m map[string]any) string {
	e, _ := m["error"].(map[string]any)
	c, _ := e["code"].(string)
	return c
}

// open decrypts a bundle as the node's codec.DecryptSource does.
func open(t *testing.T, bundle map[string]any, index uint32, key *secp256k1.PrivateKey) []byte {
	t.Helper()
	dec := func(s any) []byte {
		b, err := hex.DecodeString(strings.TrimPrefix(s.(string), "0x"))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	env := dec(bundle["envelopes"].(map[string]any)[strconv.Itoa(int(index))])
	eph, err := secp256k1.ParsePubKey(dec(bundle["ephemeralPub"]))
	if err != nil {
		t.Fatal(err)
	}
	var e, shared secp256k1.JacobianPoint
	eph.AsJacobian(&e)
	secp256k1.ScalarMultNonConst(&key.Key, &e, &shared)
	shared.ToAffine()
	h := sha3.NewLegacyKeccak256()
	h.Write(secp256k1.NewPublicKey(&shared.X, &shared.Y).SerializeCompressed())
	gcmOpen := func(k, nonce, ct []byte) []byte {
		b, _ := aes.NewCipher(k)
		g, _ := cipher.NewGCM(b)
		pt, err := g.Open(nil, nonce, ct, nil)
		if err != nil {
			t.Fatalf("decrypt: %v", err)
		}
		return pt
	}
	sym := gcmOpen(h.Sum(nil), env[:12], env[12:])
	return gcmOpen(sym, dec(bundle["nonceSym"]), dec(bundle["ciphertext"]))
}

// checkSealed: the posted source is the public rendering (placeholder in place, the sourceId the
// program renders), and every live node, and only those, can open the filled source.
func (h *harness) checkSealed(t *testing.T, raw []byte, body map[string]any) {
	t.Helper()
	if bytes.Contains(raw, []byte(testKey)) {
		t.Fatal("the key is in the posted request")
	}
	src := rawSource(t, raw)
	if guardcheck.SourceID(src) != mustHex32(t, body["sourceId"].(string)) || !bytes.Contains(src, []byte(KeyPlaceholder)) {
		t.Fatal("the posted source is not the public rendering")
	}
	bundle := body["encKeyBundle"].(map[string]any)
	if n := len(bundle["envelopes"].(map[string]any)); n != 4 {
		t.Fatalf("%d envelopes, want the 4 live nodes", n)
	}
	if _, ok := bundle["envelopes"].(map[string]any)["3"]; ok {
		t.Fatal("an envelope for the hole")
	}
	for i, k := range h.gw.nodes {
		if k == nil {
			continue
		}
		pt := open(t, bundle, uint32(i), k)
		if !bytes.Equal(pt, bytes.ReplaceAll(src, []byte(KeyPlaceholder), []byte(testKey))) {
			t.Fatalf("node %d opened something else than the filled source", i)
		}
	}
}

// rawSource is the "source" of a request or answer body as sent, at the top level or under "data".
func rawSource(t *testing.T, raw []byte) []byte {
	t.Helper()
	var b struct {
		Source json.RawMessage `json:"source"`
		Data   struct {
			Source json.RawMessage `json:"source"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &b); err != nil {
		t.Fatal(err)
	}
	if b.Source != nil {
		return b.Source
	}
	return b.Data.Source
}

func mustHex32(t *testing.T, s string) [32]byte {
	v, err := hex32(s)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestSponsoredCheck(t *testing.T) {
	h := newHarness(t, true)
	resp, m, out := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 200 {
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
	req, raw, body := h.gw.last()
	if req.URL.Path != "/v1/round/execute" || req.Header.Get("Authorization") != "" || req.Header.Get("PAYMENT-SIGNATURE") != "" {
		t.Fatalf("path %s", req.URL.Path)
	}
	h.checkSealed(t, raw, body)
	if body["registryVersion"].(float64) != 7 || body["signaturesRequired"].(float64) != 3 {
		t.Fatalf("version %v quorum %v", body["registryVersion"], body["signaturesRequired"])
	}
	// RequestAuth signed by the delegate over this sourceId on this gateway.
	sig, _ := base58.Decode(body["authSig"].(string))
	ts := uint64(body["authTimestamp"].(float64))
	hash := RequestAuthHash(molphaProgram, gatewayPDA, mustHex32(t, body["sourceId"].(string)), 3, ts)
	if !ed25519.Verify(h.sponsor.Public().(ed25519.PublicKey), hash[:], sig) ||
		body["consumerAuthority"] != base58.Encode(h.sponsor.Public().(ed25519.PublicKey)) || body["subscriptionOwner"] != (guardcheck.Pubkey{9}).String() {
		t.Fatal("RequestAuth does not verify")
	}

	data := m["data"].(map[string]any)
	if v := data["verdict"].(map[string]any); v["name"] != "PASS" || data["paidBy"] != "sponsored" || data["roundId"] != strings.Repeat("ab", 32) {
		t.Fatalf("data %v", data)
	}
	if data["sourceId"] != body["sourceId"] || data["check"].(map[string]any)["template"] == "" {
		t.Fatalf("sourceId %v", data["sourceId"])
	}
	// The coalition key is (k0 + k1 + k2)·G, computed apart from SumKeys.
	var sum secp256k1.ModNScalar
	for _, k := range h.gw.nodes[:3] {
		sum.Add(&k.Key)
	}
	want := secp256k1.NewPrivateKey(&sum).PubKey().SerializeUncompressed()
	ck := data["coalitionKey"].(map[string]any)
	if ck["x"] != "0x"+hex.EncodeToString(want[1:33]) || ck["y"] != "0x"+hex.EncodeToString(want[33:]) {
		t.Fatalf("coalition key %v", ck)
	}
	r := data["request"].(map[string]any)
	if r["inDecimals"].(float64) != 9 || r["outDecimals"].(float64) != 6 || r["policy"] != h.f.Policy.String() || r["guardProgram"] != h.f.Program.String() {
		t.Fatalf("request %v", r)
	}
	acc := data["accounts"].(map[string]any)
	if acc["template"] != h.f.AggTpl.String() || acc["registry"] != RegistryPDA(molphaProgram, 7).String() ||
		acc["inTokenProgram"] != TokenProgram.String() || acc["outTokenProgram"] != TokenProgram.String() {
		t.Fatalf("accounts %v", acc)
	}
	for _, k := range []string{"hint", "inAlias", "outAlias"} {
		if _, ok := acc[k]; ok {
			t.Fatalf("accounts name a %s the check does not use: %v", k, acc)
		}
	}
	if got := h.sponsorLeft(); got != 1 {
		t.Fatalf("sponsor left %d, want 1", got)
	}
}

func (h *harness) sponsorLeft() int { return h.svc.Sponsor.Remaining(h.f.Policy) }

func TestRenderMatchesCheck(t *testing.T) {
	h := newHarness(t, true)
	resp, m, out := h.post(t, "/v1/render", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 200 {
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
	if h.gw.executes() != 0 {
		t.Fatal("render ran a round")
	}
	rendered := m["data"].(map[string]any)
	if acc := rendered["accounts"].(map[string]any); acc["template"] != h.f.AggTpl.String() || acc["registry"] != nil {
		t.Fatalf("render accounts %v", acc)
	}
	src := rawSource(t, out)
	_, cm, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if rendered["sourceId"] != cm["data"].(map[string]any)["sourceId"] || resp.Header.Get("Molpha-Source-Id") != rendered["sourceId"] {
		t.Fatal("render and check name different sources")
	}
	if guardcheck.SourceID(src) != mustHex32(t, rendered["sourceId"].(string)) || !bytes.Contains(src, []byte(KeyPlaceholder)) {
		t.Fatal("render filled the key")
	}
}

func TestX402IsForwarded(t *testing.T) {
	h := newHarness(t, true) // sponsored, but a payment the caller brings wins
	h.gw.answer = func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		w.Header().Set("PAYMENT-RESPONSE", "receipt")
		h.gw.pass(w, body, 2, 0b10011)
	}
	resp, m, out := h.post(t, "/v1/check", h.body(SOL, USDC, nil), map[string]string{"PAYMENT-SIGNATURE": "payload=="})
	if resp.StatusCode != 200 {
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
	req, raw, body := h.gw.last()
	if req.URL.Path != "/v1/x402/execute" || req.Header.Get("PAYMENT-SIGNATURE") != "payload==" {
		t.Fatalf("path %s", req.URL.Path)
	}
	if body["registry_version"].(float64) != 7 || body["signatures_required"].(float64) != 3 || body["authSig"] != nil {
		t.Fatalf("body %v", body)
	}
	h.checkSealed(t, raw, body)
	data := m["data"].(map[string]any)
	if data["paidBy"] != "x402" || data["verdict"].(map[string]any)["name"] != "BLOCK_PRICE" || resp.Header.Get("PAYMENT-RESPONSE") != "receipt" {
		t.Fatalf("data %v", data)
	}
	if h.sponsorLeft() != 2 {
		t.Fatal("a paid check took a sponsored round")
	}
}

func TestQuoteIsPassedOn(t *testing.T) {
	h := newHarness(t, false)
	h.gw.answer = func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		w.Header().Set("PAYMENT-REQUIRED", "quote==")
		writeJSON(w, http.StatusPaymentRequired, map[string]any{"x402Version": 2})
	}
	resp, m, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != http.StatusPaymentRequired || resp.Header.Get("PAYMENT-REQUIRED") != "quote==" ||
		resp.Header.Get(UpstreamHeader) != "gateway" || m["x402Version"].(float64) != 2 {
		t.Fatalf("%d %v", resp.StatusCode, m)
	}
	if req, _, _ := h.gw.last(); req.URL.Path != "/v1/x402/execute" {
		t.Fatalf("path %s", req.URL.Path)
	}
	// A quote reached no node: the provider budget is whole again.
	if _, _, ok := h.svc.Budget.Take(1000); !ok {
		t.Fatal("the quote kept provider calls")
	}
}

func TestRequestAuthAndSessionAreForwarded(t *testing.T) {
	h := newHarness(t, true)
	auth := map[string]any{"authSig": "sig", "authTimestamp": 1750000000, "consumerAuthority": "ca", "subscriptionOwner": "so"}
	resp, m, out := h.post(t, "/v1/check", h.body(SOL, USDC, auth), nil)
	if resp.StatusCode != 200 {
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
	req, _, body := h.gw.last()
	if req.URL.Path != "/v1/round/execute" || body["authSig"] != "sig" || body["authTimestamp"].(float64) != 1750000000 ||
		body["consumerAuthority"] != "ca" || body["subscriptionOwner"] != "so" || m["data"].(map[string]any)["paidBy"] != "requestAuth" {
		t.Fatalf("body %v", body)
	}

	resp, m, out = h.post(t, "/v1/check", h.body(SOL, USDC, nil), map[string]string{"Authorization": "Bearer tok"})
	if resp.StatusCode != 200 {
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
	req, _, body = h.gw.last()
	if req.URL.Path != "/v1/round/execute" || req.Header.Get("Authorization") != "Bearer tok" || body["authSig"] != nil ||
		m["data"].(map[string]any)["paidBy"] != "session" {
		t.Fatalf("body %v", body)
	}
	if h.sponsorLeft() != 2 {
		t.Fatal("a paid check took a sponsored round")
	}
	if strings.Contains(h.logs.String(), "Bearer tok") || strings.Contains(h.logs.String(), `"sig"`) {
		t.Fatal("a token or signature is in the logs")
	}
}

func TestRefusalsSpendNothing(t *testing.T) {
	for _, c := range []struct {
		name   string
		body   map[string]any
		header map[string]string
		path   string
		status int
		code   string
	}{
		{"two ways to pay", nil, map[string]string{"PAYMENT-SIGNATURE": "p", "Authorization": "Bearer t"}, "/v1/check", 400, "payment_ambiguous"},
		{"payment and RequestAuth", map[string]any{"authSig": "s", "authTimestamp": 1, "consumerAuthority": "c", "subscriptionOwner": "o"}, map[string]string{"PAYMENT-SIGNATURE": "p"}, "/v1/check", 400, "payment_ambiguous"},
		{"partial RequestAuth", map[string]any{"authSig": "s"}, nil, "/v1/check", 400, "bad_request"},
		{"RequestAuth on render", map[string]any{"authSig": "s", "authTimestamp": 1, "consumerAuthority": "c", "subscriptionOwner": "o"}, nil, "/v1/render", 400, "bad_request"},
		{"unknown field", map[string]any{"slippage": 1}, nil, "/v1/check", 400, "bad_request"},
		{"zero amount", map[string]any{"minOut": "0"}, nil, "/v1/check", 400, "zero_amount"},
		{"amount not canonical", map[string]any{"inAmount": "01"}, nil, "/v1/check", 400, "bad_request"},
		{"quorum below policy", map[string]any{"signaturesRequired": 2}, nil, "/v1/check", 400, "quorum_below_policy"},
		{"advisory params on a policy", map[string]any{"version": 1}, nil, "/v1/check", 400, "bad_request"},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, true)
			resp, m, out := h.post(t, c.path, h.body(SOL, USDC, c.body), c.header)
			if resp.StatusCode != c.status || errCode(m) != c.code || m["status"] != "error" {
				t.Fatalf("%d %s", resp.StatusCode, out)
			}
			if h.gw.executes() != 0 || h.sponsorLeft() != 2 {
				t.Fatal("a refusal ran a round or took a sponsored round")
			}
		})
	}
}

func TestSponsorCap(t *testing.T) {
	h := newHarness(t, true)
	for range 2 {
		if resp, _, out := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil); resp.StatusCode != 200 {
			t.Fatalf("%d %s", resp.StatusCode, out)
		}
	}
	resp, m, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 429 || errCode(m) != "sponsor_cap_reached" || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("%d %v", resp.StatusCode, m)
	}
	if h.gw.executes() != 2 {
		t.Fatal("a round ran over the cap")
	}
	// A paid check still runs.
	if resp, _, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), map[string]string{"PAYMENT-SIGNATURE": "p"}); resp.StatusCode != 200 {
		t.Fatalf("paid check over the cap: %d", resp.StatusCode)
	}
}

func TestGatewayRefusalReleasesTheSponsoredRound(t *testing.T) {
	h := newHarness(t, true)
	h.gw.answer = func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		w.Header().Set("Retry-After", "1")
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "nodes busy"})
	}
	resp, _, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 503 || resp.Header.Get("Retry-After") != "1" || resp.Header.Get(UpstreamHeader) != "gateway" {
		t.Fatalf("%d", resp.StatusCode)
	}
	if h.sponsorLeft() != 2 {
		t.Fatal("a failed round kept the sponsored round")
	}
}

func TestKeyIsScrubbedFromGatewayAnswers(t *testing.T) {
	h := newHarness(t, true)
	h.gw.answer = func(w http.ResponseWriter, _ *http.Request, _ map[string]any) {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": "node 1: GET failed with header x-cg-pro-api-key: " + testKey})
	}
	resp, _, out := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil) // post fails the test on a leak
	if resp.StatusCode != 502 || !bytes.Contains(out, []byte("[redacted]")) {
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
}

func TestProviderBudget(t *testing.T) {
	h := newHarness(t, true)
	// Quorum 3 + buffer 2 = 5 selected, capped at the 4 live nodes, times one keyed input.
	h.svc.Budget = NewBudget(4, 0, 0)
	h.svc.Budget.now = func() time.Time { return time.Unix(1000, 0) }
	if resp, _, out := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil); resp.StatusCode != 200 {
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
	if _, _, ok := h.svc.Budget.Take(1); ok {
		t.Fatal("the check charged fewer than 4 calls")
	}
	resp, m, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 503 || errCode(m) != "provider_budget" || resp.Header.Get("Retry-After") == "" {
		t.Fatalf("%d %v", resp.StatusCode, m)
	}
	if h.gw.executes() != 1 || h.sponsorLeft() != 1 {
		t.Fatal("a check over the budget ran or kept its sponsored round")
	}
}

func TestNodeKeysMustMatchTheRegistry(t *testing.T) {
	other, _ := secp256k1.GeneratePrivateKey()
	for name, change := range map[string]func(*gatewayMock){
		"other key": func(g *gatewayMock) {
			g.listKey = map[uint32]string{1: hex.EncodeToString(other.PubKey().SerializeCompressed())}
		},
		"missing node": func(g *gatewayMock) {
			g.listKey = map[uint32]string{}
			g.nodes = append([]*secp256k1.PrivateKey(nil), g.nodes...)
			g.nodes[4] = nil
		},
		"bad hex": func(g *gatewayMock) { g.listKey = map[uint32]string{0: "zz"} },
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, true)
			change(h.gw)
			resp, m, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
			if resp.StatusCode != 503 || errCode(m) != "gateway_unavailable" {
				t.Fatalf("%d %v", resp.StatusCode, m)
			}
			if h.gw.executes() != 0 || h.sponsorLeft() != 2 {
				t.Fatal("a round ran on unverified keys")
			}
		})
	}
}

func TestGatewayOfAnotherProgram(t *testing.T) {
	h := newHarness(t, true)
	h.gw.program = guardcheck.Pubkey{7}
	resp, m, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 503 || errCode(m) != "gateway_unavailable" || h.gw.executes() != 0 {
		t.Fatalf("%d %v", resp.StatusCode, m)
	}
}

func TestAttestationSignersMustResolve(t *testing.T) {
	h := newHarness(t, true)
	h.gw.answer = func(w http.ResponseWriter, _ *http.Request, body map[string]any) { h.gw.pass(w, body, 1, 0b1001) } // bit 3 is the hole
	resp, m, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != http.StatusBadGateway || errCode(m) != "bad_attestation" {
		t.Fatalf("%d %v", resp.StatusCode, m)
	}
}

func TestTemplateNotEnabled(t *testing.T) {
	h := newHarness(t, true)
	set := curatedSet(t)
	var pools [][32]byte
	for _, c := range set {
		if c.Family == 2 {
			pools = append(pools, c.Keccak)
		}
	}
	only, err := set.Only(pools)
	if err != nil {
		t.Fatal(err)
	}
	h.svc.Preparer.enabled = only
	resp, m, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 422 || errCode(m) != "template_not_enabled" || h.gw.executes() != 0 {
		t.Fatalf("%d %v", resp.StatusCode, m)
	}
}

func TestInfo(t *testing.T) {
	h := newHarness(t, true)
	resp, err := http.Get(h.srv.URL + "/v1/info")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var m struct {
		Data struct {
			Network, GatewayPDA, GuardProgram, MolphaProgram string
			Templates                                        []struct{ Name, Keccak string }
			Sponsored                                        []struct {
				Policy            string
				PerDay, Remaining int
			}
		}
	}
	if err := json.NewDecoder(resp.Body).Decode(&m); err != nil {
		t.Fatal(err)
	}
	d := m.Data
	if d.Network != "solana:test" || d.GatewayPDA != gatewayPDA.String() || d.GuardProgram != h.f.Program.String() || d.MolphaProgram != molphaProgram.String() ||
		len(d.Templates) != len(curatedSet(t)) || len(d.Sponsored) != 1 || d.Sponsored[0].Policy != h.f.Policy.String() || d.Sponsored[0].Remaining != 2 {
		t.Fatalf("%+v", d)
	}
}

func TestPerAddressLimit(t *testing.T) {
	h := newHarness(t, true)
	srv := httptest.NewServer((&Server{Service: h.svc, PerAddress: NewLimiter(0.5)}).Handler())
	defer srv.Close()
	h.srv = srv
	codes := ""
	for range 3 {
		resp, _, _ := h.post(t, "/v1/render", h.body(SOL, USDC, nil), nil)
		codes += fmt.Sprint(resp.StatusCode, " ")
	}
	if codes != "200 429 429 " {
		t.Fatalf("codes %s", codes)
	}
}

func TestBudgetRefundStaysInItsWindow(t *testing.T) {
	b := NewBudget(4, 0, 0)
	now := time.Unix(1000, 0)
	b.now = func() time.Time { return now }
	refundA, _, ok := b.Take(4)
	if !ok {
		t.Fatal("first take refused")
	}
	now = now.Add(time.Second)
	if _, _, ok := b.Take(4); !ok {
		t.Fatal("take in the next second refused")
	}
	refundA() // late: second A is over, and B's calls must stay counted
	if _, _, ok := b.Take(1); ok {
		t.Fatal("a refund from an older window freed calls in the current one")
	}
	refundB, _, _ := b.Take(0)
	refundB()
	refundC, _, ok := NewBudget(4, 0, 0).Take(4)
	if !ok {
		t.Fatal("take refused")
	}
	refundC()
	refundC() // once only
}

func TestRefundInTheSameWindow(t *testing.T) {
	b := fixedBudget(4)
	r1, _, _ := b.Take(4)
	r1()
	if _, _, ok := b.Take(4); !ok {
		t.Fatal("refund did not free the calls")
	}
	r1() // a second refund of the same calls must not free the ones just taken
	if _, _, ok := b.Take(1); ok {
		t.Fatal("a refund freed calls twice")
	}
}

func TestCancelAfterDispatchKeepsTheSponsoredRound(t *testing.T) {
	h := newHarness(t, true)
	arrived := make(chan struct{})
	h.gw.answer = func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		close(arrived)
		<-r.Context().Done() // the API gave up: the round may still run and be charged
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() { <-arrived; cancel() }()
	p := h.f.Policy
	_, fe := h.svc.Check(ctx, Request{Policy: &p, InMint: SOL, OutMint: USDC, InAmount: 1_000_000_000, MinOut: 150_000_000}, nil, http.Header{})
	if fe == nil || fe.Code != "canceled" {
		t.Fatalf("%v", fe)
	}
	if h.sponsorLeft() != 1 {
		t.Fatal("a cancel after dispatch gave the sponsored round back")
	}
	if _, _, ok := h.svc.Budget.Take(1000 - 4 + 1); ok {
		t.Fatal("a cancel after dispatch gave the provider calls back")
	}
}

func TestUnreachableGatewayReturnsTheSponsoredRound(t *testing.T) {
	h := newHarness(t, true)
	if resp, _, out := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil); resp.StatusCode != 200 { // caches info and nodes
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
	h.svc.Gateway.base = "http://127.0.0.1:1" // nothing listens: the round is never sent
	resp, m, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 503 || errCode(m) != "gateway_unavailable" {
		t.Fatalf("%d %v", resp.StatusCode, m)
	}
	if h.sponsorLeft() != 1 {
		t.Fatal("a round that was never sent kept its sponsored round")
	}
	if _, _, ok := h.svc.Budget.Take(1000 - 4); !ok {
		t.Fatal("a round that was never sent kept its provider calls")
	}
}

// TestClientFixture writes a real /v1/check answer (sponsored PASS, SOL to USDC on the program-written
// accounts) for the TS client's contract test: GUARD_WRITE_CLIENT_FIXTURE=1 go test ./guardapi -run TestClientFixture.
// Without the variable it checks that the answer still has the fields the client reads.
func TestClientFixture(t *testing.T) {
	h := newHarness(t, true)
	resp, m, out := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 200 {
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
	data := m["data"].(map[string]any)
	for _, k := range []string{"verdict", "check", "sourceId", "roundId", "attestation", "coalitionKey", "request", "accounts", "paidBy"} {
		if _, ok := data[k]; !ok {
			t.Fatalf("the answer lacks %s", k)
		}
	}
	if os.Getenv("GUARD_WRITE_CLIENT_FIXTURE") == "" {
		return
	}
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, out, "", "  "); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile("../../packages/client/test/api-check.json", append(pretty.Bytes(), '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}

// A policy nobody listed is sponsored from the shared cap, and /v1/info reports both caps.
func TestUnlistedPolicySponsoredFromTheSharedCap(t *testing.T) {
	h := newHarness(t, false)
	_, key, _ := ed25519.GenerateKey(nil)
	sp, err := NewSponsor(SponsorOptions{SubscriptionOwner: guardcheck.Pubkey{9}, DelegateKey: key, AnyPerDay: 1, AnyTotal: 10})
	if err != nil {
		t.Fatal(err)
	}
	h.svc.Sponsor, h.sponsor = sp, key
	resp, m, out := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil)
	if resp.StatusCode != 200 || m["data"].(map[string]any)["paidBy"] != "sponsored" {
		t.Fatalf("%d %s", resp.StatusCode, out)
	}
	if resp, m, _ := h.post(t, "/v1/check", h.body(SOL, USDC, nil), nil); resp.StatusCode != 429 || errCode(m) != "sponsor_cap_reached" {
		t.Fatalf("over the policy's cap: %d %v", resp.StatusCode, m)
	}
	r, err := http.Get(h.srv.URL + "/v1/info?policy=" + h.f.Policy.String())
	if err != nil {
		t.Fatal(err)
	}
	defer r.Body.Close()
	var info struct {
		Data struct {
			SponsoredAny struct{ PerPolicy, Total, TotalRemaining int }
			Policy       struct {
				Policy            string
				PerDay, Remaining int
			}
		}
	}
	if err := json.NewDecoder(r.Body).Decode(&info); err != nil {
		t.Fatal(err)
	}
	if a, p := info.Data.SponsoredAny, info.Data.Policy; a.PerPolicy != 1 || a.Total != 10 || a.TotalRemaining != 9 ||
		p.Policy != h.f.Policy.String() || p.PerDay != 1 || p.Remaining != 0 {
		t.Fatalf("%+v", info.Data)
	}
}
