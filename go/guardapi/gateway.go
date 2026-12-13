package guardapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/molpha/molpha-guard/go/guardcheck"
)

// Gateway is a Molpha gateway the API runs rounds on. It is trusted to carry rounds, not to name node
// keys (they are checked against the Registry) nor to judge a check (the Guard program does).
type Gateway struct {
	base   string
	client *http.Client
	now    func() time.Time

	mu      sync.Mutex
	info    *GatewayInfo
	infoAt  time.Time
	nodes   *GatewayNodes
	nodesAt time.Time
}

// GatewayInfo is what the API reads from GET /v1/info.
type GatewayInfo struct {
	ProgramID  guardcheck.Pubkey
	GatewayPDA guardcheck.Pubkey
	Network    string
}

// GatewayNode is one entry of GET /v1/nodes.
type GatewayNode struct {
	Index      uint32 `json:"index"`
	SigningKey string `json:"signingKey"`
}

// GatewayNodes is GET /v1/nodes.
type GatewayNodes struct {
	Nodes    []GatewayNode
	Version  uint32
	Buffer   uint8
	Received time.Time
}

const (
	infoTTL  = 10 * time.Minute
	nodesTTL = 5 * time.Second
	// maxUpstreamBody bounds a gateway answer the API reads.
	maxUpstreamBody = 4 << 20
)

// NewGateway returns a client for the gateway at base (no trailing slash needed).
func NewGateway(base string, client *http.Client) *Gateway {
	if client == nil {
		// A round can take the gateway's round timeout (30 s) plus x402 settlement.
		client = &http.Client{Timeout: 60 * time.Second}
	}
	return &Gateway{base: strings.TrimRight(base, "/"), client: client, now: time.Now}
}

// URL is the gateway's base URL.
func (g *Gateway) URL() string { return g.base }

func (g *Gateway) getJSON(ctx context.Context, path string, v any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, g.base+path, nil)
	if err != nil {
		return err
	}
	resp, err := g.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: HTTP %d", path, resp.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, maxUpstreamBody)).Decode(v)
}

// Info is the gateway's identity, cached.
func (g *Gateway) Info(ctx context.Context) (GatewayInfo, error) {
	g.mu.Lock()
	if g.info != nil && g.now().Sub(g.infoAt) < infoTTL {
		defer g.mu.Unlock()
		return *g.info, nil
	}
	g.mu.Unlock()
	var r struct {
		Data struct {
			ProgramID  string `json:"programId"`
			GatewayPDA string `json:"gatewayPda"`
			Network    string `json:"network"`
		} `json:"data"`
	}
	if err := g.getJSON(ctx, "/v1/info", &r); err != nil {
		return GatewayInfo{}, err
	}
	program, err := guardcheck.ParsePubkey(r.Data.ProgramID)
	if err != nil {
		return GatewayInfo{}, errors.New("gateway info: bad programId")
	}
	pda, err := guardcheck.ParsePubkey(r.Data.GatewayPDA)
	if err != nil {
		return GatewayInfo{}, errors.New("gateway info: bad gatewayPda")
	}
	info := GatewayInfo{ProgramID: program, GatewayPDA: pda, Network: r.Data.Network}
	g.mu.Lock()
	g.info, g.infoAt = &info, g.now()
	g.mu.Unlock()
	return info, nil
}

// Nodes is the gateway's node list and registry version, cached briefly.
func (g *Gateway) Nodes(ctx context.Context) (GatewayNodes, error) {
	g.mu.Lock()
	if g.nodes != nil && g.now().Sub(g.nodesAt) < nodesTTL {
		defer g.mu.Unlock()
		return *g.nodes, nil
	}
	g.mu.Unlock()
	var r struct {
		Data struct {
			Nodes    []GatewayNode `json:"nodes"`
			Registry *struct {
				Version          uint32 `json:"version"`
				RedundancyBuffer uint8  `json:"redundancyBuffer"`
			} `json:"registry"`
		} `json:"data"`
	}
	if err := g.getJSON(ctx, "/v1/nodes", &r); err != nil {
		return GatewayNodes{}, err
	}
	if r.Data.Registry == nil {
		return GatewayNodes{}, errors.New("gateway nodes: no registry version")
	}
	n := GatewayNodes{Nodes: r.Data.Nodes, Version: r.Data.Registry.Version, Buffer: r.Data.Registry.RedundancyBuffer, Received: g.now()}
	g.mu.Lock()
	g.nodes, g.nodesAt = &n, g.now()
	g.mu.Unlock()
	return n, nil
}

// Answer is a gateway's answer, kept whole so it can be passed on.
type Answer struct {
	Status int
	Header http.Header
	Body   []byte
}

// forwardHeaders are the caller's headers an execute route reads.
var forwardHeaders = []string{"PAYMENT-SIGNATURE", "Authorization"}

// Execute posts a round request to path (/v1/round/execute or /v1/x402/execute), with the caller's
// payment or session header when it has one.
func (g *Gateway) Execute(ctx context.Context, path string, body []byte, from http.Header) (*Answer, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, g.base+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	for _, h := range forwardHeaders {
		if v := from.Get(h); v != "" {
			req.Header.Set(h, v)
		}
	}
	resp, err := g.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxUpstreamBody))
	if err != nil {
		return nil, err
	}
	return &Answer{Status: resp.StatusCode, Header: resp.Header, Body: b}, nil
}
