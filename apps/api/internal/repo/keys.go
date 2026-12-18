package repo

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// KeyRecord is a user's published public keys. Clients verify Binding/Signature themselves
// (verifyKeyRecord in packages/shared/src/crypto.ts); the server is not trusted for that.
type KeyRecord struct {
	Address   string          `json:"address"`
	PublicKey *string         `json:"publicKey"` // legacy v1 X25519 (hex), read-only
	Bundle    json.RawMessage `json:"bundle"`
	Binding   *string         `json:"binding"`
	Signature *string         `json:"signature"`
}

// KeyRecord returns a user's keys. ErrNotFound if the user has never published any.
func (s *Store) KeyRecord(ctx context.Context, address string) (KeyRecord, error) {
	k := KeyRecord{Address: address}
	var bundle []byte
	err := s.pool.QueryRow(ctx,
		`SELECT public_key, key_bundle, key_binding, key_signature FROM users WHERE address=$1`, address).
		Scan(&k.PublicKey, &bundle, &k.Binding, &k.Signature)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && k.PublicKey == nil && bundle == nil) {
		return k, ErrNotFound
	}
	if bundle != nil {
		k.Bundle = bundle
	} else {
		k.Bundle = json.RawMessage("null")
	}
	return k, err
}

// LegacyPublicKey is the user's v1 key ("" if none); bindings must name it.
func (s *Store) LegacyPublicKey(ctx context.Context, address string) (string, error) {
	var pk *string
	err := s.pool.QueryRow(ctx, `SELECT public_key FROM users WHERE address=$1`, address).Scan(&pk)
	if errors.Is(err, pgx.ErrNoRows) || pk == nil {
		return "", nil
	}
	return *pk, err
}

// SetKeyBundle publishes verified v2 keys (the caller has checked the binding signature).
func (s *Store) SetKeyBundle(ctx context.Context, address string, bundle any, binding, signature string) error {
	b, err := json.Marshal(bundle)
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		INSERT INTO users(address, key_bundle, key_binding, key_signature, key_bound_at) VALUES ($1,$2,$3,$4,now())
		ON CONFLICT (address) DO UPDATE SET key_bundle = EXCLUDED.key_bundle, key_binding = EXCLUDED.key_binding,
			key_signature = EXCLUDED.key_signature, key_bound_at = now()`,
		address, b, binding, signature)
	return err
}

// ------------------------------------------------------------------ sealed keyrings

type Keyring struct {
	ID           int64     `json:"id"`
	Kind         string    `json:"kind"` // "passkey" | "recovery"
	CredentialID *string   `json:"credentialId"`
	Sealed       string    `json:"sealed"`
	CreatedAt    time.Time `json:"createdAt"`
}

func (s *Store) Keyrings(ctx context.Context, address string) ([]Keyring, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, kind, credential_id, sealed, created_at FROM vault_keyrings
		WHERE address=$1 ORDER BY kind, created_at`, address)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(r pgx.CollectableRow) (Keyring, error) {
		var k Keyring
		err := r.Scan(&k.ID, &k.Kind, &k.CredentialID, &k.Sealed, &k.CreatedAt)
		return k, err
	})
}

// PutKeyring stores a sealed keyring. A wallet has one recovery keyring (replaced on reset) and
// one per passkey credential.
func (s *Store) PutKeyring(ctx context.Context, address, kind string, credentialID *string, sealed string) (Keyring, error) {
	q := `INSERT INTO vault_keyrings(address, kind, credential_id, sealed) VALUES ($1,$2,$3,$4)
		ON CONFLICT (address, credential_id) WHERE kind = 'passkey' DO UPDATE SET sealed = EXCLUDED.sealed
		RETURNING id, kind, credential_id, sealed, created_at`
	if kind == "recovery" {
		q = `INSERT INTO vault_keyrings(address, kind, credential_id, sealed) VALUES ($1,$2,$3,$4)
		ON CONFLICT (address) WHERE kind = 'recovery' DO UPDATE SET sealed = EXCLUDED.sealed, created_at = now()
		RETURNING id, kind, credential_id, sealed, created_at`
	}
	var k Keyring
	err := s.pool.QueryRow(ctx, q, address, kind, credentialID, sealed).
		Scan(&k.ID, &k.Kind, &k.CredentialID, &k.Sealed, &k.CreatedAt)
	return k, err
}

func (s *Store) DeleteKeyring(ctx context.Context, address string, id int64) error {
	tag, err := s.pool.Exec(ctx, `DELETE FROM vault_keyrings WHERE id=$1 AND address=$2`, id, address)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}
