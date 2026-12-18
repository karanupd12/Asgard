package httpapi

import (
	"crypto/rand"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestRateLimiter(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	l := newRateLimiter(3, time.Minute)
	l.now = func() time.Time { return now }

	for i := 0; i < 3; i++ {
		if ok, _ := l.allow("a"); !ok {
			t.Fatalf("hit %d should be allowed", i+1)
		}
	}
	if ok, retry := l.allow("a"); ok || retry <= 0 {
		t.Fatalf("4th hit should be limited with a retry hint, got ok=%v retry=%d", ok, retry)
	}
	if ok, _ := l.allow("b"); !ok {
		t.Fatal("other keys have their own budget")
	}
	now = now.Add(time.Minute)
	if ok, _ := l.allow("a"); !ok {
		t.Fatal("budget resets after the window")
	}
}

func TestRateLimitMiddleware(t *testing.T) {
	l := newRateLimiter(1, time.Minute)
	h := l.byIP(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(204) }))

	req := func(addr string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("POST", "/api/auth/nonce", nil)
		r.RemoteAddr = addr
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	if w := req("10.0.0.1:1111"); w.Code != 204 {
		t.Fatalf("first request: %d", w.Code)
	}
	// Same IP, different source port: still the same client.
	w := req("10.0.0.1:2222")
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Fatalf("second request: %d, Retry-After=%q", w.Code, w.Header().Get("Retry-After"))
	}
	if w := req("10.0.0.2:1111"); w.Code != 204 {
		t.Fatalf("other IP: %d", w.Code)
	}
}

func TestCiphertextSniff(t *testing.T) {
	sniff := func(b []byte) bool { return looksLikeActiveContent(http.DetectContentType(b)) }

	for _, payload := range []string{
		"<!DOCTYPE html><script>alert(1)</script>",
		"  <html><body onload=steal()>",
		`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>`,
		"%PDF-1.7 ...",
		"just some text that a browser would render",
	} {
		if !sniff([]byte(payload)) {
			t.Errorf("active content passed as ciphertext: %q (sniffed %s)", payload, http.DetectContentType([]byte(payload)))
		}
	}

	// Real ciphertext is uniformly random: it must never be rejected.
	buf := make([]byte, 512)
	for i := 0; i < 2000; i++ {
		if _, err := rand.Read(buf); err != nil {
			t.Fatal(err)
		}
		if sniff(buf) {
			t.Fatalf("random bytes rejected as active content (sniffed %s)", http.DetectContentType(buf))
		}
	}
}
