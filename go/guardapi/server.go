package guardapi

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strconv"
	"strings"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

const maxBody = 8 << 10

// UpstreamHeader marks an answer the gateway gave, passed on unchanged.
const UpstreamHeader = "Molpha-Guard-Upstream"

// Server serves the Guard API routes.
type Server struct {
	Service *Service
	// PerAddress limits /v1/render and /v1/check per client address (nil: no limit).
	PerAddress *Limiter
	// Trusted are the proxies whose X-Forwarded-For names the client.
	Trusted []netip.Prefix
}

// Handler is the API's mux.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /v1/info", s.serveInfo)
	mux.HandleFunc("POST /v1/render", s.serveRender)
	mux.HandleFunc("POST /v1/check", s.serveCheck)
	return mux
}

// CheckRequest is the body of both POST routes.
type CheckRequest struct {
	// Policy is a Guard policy address. Without it the check is advisory: Family, Version and Params are
	// the one check entry to use.
	Policy   string   `json:"policy,omitempty"`
	InMint   string   `json:"inMint"`
	OutMint  string   `json:"outMint"`
	InAmount string   `json:"inAmount"`
	MinOut   string   `json:"minOut"`
	Family   *uint16  `json:"family,omitempty"`
	Version  *uint32  `json:"version,omitempty"`
	Params   []uint32 `json:"params,omitempty"`
	// SignaturesRequired is the round's quorum (default: the policy's min_signatures).
	SignaturesRequired *int `json:"signaturesRequired,omitempty"`
	// RequestAuth over the sourceId /v1/render returned (/v1/check only).
	AuthSig           string `json:"authSig,omitempty"`
	AuthTimestamp     uint64 `json:"authTimestamp,omitempty"`
	ConsumerAuthority string `json:"consumerAuthority,omitempty"`
	SubscriptionOwner string `json:"subscriptionOwner,omitempty"`
}

// CheckJSON is the check that applies.
type CheckJSON struct {
	Family     uint16            `json:"family"`
	FamilyName string            `json:"familyName"`
	Version    uint32            `json:"version"`
	Variant    uint8             `json:"variant"`
	Template   string            `json:"template"`
	Entry      int               `json:"entry"`
	Params     guardcheck.Params `json:"params"`
}

// RequestJSON echoes the resolved request: what guarded_open must be called with.
type RequestJSON struct {
	InMint       string `json:"inMint"`
	OutMint      string `json:"outMint"`
	InAmount     string `json:"inAmount"`
	MinOut       string `json:"minOut"`
	NamedInMint  string `json:"namedInMint"`
	NamedOutMint string `json:"namedOutMint"`
	InDecimals   uint8  `json:"inDecimals"`
	OutDecimals  uint8  `json:"outDecimals"`
	Signatures   uint8  `json:"signaturesRequired"`
	Policy       string `json:"policy,omitempty"`
	GuardProgram string `json:"guardProgram"`
}

// RenderData is /v1/render's answer.
type RenderData struct {
	Check    CheckJSON       `json:"check"`
	SourceID string          `json:"sourceId"`
	Source   json.RawMessage `json:"source"`
	Request  RequestJSON     `json:"request"`
	Accounts AccountsJSON    `json:"accounts"`
}

// AccountsJSON are guarded_open's check-dependent accounts. Optional ones are omitted when the
// instruction takes none.
type AccountsJSON struct {
	Template        string `json:"template"`
	Hint            string `json:"hint,omitempty"`
	InAlias         string `json:"inAlias,omitempty"`
	OutAlias        string `json:"outAlias,omitempty"`
	InTokenProgram  string `json:"inTokenProgram"`
	OutTokenProgram string `json:"outTokenProgram"`
	// Registry is on /v1/check only: it depends on the attestation's registry version.
	Registry string `json:"registry,omitempty"`
}

func accountsJSON(p *Prepared, registry *guardcheck.Pubkey) AccountsJSON {
	a := p.Accounts
	out := AccountsJSON{Template: a.Template.String(), InTokenProgram: a.InTokenProgram.String(), OutTokenProgram: a.OutTokenProgram.String()}
	opt := func(k *guardcheck.Pubkey) string {
		if k == nil {
			return ""
		}
		return k.String()
	}
	out.Hint, out.InAlias, out.OutAlias = opt(a.Hint), opt(a.InAlias), opt(a.OutAlias)
	if registry != nil {
		out.Registry = registry.String()
	}
	return out
}

