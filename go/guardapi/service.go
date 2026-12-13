package guardapi

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

// Pay is how a check's round is paid.
type Pay string

const (
	PayX402        Pay = "x402"        // the caller's x402 payment header, forwarded
	PayRequestAuth Pay = "requestAuth" // the caller's RequestAuth fields, forwarded
	PaySession     Pay = "session"     // the caller's session bearer token, forwarded
	PaySponsored   Pay = "sponsored"   // Molpha's demo subscription
	PayQuote       Pay = "quote"       // nothing: the gateway's 402 quote is the answer
)

// CallerAuth is RequestAuth the caller signed over the sourceId /v1/render returned.
type CallerAuth struct {
	AuthSig           string
	AuthTimestamp     uint64
	ConsumerAuthority string
	SubscriptionOwner string
}

func (a *CallerAuth) given() bool {
	return a != nil && (a.AuthSig != "" || a.AuthTimestamp != 0 || a.ConsumerAuthority != "" || a.SubscriptionOwner != "")
}

// Service runs Guard checks.
type Service struct {
	Preparer      *Preparer
	Reader        *Reader // the Molpha Registry reads
	Gateway       *Gateway
	MolphaProgram guardcheck.Pubkey
	Key           string // Molpha's CoinGecko key; never logged
	Budget        *Budget
	Sponsor       *Sponsor // nil: nothing sponsored
	Metrics       *Metrics
	Log           *slog.Logger
}

// Result is a completed check.
type Result struct {
	Prepared     *Prepared
	RoundID      string
	Registry     guardcheck.Pubkey // the Molpha registry of the attestation's version (guarded_open's registry)
	Attestation  json.RawMessage
	Value        [32]byte
	CoalitionKey CoalitionKey
	Paid         Pay
	Header       http.Header // the gateway's success headers worth passing on (PAYMENT-RESPONSE)
}

// Outcome is what Check returns: a result, the gateway's own answer to pass on, or a refusal.
type Outcome struct {
	Result   *Result
	Upstream *Answer
	Paid     Pay
}

// choosePay decides how the round is paid before anything is read or spent.
func (s *Service) choosePay(req Request, auth *CallerAuth, h http.Header) (Pay, *Error) {
	var ways []Pay
	if h.Get("PAYMENT-SIGNATURE") != "" {
		ways = append(ways, PayX402)
	}
	if auth.given() {
		ways = append(ways, PayRequestAuth)
	}
	if h.Get("Authorization") != "" {
		ways = append(ways, PaySession)
	}
	switch {
	case len(ways) > 1:
		return "", fail(http.StatusBadRequest, "payment_ambiguous", "give one way to pay: an x402 payment, RequestAuth or a session, not %d", len(ways))
	case len(ways) == 1:
		return ways[0], nil
	case req.Policy != nil && s.Sponsor.Covers(*req.Policy):
		return PaySponsored, nil
	}
	return PayQuote, nil
}

// Render prepares the check without running it.
func (s *Service) Render(ctx context.Context, req Request) (*Prepared, *Error) {
	return s.Preparer.Prepare(ctx, req)
}

// sealFor reads the gateway's node list for its current registry version and checks every key
// against the Registry account.
func (s *Service) sealFor(ctx context.Context) (GatewayNodes, Registry, []SealKey, *Error) {
	nodes, err := s.Gateway.Nodes(ctx)
	if err != nil {
		s.Log.Warn("guard-api: gateway node list unavailable", "error", err)
		return nodes, Registry{}, nil, unavailable("gateway_unavailable", "2", "the gateway is not reachable now, retry shortly")
	}
	reg, fe := s.registry(ctx, nodes.Version)
	if fe != nil {
		return nodes, reg, nil, fe
	}
	keys, err := reg.CheckNodeKeys(nodes.Nodes)
	if err != nil {
		s.Log.Error("guard-api: the gateway's node keys disagree with the registry", "error", err, "version", nodes.Version)
		return nodes, reg, nil, unavailable("gateway_unavailable", "5", "the gateway's node list does not match the registry; retry shortly")
	}
	return nodes, reg, keys, nil
}

func (s *Service) registry(ctx context.Context, version uint32) (Registry, *Error) {
	addr := RegistryPDA(s.MolphaProgram, version)
	accs, err := s.Reader.Get(ctx, []guardcheck.Pubkey{addr})
	if err != nil {
		return Registry{}, unavailable("chain_unavailable", "1", "the chain is not readable now, retry shortly")
	}
	a := accs[addr]
	if a == nil || a.Owner != s.MolphaProgram {
		return Registry{}, unavailable("chain_unavailable", "2", "registry version %d is not readable", version)
	}
	reg, err := ParseRegistry(a.Data)
	if err != nil || reg.Version != version {
		return Registry{}, unavailable("chain_unavailable", "2", "registry version %d does not decode", version)
	}
	return reg, nil
}

