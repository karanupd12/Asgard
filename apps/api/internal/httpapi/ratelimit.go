package httpapi

import (
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"asgard/api/internal/auth"
)

// rateLimiter is a fixed-window counter per key, held in memory. It is meant for one API
// instance; behind several replicas, move it to Redis or the edge. Cheap automated abuse
// (scripted or AI-driven) is the threat: nonce floods, login brute force, upload spam.
type rateLimiter struct {
	limit  int
	window time.Duration
	now    func() time.Time

	mu      sync.Mutex
	buckets map[string]*bucket
	sweep   time.Time
}

type bucket struct {
	start time.Time
	n     int
}

func newRateLimiter(limit int, window time.Duration) *rateLimiter {
	return &rateLimiter{limit: limit, window: window, now: time.Now, buckets: map[string]*bucket{}}
}

// allow records a hit for key and reports whether it is within the limit, plus the seconds
// until the window resets.
func (l *rateLimiter) allow(key string) (bool, int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	if now.Sub(l.sweep) > l.window { // drop expired buckets so memory stays bounded
		for k, b := range l.buckets {
			if now.Sub(b.start) >= l.window {
				delete(l.buckets, k)
			}
		}
		l.sweep = now
	}
	b, ok := l.buckets[key]
	if !ok || now.Sub(b.start) >= l.window {
		b = &bucket{start: now}
		l.buckets[key] = b
	}
	b.n++
	retry := int((l.window - now.Sub(b.start)).Seconds()) + 1
	return b.n <= l.limit, retry
}

// byIP limits by client IP (middleware.RealIP has already resolved X-Forwarded-For).
func (l *rateLimiter) byIP(next http.Handler) http.Handler {
	return l.middleware(func(r *http.Request) string { return "ip:" + clientIP(r) }, next)
}

// byAddress limits by the signed-in wallet, falling back to IP for anonymous requests.
func (l *rateLimiter) byAddress(next http.Handler) http.Handler {
	return l.middleware(func(r *http.Request) string {
		if a := auth.Address(r.Context()); a != "" {
			return "addr:" + a
		}
		return "ip:" + clientIP(r)
	}, next)
}

func (l *rateLimiter) middleware(key func(*http.Request) string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ok, retry := l.allow(key(r))
		if !ok {
			w.Header().Set("Retry-After", strconv.Itoa(retry))
			writeError(w, http.StatusTooManyRequests, "rate limit exceeded, retry later")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// clientIP is the per-client key: RemoteAddr without its port. (middleware.RealIP has already
// replaced RemoteAddr with X-Real-IP / X-Forwarded-For from the trusted nginx proxy.)
func clientIP(r *http.Request) string {
	if host, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		return host
	}
	return r.RemoteAddr
}
