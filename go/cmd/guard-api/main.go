// Command guard-api serves the Molpha Guard API (go/guardapi). It is configured by environment only;
// SOLANA_RPC_URL, CG_KEY and SPONSOR_DELEGATE_KEY are secrets, taken from the deploy's secret store and
// never logged.
//
//	GUARD_API_LISTEN      listen address (default :8090)
//	METRICS_LISTEN        metrics listener (default off)
//	SOLANA_RPC_URL        RPC for Guard, Molpha Registry and mint reads (secret)
//	GUARD_PROGRAM_ID      the Guard program
//	MOLPHA_PROGRAM_ID     the Molpha program the gateway serves
//	MOLPHA_GATEWAY_URL    the gateway rounds run on
//	CG_KEY                Molpha's CoinGecko key (secret)
//	GUARD_TEMPLATES       comma-separated body keccaks of the curated templates to render (default all)
//	CG_PER_SECOND, CG_PER_MINUTE, CG_PER_DAY   provider call budget (default 30, 400, 0 = none)
//	SPONSOR_OWNER         Molpha's demo subscription owner
//	SPONSOR_DELEGATE_KEY  the delegate keypair (JSON array or base58; secret)
//	SPONSORED_POLICIES    comma-separated sponsored policy addresses
//	SPONSOR_ANY_PER_DAY   sponsor every other Guard policy too, this many rounds each per UTC day (default 0: no)
//	SPONSOR_ANY_TOTAL     all those policies' rounds together per UTC day (default 300)
//	SPONSOR_PER_DAY       per-policy daily cap (default 500)
//	RATE_PER_ADDRESS      requests per second per client address (default 2; 0 = none)
//	TRUSTED_PROXIES       comma-separated CIDRs whose X-Forwarded-For names the client
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/molpha/molpha-guard/go/guardapi"
	"github.com/molpha/molpha-guard/go/guardcheck"
)

func main() {
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	if err := run(log); err != nil {
		log.Error("guard-api: " + err.Error())
		os.Exit(1)
	}
}

func env(name, def string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return def
}

