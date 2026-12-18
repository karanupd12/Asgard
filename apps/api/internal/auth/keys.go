package auth

import (
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/accounts"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/crypto"
)

// VerifyPersonalSign checks that sigHex is an EIP-191 personal_sign signature by addr over msg.
func VerifyPersonalSign(msg string, sigHex string, addr common.Address) error {
	sig, err := hexutil.Decode(sigHex)
	if err != nil || len(sig) != 65 {
		return ErrBadSignature
	}
	sig = append([]byte(nil), sig...)
	if sig[64] >= 27 {
		sig[64] -= 27
	}
	pub, err := crypto.SigToPub(accounts.TextHash([]byte(msg)), sig)
	if err != nil {
		return ErrBadSignature
	}
	if crypto.PubkeyToAddress(*pub) != addr {
		return ErrBadSignature
	}
	return nil
}

// KeyBundle is a user's v2 public keys (see packages/shared/src/crypto.ts).
type KeyBundle struct {
	V      int    `json:"v"`
	X25519 string `json:"x25519"` // 0x-hex, 32 bytes
	XWing  string `json:"xwing"`  // base64, 1216 bytes (X25519 + ML-KEM-768 hybrid)
}

const (
	bindingHeader = "Asgard key binding v2"
	xwingPubLen   = 1216
)

var (
	ErrBinding  = errors.New("invalid key binding")
	hex32Re     = regexp.MustCompile(`^0x[0-9a-f]{64}$`)
	bindingSkew = 10 * time.Minute
)

// VerifyKeyBinding checks a request to publish v2 keys: the binding message (built by the
// client's buildKeyBinding) must name `address`, exactly these keys and the stored legacy key,
// be fresh, and be signed by the wallet. Clients re-verify it on every read, so the server is
// not trusted for this; checking here just keeps garbage out of the directory.
func VerifyKeyBinding(address string, b KeyBundle, binding, sigHex string, legacyPub string, now time.Time) error {
	fail := func(format string, a ...any) error {
		return fmt.Errorf("%w: %s", ErrBinding, fmt.Sprintf(format, a...))
	}

	if b.V != 2 || !hex32Re.MatchString(b.X25519) {
		return fail("bundle must be v2 with a 32-byte hex X25519 key")
	}
	xw, err := base64.StdEncoding.DecodeString(b.XWing)
	if err != nil || len(xw) != xwingPubLen {
		return fail("X-Wing key must be %d bytes of base64", xwingPubLen)
	}

	lines := strings.Split(strings.ReplaceAll(binding, "\r\n", "\n"), "\n")
	if len(lines) == 0 || lines[0] != bindingHeader {
		return fail("missing %q header", bindingHeader)
	}
	f := map[string]string{}
	for _, l := range lines {
		if k, v, ok := strings.Cut(l, ": "); ok {
			f[k] = v
		}
	}
	sum := sha256.Sum256(xw)
	wantLegacy := "none"
	if legacyPub != "" {
		wantLegacy = legacyPub
	}
	switch {
	case f["Address"] != address:
		return fail("binding names %q, not the signed-in wallet", f["Address"])
	case f["X25519"] != b.X25519:
		return fail("X25519 key doesn't match the binding")
	case f["X-Wing SHA-256"] != hexutil.Encode(sum[:]):
		return fail("X-Wing key doesn't match the binding")
	case f["Legacy X25519"] != wantLegacy:
		return fail("legacy key in the binding doesn't match the stored one")
	}
	issued, err := time.Parse(time.RFC3339Nano, f["Issued At"])
	if err != nil {
		return fail("bad Issued At")
	}
	if now.Sub(issued) > bindingSkew || issued.Sub(now) > time.Minute {
		return fail("binding is stale; sign a fresh one")
	}
	if err := VerifyPersonalSign(binding, sigHex, common.HexToAddress(address)); err != nil {
		return fail("not signed by %s", address)
	}
	return nil
}