// Check prepares the check, pays for it by the way the caller chose, seals it and runs it.
func (s *Service) Check(ctx context.Context, req Request, auth *CallerAuth, h http.Header) (*Outcome, *Error) {
	pay, fe := s.choosePay(req, auth, h)
	if fe != nil {
		return nil, fe
	}
	p, fe := s.Preparer.Prepare(ctx, req)
	if fe != nil {
		return nil, fe
	}
	info, err := s.Gateway.Info(ctx)
	if err != nil {
		s.Log.Warn("guard-api: gateway info unavailable", "error", err)
		return nil, unavailable("gateway_unavailable", "2", "the gateway is not reachable now, retry shortly")
	}
	if info.ProgramID != s.MolphaProgram {
		s.Log.Error("guard-api: the gateway serves another Molpha program", "gateway", info.ProgramID.String(), "want", s.MolphaProgram.String())
		return nil, unavailable("gateway_unavailable", "60", "the gateway serves another Molpha program")
	}
	nodes, _, keys, fe := s.sealFor(ctx)
	if fe != nil {
		return nil, fe
	}

	var sponsored *Auth
	release := func() {}
	if pay == PaySponsored {
		rel, retry, ok := s.Sponsor.Reserve(*req.Policy)
		if !ok {
			e := fail(http.StatusTooManyRequests, "sponsor_cap_reached", "the policy's sponsored rounds for today are spent; pay with x402 or a subscription")
			e.RetryAfter = itoa(retry)
			return nil, e
		}
		a := s.Sponsor.Sign(s.MolphaProgram, info.GatewayPDA, p.Rendered.SourceID, p.Quorum)
		sponsored, release = &a, rel
	}

	// Molpha's key pays the provider in every path: each selected node fetches each keyed input once.
	inputs, err := keyedInputs(p.Rendered.Canonical)
	if err != nil {
		release()
		return nil, fail(http.StatusInternalServerError, "render_mismatch", "the rendered check carries no key: %v", err)
	}
	selected := min(int(p.Quorum)+int(nodes.Buffer), len(keys))
	calls := uint64(selected * inputs)
	give, retry, ok := s.Budget.Take(calls)
	if !ok {
		release()
		return nil, unavailable("provider_budget", itoa(retry), "the data provider budget is spent for now, retry later")
	}
	refund := func() { give(); release() }

	filled, err := Fill(p.Rendered.Canonical, s.Key)
	if err != nil {
		refund()
		return nil, fail(http.StatusInternalServerError, "render_mismatch", "the rendered check cannot be filled: %v", err)
	}
	bundle, err := Seal(filled, keys)
	clear(filled)
	if err != nil {
		refund()
		return nil, fail(http.StatusInternalServerError, "seal_failed", "sealing the check failed")
	}

	sourceID := "0x" + hex.EncodeToString(p.Rendered.SourceID[:])
	src := json.RawMessage(p.Rendered.Canonical)
	path, body := "/v1/x402/execute", map[string]any{
		"registry_version": nodes.Version, "signatures_required": p.Quorum, "source": src, "sourceId": sourceID, "encKeyBundle": bundle,
	}
	if pay != PayX402 && pay != PayQuote {
		path, body = "/v1/round/execute", map[string]any{
			"registryVersion": nodes.Version, "signaturesRequired": p.Quorum, "source": src, "sourceId": sourceID, "encKeyBundle": bundle,
		}
		a := sponsored
		if pay == PayRequestAuth {
			a = &Auth{ConsumerAuthority: auth.ConsumerAuthority, SubscriptionOwner: auth.SubscriptionOwner, AuthSig: auth.AuthSig, AuthTimestamp: auth.AuthTimestamp}
		}
		if a != nil {
			body["consumerAuthority"], body["subscriptionOwner"], body["authSig"], body["authTimestamp"] = a.ConsumerAuthority, a.SubscriptionOwner, a.AuthSig, a.AuthTimestamp
		}
	}
	fwd := http.Header{}
	switch pay {
	case PayX402:
		fwd.Set("PAYMENT-SIGNATURE", h.Get("PAYMENT-SIGNATURE"))
	case PaySession:
		fwd.Set("Authorization", h.Get("Authorization"))
	}

	start := time.Now()
	ans, err := s.Gateway.Execute(ctx, path, marshal(body), fwd)
	s.Metrics.Upstream(time.Since(start))
	if err != nil {
		// A request that never left (no connection) cost nothing. Any other failure may come after the
		// gateway dispatched the round and charged the subscription: the provider budget and the
		// sponsored round both stay spent.
		if neverSent(err) {
			refund()
		} else {
			s.Metrics.CGCalls(calls)
		}
		if ctx.Err() != nil {
			return nil, fail(statusCanceled, "canceled", "request canceled")
		}
		s.Log.Warn("guard-api: gateway round failed", "error", err, "sourceId", sourceID, "pay", string(pay))
		return nil, unavailable("gateway_unavailable", "2", "the gateway did not answer, retry shortly")
	}
	ans.Body = s.scrub(ans.Body)
	if ans.Status != http.StatusOK {
		// A refusal before dispatch reached no node and cost no provider call.
		switch ans.Status {
		case http.StatusBadRequest, http.StatusUnauthorized, http.StatusPaymentRequired, http.StatusForbidden,
			http.StatusConflict, http.StatusTooManyRequests:
			refund()
		default:
			release()
			s.Metrics.CGCalls(calls)
		}
		if pay == PaySponsored && (ans.Status == http.StatusUnauthorized || ans.Status == http.StatusForbidden) {
			s.Log.Error("guard-api: the sponsor's subscription refused the round", "status", ans.Status, "delegate", s.Sponsor.Delegate().String())
		}
		s.Log.Info("guard-api: gateway answered", "status", ans.Status, "sourceId", sourceID, "pay", string(pay))
		return &Outcome{Upstream: ans, Paid: pay}, nil
	}

	s.Metrics.CGCalls(calls)
	var inner struct {
		Data struct {
			RoundID     string          `json:"roundId"`
			Attestation json.RawMessage `json:"attestation"`
		} `json:"data"`
	}
	var att struct {
		Payload struct {
			Value           string `json:"value"`
			RegistryVersion uint32 `json:"registryVersion"`
		} `json:"payload"`
		Signature struct {
			SignersBitmap string `json:"signersBitmap"`
		} `json:"signature"`
	}
	if json.Unmarshal(ans.Body, &inner) != nil || json.Unmarshal(inner.Data.Attestation, &att) != nil {
		s.Log.Error("guard-api: gateway success does not decode", "sourceId", sourceID)
		return &Outcome{Upstream: ans, Paid: pay}, nil
	}
	value, err1 := hex32(att.Payload.Value)
	bitmap, err2 := hex32(att.Signature.SignersBitmap)
	if err1 != nil || err2 != nil {
		s.Log.Error("guard-api: attestation value or bitmap is not 32 bytes", "roundId", inner.Data.RoundID)
		return &Outcome{Upstream: ans, Paid: pay}, nil
	}
	reg, fe := s.registry(ctx, att.Payload.RegistryVersion)
	if fe != nil {
		return nil, fe
	}
	signers, err := reg.SignerKeys(bitmap)
	if err != nil {
		s.Log.Error("guard-api: signers bitmap does not resolve", "error", err, "roundId", inner.Data.RoundID)
		return nil, fail(http.StatusBadGateway, "bad_attestation", "the attestation's signers are not in its registry version")
	}
	ck, err := SumKeys(signers)
	if err != nil {
		return nil, fail(http.StatusBadGateway, "bad_attestation", "the attestation's coalition key does not sum: %v", err)
	}
	pass := http.Header{}
	if v := ans.Header.Get("PAYMENT-RESPONSE"); v != "" {
		pass.Set("PAYMENT-RESPONSE", v)
	}
	s.Log.Info("guard-api: check done", "template", p.Curated.Name, "sourceId", sourceID, "roundId", inner.Data.RoundID,
		"verdict", Verdict(value).Name, "pay", string(pay))
	return &Outcome{Paid: pay, Result: &Result{Prepared: p, RoundID: inner.Data.RoundID, Attestation: inner.Data.Attestation,
		Registry: RegistryPDA(s.MolphaProgram, att.Payload.RegistryVersion),
		Value:    value, CoalitionKey: ck, Paid: pay, Header: pass}}, nil
}

