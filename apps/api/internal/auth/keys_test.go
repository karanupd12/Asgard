package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/accounts"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"
)

// bindingFor mirrors buildKeyBinding in packages/shared/src/crypto.ts.
func bindingFor(addr string, b KeyBundle, legacy string, issued time.Time) string {
	xw, _ := base64.StdEncoding.DecodeString(b.XWing)
	sum := sha256.Sum256(xw)
	if legacy == "" {
		legacy = "none"
	}
	return strings.Join([]string{
		"Asgard key binding v2", "",
		"Publish my Asgard encryption keys so people can share photos with me.",
		"This is free and sends no transaction.", "",
		"Address: " + addr,
		"X25519: " + b.X25519,
		"X-Wing SHA-256: " + hexutil.Encode(sum[:]),
		"Legacy X25519: " + legacy,
		"Issued At: " + issued.UTC().Format(time.RFC3339Nano),
	}, "\n")
}

func randomBundle() KeyBundle {
	x := make([]byte, 32)
	xw := make([]byte, xwingPubLen)
	rand.Read(x)  //nolint:errcheck
	rand.Read(xw) //nolint:errcheck
	return KeyBundle{V: 2, X25519: hexutil.Encode(x), XWing: base64.StdEncoding.EncodeToString(xw)}
}

func TestVerifyKeyBinding(t *testing.T) {
	key, _ := crypto.GenerateKey()
	addr := strings.ToLower(crypto.PubkeyToAddress(key.PublicKey).Hex())
	legacy := "0x" + strings.Repeat("ab", 32)
	now := time.Now()
	b := randomBundle()

	sign := func(msg string) string {
		sig, _ := crypto.Sign(accounts.TextHash([]byte(msg)), key)
		sig[64] += 27
		return hexutil.Encode(sig)
	}
	msg := bindingFor(addr, b, legacy, now)
	sig := sign(msg)

	if err := VerifyKeyBinding(addr, b, msg, sig, legacy, now); err != nil {
		t.Fatalf("valid binding rejected: %v", err)
	}

	other := randomBundle()
	otherKey, _ := crypto.GenerateKey()
	otherAddr := strings.ToLower(crypto.PubkeyToAddress(otherKey.PublicKey).Hex())
	cases := []struct {
		name             string
		addr             string
		bundle           KeyBundle
		msg, sig, legacy string
		at               time.Time
	}{
		{"bundle swapped after signing", addr, other, msg, sig, legacy, now},
		{"published under another wallet's session", otherAddr, b, msg, sig, legacy, now},
		{"legacy key dropped", addr, b, msg, sig, "", now},
		{"stale binding replayed", addr, b, msg, sig, legacy, now.Add(time.Hour)},
		{"message edited", addr, b, strings.Replace(msg, "free", "FREE", 1), sig, legacy, now},
		{"signed by someone else", addr, b, msg, func() string {
			s, _ := crypto.Sign(accounts.TextHash([]byte(msg)), otherKey)
			return hexutil.Encode(s)
		}(), legacy, now},
		{"short X-Wing key", addr, KeyBundle{V: 2, X25519: b.X25519, XWing: base64.StdEncoding.EncodeToString(make([]byte, 32))}, msg, sig, legacy, now},
	}
	for _, c := range cases {
		err := VerifyKeyBinding(c.addr, c.bundle, c.msg, c.sig, c.legacy, c.at)
		if !errors.Is(err, ErrBinding) {
			t.Errorf("%s: expected ErrBinding, got %v", c.name, err)
		}
	}
}
