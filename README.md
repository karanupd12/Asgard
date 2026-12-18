# 🏰 Asgard - Decentralized Image Storage Platform

**🔥 A realm of True Ownership**

## Overview
Asgard is an end-to-end encrypted image vault. Images are encrypted in the browser, stored on IPFS, and registered to the owner's wallet on Polygon; only wallets the owner grants on-chain can decrypt them. The vault unlocks with a passkey, and file keys are shared with post-quantum (X25519 + ML-KEM-768) encryption, so ciphertext copied from IPFS today stays safe against future quantum attacks. A Go backend indexes contract events into Postgres so the gallery, albums and search stay fast, and the whole stack (chain, IPFS, database, API, indexer, web) runs locally with a single `docker compose up`.

## Screenshots
<p align="center">
  <img src="docs/screenshots/02-gallery.png" alt="Gallery — encrypted images decrypted client-side, tag filters, gas indicator" width="100%" />
  <img src="docs/screenshots/03-lightbox.png" alt="Lightbox — encryption + on-chain status, editable title and tags, IPFS CID" width="100%" />
  <img src="docs/screenshots/08-upload.png" alt="Upload — batched multi-file upload with client-side encryption and live gas estimate" width="100%" />
</p>

## Key Benefits
- True Ownership: files are registered to your wallet address on-chain; no Asgard account or password exists.
- Private by Default: AES-256-GCM encryption happens in your browser; IPFS nodes, gateways and the API only ever see ciphertext. Titles, tags and album names are stored by the API in plaintext (see [SECURITY.md](SECURITY.md)).
- Phishing-Resistant, Post-Quantum Keys: the vault unlocks with a passkey (WebAuthn PRF) or a recovery code, not a wallet signature, and file keys are shared with hybrid X25519 + ML-KEM-768 (X-Wing), so ciphertext harvested from IPFS stays safe against future quantum attacks.
- Revocable Sharing: grant or revoke a wallet on-chain; file keys are re-wrapped per viewer against wallet-signed public keys and deleted on revoke (revocation can't take back photos a viewer already opened).
- Cheap at Scale: CIDs are packed into 32 bytes on-chain and uploads are batched, cutting gas per file by 56% vs v1 (~$0.001 per upload on Polygon).
- Fast: an event indexer mirrors the chain into Postgres, so lists and search answer in tens of milliseconds instead of RPC round-trips.

## Technology Stack

- **Frontend:** React 19, TypeScript, Vite 6, Tailwind CSS 4, wagmi 2 + viem 2, TanStack Query 5, Web Workers + WebCrypto, WebAuthn passkeys (PRF), @noble/curves (X25519, secp256k1), @noble/post-quantum (ML-KEM-768 / X-Wing)
- **Backend:** Go 1.23 (chi, pgx, go-ethereum), PostgreSQL 16 (tsvector, pg_trgm, GIN), Sign-In with Ethereum (EIP-4361) + JWT
- **Blockchain:** Solidity 0.8.24, OpenZeppelin 5, Hardhat 2 (TypeScript, viem), Polygon Amoy / Anvil (local)
- **Infrastructure:** IPFS (Kubo locally, Pinata hosted), nginx, Docker Compose, pnpm workspaces monorepo
- **Tooling:** Playwright (screenshots), Lighthouse, custom TypeScript benchmark suite (`bench/`)

## Features

- Encrypted Upload: multi-file drag & drop, per-file progress, AES-256-GCM in a Web Worker, thumbnails generated client-side
- Batched On-Chain Registration: up to 50 files in one `addFiles` transaction
- Passkey Vault: unlock with a fingerprint, face or device PIN (WebAuthn PRF), with a one-time recovery code as backup; existing users are migrated automatically
- Verified Sharing: grant / revoke viewers on-chain; file keys are wrapped only to wallet-signed public keys, with key fingerprints and a warning if a viewer's keys change
- Post-Quantum Key Wrapping: X-Wing hybrid (X25519 + ML-KEM-768); older wraps are upgraded in the background
- Albums, Tags & Search: full-text and fuzzy title search, tag filters, multi-select add-to-album
- Shared With Me: browse vaults other wallets have shared with you (read-only)
- Gas Indicator: live balance, cost per upload, and "≈ uploads left" from the current gas price
- Sign-In with Ethereum: one free signature, no passwords; dev wallets for zero-setup local demos
- Hardened by Default: strict Content Security Policy, sandboxed IPFS gateway, rate limits and upload quotas, security scanning in CI
- Professional UI: dark/light themes, masonry gallery, lightbox, skeleton loading, mobile layout

**System Flow:** Unlock vault (passkey) → Select images → Encrypt in browser → Stream to API → Pin to IPFS (CID) → One signed `addFiles` transaction → Indexer mirrors the event to Postgres → Gallery fetches ciphertext by CID → Decrypt in browser

## 📊 Performance Metrics

All values are measured by scripts in this repo on 2026-11-24 — full methodology and raw numbers in [docs/metrics.md](docs/metrics.md).

| Metric | Value | Baseline |
|--------|-------|----------|
| **Gas per upload (batched)** | 51,477 gas — **−56%** | 118,065 gas (v1 contract) |
| **Cost per upload** | **$0.0011** (~919 uploads per $1) | $0.0025 (v1), Polygon PoS mainnet pricing |
| **End-to-end upload latency** | p50 **342 ms** / p95 570 ms | encrypt → pin → tx → indexed, local stack |
| **API latency at 100k files** | list p95 **51 ms**, search p95 101 ms | 32 concurrent clients, ~575–780 req/s |
| **Search with GIN indexes** | **95–179× faster** on selective queries | sequential scan, 100k rows |
| **Lighthouse performance** | **99** (LCP 0.8 s, CLS ≈ 0) | desktop, production build |

## 🔐 Security

Asgard is built for confidentiality, so its threat model is written down: [SECURITY.md](SECURITY.md) covers what is protected and from whom, the December 2026 security review (prompted by AI-driven attacks and the post-quantum push), the cryptography, and the known limits.

- **Vault keys:** a random keyring sealed under a passkey (WebAuthn PRF, origin-bound so phishing sites can't use it) or a 160-bit recovery code. The server stores it but can't open it, and no key is derived from a wallet signature.
- **Key directory:** public keys are published with a wallet signature and verified by every client before use, so a compromised server can't substitute its own keys.
- **Post-quantum:** file keys are wrapped with X-Wing (X25519 + ML-KEM-768) plus a static X25519 term that authenticates the sender.
- **Web hardening:** strict CSP, sandboxed same-origin IPFS gateway, rate limits, pending-upload quotas and cleanup.
- **Limits, stated plainly:** titles, tags and album names are stored in plaintext by the API; revoking a viewer can't take back photos they already opened; the on-chain sharing graph is public.

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md#reporting-a-vulnerability).

## System Architecture

<img src="docs/architecture.svg" alt="Asgard system architecture (HLD)" width="100%" />

Source: [docs/architecture.drawio](docs/architecture.drawio) — edit in draw.io, then `pnpm diagram` to regenerate the SVG.

## 🚀 Quickstart

Requires Docker and (for the scripts) Node 20+ with pnpm (`corepack enable`).

```sh
docker compose up --build -d     # chain, IPFS, Postgres, API, indexer, web — no keys needed
# then visit http://localhost:3000 → Open vault → Connect wallet → "Dev #1" → Unlock vault → create a passkey
```

Optional:

```sh
pnpm install
pnpm seed      # demo vault: 24 photos, albums, two-way sharing
pnpm e2e       # end-to-end test: auth, encrypt, upload, signed keys, index, search, grant, revoke
pnpm security  # attack checks: gateway XSS, CSP, rate limits (run last; it trips the rate limiter)
pnpm test      # contract tests (Hardhat)
pnpm bench     # re-measure every metric and regenerate docs/metrics.md
pnpm --filter @asgard/bench test:crypto      # crypto unit tests
pnpm --filter @asgard/bench recovery-codes   # recovery codes of the vaults the bench seeded (local only)
```

Seeded vaults are opened in the browser with their recovery code (the dev accounts don't have passkeys). The local stack binds to `127.0.0.1` only: it exposes Anvil's unlocked test accounts.

To run against Polygon Amoy + Pinata, deploy with `pnpm --filter @asgard/contracts deploy:amoy`, fill `.env` from `.env.example` (including `SIWE_DOMAIN`), then `docker compose -f docker-compose.yml -f compose.amoy.yml up --build`. Serve it over HTTPS: off the local chain the API requires secure cookies, and passkeys need a secure origin.

**Repository layout:** `apps/web` (React) · `apps/api` (Go API + indexer) · `packages/contracts` (Solidity) · `packages/shared` (ABI, types, crypto) · `bench` (e2e, seed, benchmarks, security checks) · `docs` · [`SECURITY.md`](SECURITY.md)

## 📚 Learn More About Web3

New to Web3? Master the technologies behind Asgard with these official resources:

**Core Technologies:** [Ethereum Official Docs](https://ethereum.org/en/developers/docs/) • [Polygon Documentation](https://docs.polygon.technology/) • [IPFS Protocol Docs](https://docs.ipfs.tech/) • [Pinata IPFS Gateway](https://docs.pinata.cloud/)

**Development Framework:** [Solidity Language Docs](https://docs.soliditylang.org/) • [Hardhat Development Environment](https://hardhat.org/hardhat-runner/docs/getting-started) • [viem](https://viem.sh/) • [wagmi](https://wagmi.sh/) • [Sign-In with Ethereum (EIP-4361)](https://eips.ethereum.org/EIPS/eip-4361)

**Foundational Reading:** [Bitcoin Whitepaper](https://bitcoin.org/bitcoin.pdf) • [Ethereum Whitepaper](https://ethereum.org/en/whitepaper/) • [IPFS Whitepaper](https://github.com/ipfs/papers/raw/master/ipfs-cap2pfs/ipfs-p2p-file-system.pdf) • [Polygon Architecture](https://docs.polygon.technology/docs/develop/ethereum-polygon/getting-started/)