// CoalitionKeyJSON is the coalition key guarded_open takes.
type CoalitionKeyJSON struct {
	X string `json:"x"`
	Y string `json:"y"`
}

// CheckData is /v1/check's answer.
type CheckData struct {
	Verdict      VerdictJSON      `json:"verdict"`
	Check        CheckJSON        `json:"check"`
	SourceID     string           `json:"sourceId"`
	RoundID      string           `json:"roundId"`
	Attestation  json.RawMessage  `json:"attestation"`
	CoalitionKey CoalitionKeyJSON `json:"coalitionKey"`
	Request      RequestJSON      `json:"request"`
	Accounts     AccountsJSON     `json:"accounts"`
	PaidBy       Pay              `json:"paidBy"`
}

func (s *Server) serveInfo(w http.ResponseWriter, r *http.Request) {
	svc := s.Service
	type tpl struct {
		Name    string `json:"name"`
		Family  uint16 `json:"family"`
		Variant uint8  `json:"variant"`
		Version uint32 `json:"version"`
		Keccak  string `json:"keccak"`
	}
	type sponsored struct {
		Policy    string `json:"policy"`
		PerDay    int    `json:"perDay"`
		Remaining int    `json:"remaining"`
	}
	type anyPolicy struct {
		PerPolicy      int `json:"perPolicy"`
		Total          int `json:"total"`
		TotalRemaining int `json:"totalRemaining"`
	}
	out := struct {
		Network       string      `json:"network,omitempty"`
		GatewayPDA    string      `json:"gatewayPda,omitempty"`
		GuardProgram  string      `json:"guardProgram"`
		MolphaProgram string      `json:"molphaProgram"`
		Gateway       string      `json:"gateway"`
		Templates     []tpl       `json:"templates"`
		Sponsored     []sponsored `json:"sponsored"`
		// SponsoredAny: every other Guard policy's daily cap, and what is left of their shared cap.
		SponsoredAny *anyPolicy `json:"sponsoredAny,omitempty"`
		// Policy: the sponsorship of the policy named by ?policy=, when given.
		Policy *sponsored `json:"policy,omitempty"`
	}{GuardProgram: svc.Preparer.Program().String(), MolphaProgram: svc.MolphaProgram.String(), Gateway: svc.Gateway.URL(),
		Templates: []tpl{}, Sponsored: []sponsored{}}
	if info, err := svc.Gateway.Info(r.Context()); err == nil {
		out.Network = info.Network
		// RequestAuth signs over the gateway's PDA (MOLPHA_REQAUTH_V1).
		out.GatewayPDA = info.GatewayPDA.String()
	}
	for _, c := range svc.Preparer.Enabled() {
		out.Templates = append(out.Templates, tpl{Name: c.Name, Family: c.Family, Variant: c.Variant, Version: c.Version, Keccak: "0x" + hex.EncodeToString(c.Keccak[:])})
	}
	if svc.Sponsor != nil {
		for _, p := range svc.Sponsor.Policies() {
			out.Sponsored = append(out.Sponsored, sponsored{Policy: p.String(), PerDay: svc.Sponsor.PerDay(), Remaining: svc.Sponsor.Remaining(p)})
		}
		slices.SortFunc(out.Sponsored, func(a, b sponsored) int { return strings.Compare(a.Policy, b.Policy) })
		if n := svc.Sponsor.AnyPerDay(); n > 0 {
			out.SponsoredAny = &anyPolicy{PerPolicy: n, Total: svc.Sponsor.AnyTotal(), TotalRemaining: svc.Sponsor.AnyRemaining()}
		}
		// Not read from the chain here: a policy that does not exist is refused when it is checked.
		if q := r.URL.Query().Get("policy"); q != "" {
			if p, err := guardcheck.ParsePubkey(q); err == nil && svc.Sponsor.Covers(p) {
				out.Policy = &sponsored{Policy: p.String(), PerDay: svc.Sponsor.PerDayOf(p), Remaining: svc.Sponsor.Remaining(p)}
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "data": out})
}

func (s *Server) serveRender(w http.ResponseWriter, r *http.Request) {
	req, _, ok := s.begin(w, r, false)
	if !ok {
		return
	}
	p, fe := s.Service.Render(r.Context(), req)
	if fe != nil {
		s.refuse(w, r, fe)
		return
	}
	w.Header().Set("Molpha-Source-Id", sourceIDHex(p))
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "data": RenderData{
		Check: checkJSON(p), SourceID: sourceIDHex(p), Source: json.RawMessage(p.Rendered.Canonical), Request: s.echo(req, p),
		Accounts: accountsJSON(p, nil),
	}})
}

