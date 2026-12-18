package httpapi

import (
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"asgard/api/internal/auth"
	"asgard/api/internal/repo"
)

// me reports the signed-in wallet, its key status and usage. `hasVaultKeys` tells the client
// whether to unlock an existing v2 keyring or set one up (migrating from `publicKey`, v1, if set).
func (s *Server) me(w http.ResponseWriter, r *http.Request) {
	me := auth.Address(r.Context())
	rec, err := s.store.KeyRecord(r.Context(), me)
	if err != nil && !errors.Is(err, repo.ErrNotFound) {
		s.writeRepoError(w, r, err)
		return
	}
	usage, err := s.store.Usage(r.Context(), me)
	if err != nil {
		s.writeRepoError(w, r, err)
		return
	}
	hasBundle := len(rec.Bundle) > 0 && string(rec.Bundle) != "null"
	writeJSON(w, r, http.StatusOK, map[string]any{
		"address": me, "publicKey": rec.PublicKey, "hasVaultKeys": hasBundle, "usage": usage,
	})
}

// putKeys publishes the caller's v2 public keys with the wallet-signed binding over them.
func (s *Server) putKeys(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Bundle    auth.KeyBundle `json:"bundle"`
		Binding   string         `json:"binding"`
		Signature string         `json:"signature"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	me := auth.Address(r.Context())
	legacy, err := s.store.LegacyPublicKey(r.Context(), me)
	if err != nil {
		s.writeRepoError(w, r, err)
		return
	}
	if len(req.Binding) > 2048 {
		writeError(w, http.StatusBadRequest, "binding too long")
		return
	}
	if err := auth.VerifyKeyBinding(me, req.Bundle, req.Binding, req.Signature, legacy, time.Now()); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := s.store.SetKeyBundle(r.Context(), me, req.Bundle, req.Binding, req.Signature); err != nil {
		s.writeRepoError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// getKey returns anyone's published keys. Clients must verify them (verifyKeyRecord) before use.
func (s *Server) getKey(w http.ResponseWriter, r *http.Request) {
	addr, ok := normAddress(chi.URLParam(r, "address"))
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid address")
		return
	}
	rec, err := s.store.KeyRecord(r.Context(), addr)
	if err != nil {
		s.writeRepoError(w, r, err)
		return
	}
	writeJSON(w, r, http.StatusOK, rec)
}

// ------------------------------------------------------------------ sealed keyrings

func (s *Server) listKeyrings(w http.ResponseWriter, r *http.Request) {
	k, err := s.store.Keyrings(r.Context(), auth.Address(r.Context()))
	if err != nil {
		s.writeRepoError(w, r, err)
		return
	}
	writeJSON(w, r, http.StatusOK, map[string]any{"keyrings": k})
}

var (
	credIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`) // base64url WebAuthn credential id (16..1366 chars)
	b64Re    = regexp.MustCompile(`^[A-Za-z0-9+/]+={0,2}$`)
)

func (s *Server) putKeyring(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Kind         string  `json:"kind"`
		CredentialID *string `json:"credentialId"`
		Sealed       string  `json:"sealed"`
	}
	if !decodeJSON(w, r, &req) {
		return
	}
	switch {
	case req.Kind != "passkey" && req.Kind != "recovery":
		writeError(w, http.StatusBadRequest, `kind must be "passkey" or "recovery"`)
		return
	case req.Kind == "passkey" && (req.CredentialID == nil || len(*req.CredentialID) < 16 || len(*req.CredentialID) > 1366 || !credIDRe.MatchString(*req.CredentialID)):
		writeError(w, http.StatusBadRequest, "passkey keyrings need a base64url credentialId")
		return
	case req.Kind == "recovery" && req.CredentialID != nil:
		writeError(w, http.StatusBadRequest, "recovery keyrings have no credentialId")
		return
	case len(req.Sealed) < 32 || len(req.Sealed) > 4096 || !b64Re.MatchString(strings.TrimSpace(req.Sealed)):
		writeError(w, http.StatusBadRequest, "sealed must be base64, at most 4 KB")
		return
	}
	k, err := s.store.PutKeyring(r.Context(), auth.Address(r.Context()), req.Kind, req.CredentialID, req.Sealed)
	if err != nil {
		s.writeRepoError(w, r, err)
		return
	}
	writeJSON(w, r, http.StatusOK, k)
}

func (s *Server) deleteKeyring(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(r, "id")
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid id")
		return
	}
	if err := s.store.DeleteKeyring(r.Context(), auth.Address(r.Context()), id); err != nil {
		s.writeRepoError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