func list(name string) []string {
	var out []string
	for _, s := range strings.Split(os.Getenv(name), ",") {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

func number(name string, def uint64) (uint64, error) {
	v := env(name, "")
	if v == "" {
		return def, nil
	}
	n, err := strconv.ParseUint(v, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("%s must be a whole number", name)
	}
	return n, nil
}

func pubkey(name string) (guardcheck.Pubkey, error) {
	k, err := guardcheck.ParsePubkey(env(name, ""))
	if err != nil {
		return k, fmt.Errorf("%s must be a base58 address", name)
	}
	return k, nil
}

func run(log *slog.Logger) error {
	rpcURL, key, gatewayURL := os.Getenv("SOLANA_RPC_URL"), os.Getenv("CG_KEY"), env("MOLPHA_GATEWAY_URL", "")
	if rpcURL == "" || key == "" || gatewayURL == "" {
		return errors.New("SOLANA_RPC_URL, CG_KEY and MOLPHA_GATEWAY_URL are required")
	}
	guardProgram, err := pubkey("GUARD_PROGRAM_ID")
	if err != nil {
		return err
	}
	molphaProgram, err := pubkey("MOLPHA_PROGRAM_ID")
	if err != nil {
		return err
	}

	enabled, err := guardcheck.CuratedTemplates()
	if err != nil {
		return fmt.Errorf("curated templates: %w", err)
	}
	if ks := list("GUARD_TEMPLATES"); len(ks) > 0 {
		var keccaks [][32]byte
		for _, s := range ks {
			k, err := guardcheck.ParseKeccak(s)
			if err != nil {
				return fmt.Errorf("GUARD_TEMPLATES: %w", err)
			}
			keccaks = append(keccaks, k)
		}
		if enabled, err = enabled.Only(keccaks); err != nil {
			return fmt.Errorf("GUARD_TEMPLATES: %w", err)
		}
	}

	perSecond, err := number("CG_PER_SECOND", 30)
	if err != nil {
		return err
	}
	perMinute, err := number("CG_PER_MINUTE", 400)
	if err != nil {
		return err
	}
	perDay, err := number("CG_PER_DAY", 0)
	if err != nil {
		return err
	}
	rate, err := number("RATE_PER_ADDRESS", 2)
	if err != nil {
		return err
	}

	var sponsor *guardapi.Sponsor
	anyPerDay, err := number("SPONSOR_ANY_PER_DAY", 0)
	if err != nil {
		return err
	}
	anyTotal, err := number("SPONSOR_ANY_TOTAL", 0)
	if err != nil {
		return err
	}
	if policies := list("SPONSORED_POLICIES"); len(policies) > 0 || anyPerDay > 0 {
		owner, err := pubkey("SPONSOR_OWNER")
		if err != nil {
			return err
		}
		dk, err := guardapi.ParseDelegateKey(os.Getenv("SPONSOR_DELEGATE_KEY"))
		if err != nil {
			return fmt.Errorf("SPONSOR_DELEGATE_KEY: %w", err)
		}
		var ps []guardcheck.Pubkey
		for _, s := range policies {
			p, err := guardcheck.ParsePubkey(s)
			if err != nil {
				return errors.New("SPONSORED_POLICIES must be base58 addresses")
			}
			ps = append(ps, p)
		}
		capDay, err := number("SPONSOR_PER_DAY", 0)
		if err != nil {
			return err
		}
		if sponsor, err = guardapi.NewSponsor(guardapi.SponsorOptions{SubscriptionOwner: owner, DelegateKey: dk, Policies: ps, PerDay: int(capDay), AnyPerDay: int(anyPerDay), AnyTotal: int(anyTotal)}); err != nil {
			return fmt.Errorf("sponsor: %w", err)
		}
		log.Info("guard-api: sponsoring", "policies", len(ps), "delegate", sponsor.Delegate().String(), "perDay", sponsor.PerDay(), "anyPerDay", sponsor.AnyPerDay(), "anyTotal", sponsor.AnyTotal())
	}

	var trusted []netip.Prefix
	for _, s := range list("TRUSTED_PROXIES") {
		p, err := netip.ParsePrefix(s)
		if err != nil {
			return fmt.Errorf("TRUSTED_PROXIES: %q is not a CIDR", s)
		}
		trusted = append(trusted, p)
	}

	reader := guardapi.NewReader(guardapi.NewRPC(rpcURL, nil), 0)
	metrics := guardapi.NewMetrics()
	svc := &guardapi.Service{
		Preparer:      guardapi.NewPreparer(guardProgram, reader, enabled),
		Reader:        reader,
		Gateway:       guardapi.NewGateway(gatewayURL, nil),
		MolphaProgram: molphaProgram,
		Key:           key,
		Budget:        guardapi.NewBudget(perSecond, perMinute, perDay),
		Sponsor:       sponsor,
		Metrics:       metrics,
		Log:           log,
	}
	srv := &guardapi.Server{Service: svc, PerAddress: guardapi.NewLimiter(float64(rate)), Trusted: trusted}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if addr := env("METRICS_LISTEN", ""); addr != "" {
		m := &http.Server{Addr: addr, Handler: metrics, ReadHeaderTimeout: 5 * time.Second}
		go func() {
			if err := m.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Error("guard-api: metrics listener", "error", err)
			}
		}()
		defer m.Close()
	}
	api := &http.Server{Addr: env("GUARD_API_LISTEN", ":8090"), Handler: srv.Handler(),
		ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 90 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- api.ListenAndServe() }()
	log.Info("guard-api: listening", "addr", api.Addr, "guardProgram", guardProgram.String(), "molphaProgram", molphaProgram.String(),
		"gateway", gatewayURL, "templates", len(enabled))
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
	}
	shut, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return api.Shutdown(shut)
}