func (s *Server) serveCheck(w http.ResponseWriter, r *http.Request) {
	req, auth, ok := s.begin(w, r, true)
	if !ok {
		return
	}
	out, fe := s.Service.Check(r.Context(), req, auth, r.Header)
	if fe != nil {
		s.refuse(w, r, fe)
		return
	}
	if out.Upstream != nil {
		s.Service.Metrics.Refusal(fmt.Sprintf("gateway_%d", out.Upstream.Status))
		passOn(w, out.Upstream)
		return
	}
	res := out.Result
	p := res.Prepared
	v := Verdict(res.Value)
	s.Service.Metrics.Check(p.Curated.Name, v.Name, res.Paid)
	for k, vs := range res.Header {
		w.Header()[k] = vs
	}
	w.Header().Set("Molpha-Source-Id", sourceIDHex(p))
	writeJSON(w, http.StatusOK, map[string]any{"status": "completed", "data": CheckData{
		Verdict: v, Check: checkJSON(p), SourceID: sourceIDHex(p), RoundID: res.RoundID, Attestation: res.Attestation,
		CoalitionKey: CoalitionKeyJSON{X: "0x" + hex.EncodeToString(res.CoalitionKey.X[:]), Y: "0x" + hex.EncodeToString(res.CoalitionKey.Y[:])},
		Request:      s.echo(req, p), Accounts: accountsJSON(p, &res.Registry), PaidBy: res.Paid,
	}})
}

// passOn writes the gateway's answer unchanged, marked as the gateway's.
func passOn(w http.ResponseWriter, a *Answer) {
	for _, k := range []string{"Content-Type", "Retry-After", "PAYMENT-REQUIRED", "PAYMENT-RESPONSE"} {
		if v := a.Header.Values(k); len(v) > 0 {
			w.Header()[http.CanonicalHeaderKey(k)] = v
		}
	}
	w.Header().Set(UpstreamHeader, "gateway")
	w.WriteHeader(a.Status)
	_, _ = w.Write(a.Body)
}

// begin applies the per-address limit and decodes the body. It has answered when ok is false.
func (s *Server) begin(w http.ResponseWriter, r *http.Request, check bool) (Request, *CallerAuth, bool) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.PerAddress.Allow(s.clientIP(r)) {
		e := fail(http.StatusTooManyRequests, "rate_limited", "too many requests from this address, retry shortly")
		e.RetryAfter = "1"
		s.refuse(w, r, e)
		return Request{}, nil, false
	}
	req, auth, fe := decode(w, r, check)
	if fe != nil {
		s.refuse(w, r, fe)
		return req, nil, false
	}
	return req, auth, true
}