// neverSent reports whether a request failed before it reached the gateway: the connection was never
// made, so nothing was dispatched or charged.
func neverSent(err error) bool {
	var op *net.OpError
	return errors.As(err, &op) && op.Op == "dial"
}

// scrub removes Molpha's key from text a node or the gateway returned.
func (s *Service) scrub(b []byte) []byte {
	if s.Key == "" || !bytes.Contains(b, []byte(s.Key)) {
		return b
	}
	return bytes.ReplaceAll(b, []byte(s.Key), []byte("[redacted]"))
}

// VerdictJSON names a verdict code.
type VerdictJSON struct {
	Code int    `json:"code"`
	Name string `json:"name"`
}

var verdictNames = map[int]string{1: "PASS", 2: "BLOCK_PRICE", 3: "BLOCK_LIQUIDITY", 4: "BLOCK_SIZE", 5: "BLOCK_STALE", 6: "BLOCK_DIVERGENCE"}

// Verdict names a signed 32-byte value: a code from 1 to 255, or UNKNOWN for anything else.
func Verdict(value [32]byte) VerdictJSON {
	n := new(big.Int).SetBytes(value[:])
	if !n.IsInt64() || n.Int64() < 1 || n.Int64() > 255 {
		return VerdictJSON{Code: -1, Name: "UNKNOWN"}
	}
	c := int(n.Int64())
	if name, ok := verdictNames[c]; ok {
		return VerdictJSON{Code: c, Name: name}
	}
	if c >= 64 {
		return VerdictJSON{Code: c, Name: "FAMILY_" + strconv.Itoa(c)}
	}
	return VerdictJSON{Code: c, Name: "CODE_" + strconv.Itoa(c)}
}

func hex32(s string) ([32]byte, error) {
	var out [32]byte
	b, err := hex.DecodeString(strings.TrimPrefix(s, "0x"))
	if err != nil || len(b) != 32 {
		return out, errors.New("not 32 bytes of hex")
	}
	copy(out[:], b)
	return out, nil
}

// marshal is JSON without HTML escaping, so the embedded source keeps its canonical bytes.
func marshal(v any) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
}
