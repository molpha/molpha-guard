package guardapi

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

// Metrics are the API's counters in the Prometheus text format, served on their own listener. A nil
// *Metrics counts nothing.
type Metrics struct {
	mu       sync.Mutex
	checks   map[[3]string]uint64 // template, verdict, paid_by
	refusals map[string]uint64    // code
	cgCalls  uint64
	upSum    float64
	upCount  uint64
}

// NewMetrics returns empty counters.
func NewMetrics() *Metrics {
	return &Metrics{checks: map[[3]string]uint64{}, refusals: map[string]uint64{}}
}

func (m *Metrics) Check(template, verdict string, paid Pay) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.checks[[3]string{template, verdict, string(paid)}]++
	m.mu.Unlock()
}

func (m *Metrics) Refusal(code string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.refusals[code]++
	m.mu.Unlock()
}

func (m *Metrics) CGCalls(n uint64) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.cgCalls += n
	m.mu.Unlock()
}

func (m *Metrics) Upstream(d time.Duration) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.upSum += d.Seconds()
	m.upCount++
	m.mu.Unlock()
}

func label(v string) string { return strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`).Replace(v) }

// ServeHTTP writes the counters.
func (m *Metrics) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var b strings.Builder
	b.WriteString("# TYPE guard_api_checks_total counter\n")
	keys := make([][3]string, 0, len(m.checks))
	for k := range m.checks {
		keys = append(keys, k)
	}
	slices.SortFunc(keys, func(a, b [3]string) int { return strings.Compare(a[0]+a[1]+a[2], b[0]+b[1]+b[2]) })
	for _, k := range keys {
		fmt.Fprintf(&b, "guard_api_checks_total{template=\"%s\",verdict=\"%s\",paid_by=\"%s\"} %d\n", label(k[0]), label(k[1]), label(k[2]), m.checks[k])
	}
	b.WriteString("# TYPE guard_api_refusals_total counter\n")
	codes := make([]string, 0, len(m.refusals))
	for c := range m.refusals {
		codes = append(codes, c)
	}
	slices.Sort(codes)
	for _, c := range codes {
		fmt.Fprintf(&b, "guard_api_refusals_total{code=\"%s\"} %d\n", label(c), m.refusals[c])
	}
	fmt.Fprintf(&b, "# TYPE guard_api_cg_calls_total counter\nguard_api_cg_calls_total %d\n", m.cgCalls)
	fmt.Fprintf(&b, "# TYPE guard_api_upstream_seconds summary\nguard_api_upstream_seconds_sum %g\nguard_api_upstream_seconds_count %d\n", m.upSum, m.upCount)
	w.Header().Set("Content-Type", "text/plain; version=0.0.4")
	_, _ = w.Write([]byte(b.String()))
}
