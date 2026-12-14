package guardapi

import (
	"bytes"
	"encoding/json"
	"errors"
	"strconv"
	"sync"
	"time"
)

// Budget bounds the CoinGecko calls Molpha's key pays for, per second, minute and UTC day. It is kept
// in process memory: a restart forgets the day's count (one instance; open decision G3).
type Budget struct {
	limits [3]uint64 // per second, minute, day; 0 means no limit
	now    func() time.Time

	mu     sync.Mutex
	window [3]int64
	used   [3]uint64
}

var budgetSpans = [3]int64{1, 60, 86400}

// NewBudget returns a budget; a zero limit is no limit for that span.
func NewBudget(perSecond, perMinute, perDay uint64) *Budget {
	return &Budget{limits: [3]uint64{perSecond, perMinute, perDay}, now: time.Now}
}

// Take charges n calls to every span, or none. refund gives them back to the windows they were taken
// in (a round that never reached the nodes): a window that has rolled over since is left alone, so a
// late refund never frees calls another request took in a newer window. On refusal retryAfter is the
// seconds until the span that refused starts again.
func (b *Budget) Take(n uint64) (refund func(), retryAfter int64, ok bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now().Unix()
	for i, span := range budgetSpans {
		if w := now / span; w != b.window[i] {
			b.window[i], b.used[i] = w, 0
		}
	}
	for i, span := range budgetSpans {
		if b.limits[i] != 0 && b.used[i]+n > b.limits[i] {
			return nil, (b.window[i]+1)*span - now, false
		}
	}
	for i := range b.used {
		b.used[i] += n
	}
	taken := b.window
	var once sync.Once
	return func() {
		once.Do(func() {
			b.mu.Lock()
			defer b.mu.Unlock()
			for i := range b.used {
				if b.window[i] == taken[i] {
					b.used[i] -= min(n, b.used[i])
				}
			}
		})
	}, 0, true
}

// keyedInputs counts the source's inputs that carry the key placeholder: each selected node fetches
// each of them once.
func keyedInputs(canonical []byte) (int, error) {
	var src struct {
		Inputs map[string]json.RawMessage `json:"inputs"`
	}
	if err := json.Unmarshal(canonical, &src); err != nil {
		return 0, err
	}
	n := 0
	for _, in := range src.Inputs {
		if bytes.Contains(in, []byte(KeyPlaceholder)) {
			n++
		}
	}
	if n == 0 {
		return 0, errors.New("no input carries the key")
	}
	return n, nil
}

// Limiter is a token bucket per key (a client address): rate per second, burst rate*2.
type Limiter struct {
	rate float64
	now  func() time.Time

	mu      sync.Mutex
	buckets map[string]*bucket
}

type bucket struct {
	tokens float64
	at     time.Time
}

const maxBuckets = 100_000

// NewLimiter returns a limiter of rate requests per second per key; rate <= 0 means none (nil).
func NewLimiter(rate float64) *Limiter {
	if rate <= 0 {
		return nil
	}
	return &Limiter{rate: rate, now: time.Now, buckets: map[string]*bucket{}}
}

// Allow takes a token for key.
func (l *Limiter) Allow(key string) bool {
	if l == nil {
		return true
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	burst := max(l.rate*2, 1)
	b, ok := l.buckets[key]
	if !ok {
		if len(l.buckets) >= maxBuckets {
			clear(l.buckets)
		}
		b = &bucket{tokens: burst, at: now}
		l.buckets[key] = b
	}
	b.tokens = min(burst, b.tokens+now.Sub(b.at).Seconds()*l.rate)
	b.at = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func itoa(n int64) string { return strconv.FormatInt(max(n, 1), 10) }
