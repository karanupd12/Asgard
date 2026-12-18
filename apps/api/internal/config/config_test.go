package config

import (
	"strings"
	"testing"
)

func setBase(t *testing.T) {
	t.Helper()
	t.Setenv("CONTRACT_ADDRESS", "0x5FbDB2315678afecb367f032d93F642f64180aa3")
	t.Setenv("JWT_SECRET", strings.Repeat("x", 32))
	t.Setenv("DEPLOYMENT_FILE", "")
	t.Setenv("SIWE_DOMAIN", "")
	t.Setenv("COOKIE_SECURE", "")
}

func TestLocalChainAllowsDevDefaults(t *testing.T) {
	setBase(t)
	t.Setenv("CHAIN_ID", "31337")
	c, err := Load()
	if err != nil {
		t.Fatalf("local chain should start without SIWE_DOMAIN: %v", err)
	}
	if c.RateAuthPerMin != 30 || c.MaxPendingPerOwner != 100 || c.PendingTTL.Hours() != 24 {
		t.Fatalf("unexpected abuse-limit defaults: %+v", c)
	}
}

func TestPublicChainRequiresAntiPhishingConfig(t *testing.T) {
	setBase(t)
	t.Setenv("CHAIN_ID", "80002")

	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "SIWE_DOMAIN") {
		t.Fatalf("expected SIWE_DOMAIN error, got %v", err)
	}
	t.Setenv("SIWE_DOMAIN", "vault.example.com")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "COOKIE_SECURE") {
		t.Fatalf("expected COOKIE_SECURE error, got %v", err)
	}
	t.Setenv("COOKIE_SECURE", "true")
	if _, err := Load(); err != nil {
		t.Fatalf("fully configured public chain should load: %v", err)
	}
}