func decode(w http.ResponseWriter, r *http.Request, check bool) (Request, *CallerAuth, *Error) {
	bad := func(msg string) *Error { return fail(http.StatusBadRequest, "bad_request", "%s", msg) }
	var req Request
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
	if err != nil {
		return req, nil, fail(http.StatusRequestEntityTooLarge, "bad_request", "request body is too large")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var b CheckRequest
	if err := dec.Decode(&b); err != nil {
		return req, nil, bad("request body: " + err.Error())
	}
	if dec.More() {
		return req, nil, bad("request body holds more than one JSON value")
	}
	key := func(name, s string) (guardcheck.Pubkey, *Error) {
		k, err := guardcheck.ParsePubkey(s)
		if err != nil {
			return k, bad(name + " must be a base58 address")
		}
		return k, nil
	}
	amount := func(name, s string) (uint64, *Error) {
		n, err := strconv.ParseUint(s, 10, 64)
		if err != nil || strconv.FormatUint(n, 10) != s {
			return 0, bad(name + " must be a decimal string of a u64")
		}
		return n, nil
	}
	var fe *Error
	if req.InMint, fe = key("inMint", b.InMint); fe != nil {
		return req, nil, fe
	}
	if req.OutMint, fe = key("outMint", b.OutMint); fe != nil {
		return req, nil, fe
	}
	if req.InAmount, fe = amount("inAmount", b.InAmount); fe != nil {
		return req, nil, fe
	}
	if req.MinOut, fe = amount("minOut", b.MinOut); fe != nil {
		return req, nil, fe
	}
	if b.SignaturesRequired != nil {
		if *b.SignaturesRequired < 1 || *b.SignaturesRequired > 255 {
			return req, nil, bad("signaturesRequired must be from 1 to 255")
		}
		req.SignaturesRequired = uint8(*b.SignaturesRequired)
	}
	auth := &CallerAuth{AuthSig: b.AuthSig, AuthTimestamp: b.AuthTimestamp, ConsumerAuthority: b.ConsumerAuthority, SubscriptionOwner: b.SubscriptionOwner}
	if auth.given() {
		if !check {
			return req, nil, bad("RequestAuth fields belong on /v1/check")
		}
		if auth.AuthSig == "" || auth.AuthTimestamp == 0 || auth.ConsumerAuthority == "" || auth.SubscriptionOwner == "" {
			return req, nil, bad("RequestAuth needs authSig, authTimestamp, consumerAuthority and subscriptionOwner")
		}
	}
	if b.Policy != "" {
		if b.Version != nil || b.Params != nil {
			return req, nil, bad("version and params are for an advisory check, without a policy")
		}
		p, fe := key("policy", b.Policy)
		if fe != nil {
			return req, nil, fe
		}
		req.Policy, req.Family = &p, b.Family
		return req, auth, nil
	}
	if b.Family == nil || b.Version == nil || b.Params == nil {
		return req, nil, bad("name a policy, or family, version and params for an advisory check")
	}
	if len(b.Params) != len(guardcheck.Params{}) {
		return req, nil, bad("params must be exactly eight u32 values")
	}
	req.Advisory = &guardcheck.CheckEntry{Family: *b.Family, TemplateVersion: *b.Version, Params: guardcheck.Params(b.Params)}
	return req, auth, nil
}

func (s *Server) refuse(w http.ResponseWriter, r *http.Request, fe *Error) {
	if fe.Status == statusCanceled || errors.Is(r.Context().Err(), context.Canceled) {
		return
	}
	s.Service.Metrics.Refusal(fe.Code)
	if fe.Status >= 500 {
		s.Service.Log.Warn("guard-api: request failed", "path", r.URL.Path, "code", fe.Code, "error", fe.Message)
	}
	if fe.RetryAfter != "" {
		w.Header().Set("Retry-After", fe.RetryAfter)
	}
	writeJSON(w, fe.Status, map[string]any{"status": "error", "error": map[string]string{"code": fe.Code, "message": fe.Message}})
}

func checkJSON(p *Prepared) CheckJSON {
	k := p.Choice.Key
	return CheckJSON{Family: k.Family, FamilyName: guardcheck.FamilyNames[k.Family], Version: k.Version, Variant: k.Variant,
		Template: p.Curated.Name, Entry: p.Choice.Entry, Params: p.Choice.Params}
}

func (s *Server) echo(req Request, p *Prepared) RequestJSON {
	out := RequestJSON{
		InMint: req.InMint.String(), OutMint: req.OutMint.String(),
		InAmount: strconv.FormatUint(req.InAmount, 10), MinOut: strconv.FormatUint(req.MinOut, 10),
		NamedInMint: p.Named.InMint.String(), NamedOutMint: p.Named.OutMint.String(),
		InDecimals: p.Decimals.In, OutDecimals: p.Decimals.Out, Signatures: p.Quorum,
		GuardProgram: s.Service.Preparer.Program().String(),
	}
	if req.Policy != nil {
		out.Policy = req.Policy.String()
	}
	return out
}

func sourceIDHex(p *Prepared) string { return "0x" + hex.EncodeToString(p.Rendered.SourceID[:]) }

// clientIP is the peer, or, when the peer is a trusted proxy, the last address it appended to
// X-Forwarded-For.
func (s *Server) clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	peer, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	for _, p := range s.Trusted {
		if p.Contains(peer.Unmap()) {
			if fwd := r.Header.Values("X-Forwarded-For"); len(fwd) > 0 {
				parts := strings.Split(fwd[len(fwd)-1], ",")
				if last := strings.TrimSpace(parts[len(parts)-1]); last != "" {
					return last
				}
			}
			break
		}
	}
	return peer.Unmap().String()
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(append(marshal(v), '\n'))
}
