-- Vault keys v2 (SECURITY.md: C2, C3, H2).

-- Signed public keys. `public_key` stays as the legacy v1 X25519 key (read-only after this):
-- old v1 wraps still need it to open. New keys are a bundle (X25519 + X-Wing) plus the binding
-- message the wallet signed over them, which clients verify before wrapping anything.
ALTER TABLE users
    ADD COLUMN key_bundle    JSONB,
    ADD COLUMN key_binding   TEXT,
    ADD COLUMN key_signature TEXT,
    ADD COLUMN key_bound_at  TIMESTAMPTZ;

-- Sealed vault keyrings. The server stores them but can't open them: each is AES-GCM under a
-- KEK from a passkey's PRF output or a 160-bit recovery code, neither of which it ever sees.
CREATE TABLE vault_keyrings (
    id             BIGSERIAL PRIMARY KEY,
    address        TEXT NOT NULL,
    kind           TEXT NOT NULL CHECK (kind IN ('passkey', 'recovery')),
    credential_id  TEXT,          -- WebAuthn credential id (base64url), passkeys only
    sealed         TEXT NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((kind = 'passkey') = (credential_id IS NOT NULL))
);
CREATE UNIQUE INDEX vault_keyrings_passkey_idx  ON vault_keyrings (address, credential_id) WHERE kind = 'passkey';
CREATE UNIQUE INDEX vault_keyrings_recovery_idx ON vault_keyrings (address) WHERE kind = 'recovery';
