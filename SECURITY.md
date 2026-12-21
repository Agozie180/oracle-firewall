# Security Policy

Oracle Firewall is a **testnet research prototype and hackathon submission**. It has not been externally audited, formally verified, or deployed to mainnet. See [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) for the security boundary and [`docs/AUDIT.md`](docs/AUDIT.md) for the internal self-audit.

## Supported scope

| Scope | Status |
|---|---|
| Source in this repository (`crates/`, `tools/`, `apps/`) | In scope for reports |
| Stellar **testnet** contracts listed in `evidence/manifest.json` | In scope; testnet assets have no real value |
| Mainnet, third-party protocols, real funds | **Out of scope** - this project has no mainnet deployment and does not target third-party protocols |
| Third-party services (Stellar RPC, Horizon, GitHub, explorers) | Out of scope; report to the operator |

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Use GitHub's private vulnerability reporting on this repository (**Security -> Report a vulnerability**) or contact the maintainer through the GitHub profile that owns the repository. Include:

- the affected file, contract entry point or evidence claim;
- a minimal reproduction (test, transaction simulation or script);
- impact and any preconditions;
- whether the issue affects the contracts, the evidence tooling, the verifier, or the demo server.

This is a single-maintainer hackathon project, so no response-time SLA is offered. Good-faith reports that follow this policy will be acknowledged in the repository's audit notes.

## What counts as a security issue here

- A path by which a borrow, collateral withdrawal or liquidation can move pool funds without passing the firewall's oracle, LTV, threshold or exposure checks.
- A way to make the firewall accept a price that violates its documented policy, or to make a rejected call change balances, positions or accepted-price state.
- An authorisation bypass (publisher writing another source's slot, non-admin calling admin entry points, a non-guard calling guard-only pool functions).
- Arithmetic that overflows, wraps, or rounds in the user's favour on collateral/debt valuation or liquidation seize amounts.
- A way to make `node tools/verify-evidence.js` report success when a claim is false, or to make the demo UI show recorded data as live (or live data as recorded).

## Known and accepted limitations (not vulnerabilities)

These are documented, tested and accepted for this version; reports about them are still welcome but are not treated as new findings:

- the first accepted price of an asset has no circuit-breaker baseline;
- gradual inflation in steps below the 25% breaker passes (`docs/LIMITATIONS.md` §1.2);
- a colluding or compromised quorum of publishers is not detected from prices alone;
- `liquidity_depth_e7` is self-reported by publishers;
- administration is a single key with no multisig or timelock;
- the demo server is intended to be bound to `127.0.0.1`; it has no user accounts, rate limiting or TLS;
- the testnet keypairs in `testnet-keys/` are unencrypted testnet-only keys and are gitignored.

## Secrets

Never commit private keys, seed phrases, `.env` files or `testnet-keys/`. The repository's `.gitignore` excludes them and `.env.example` contains only non-secret server settings. If a secret is committed, rotate it first, then open a private report.

## Safe harbour

This is a testnet-only prototype. Do not test against third-party protocols, real user funds, or mainnet. Do not attempt to manipulate real markets. Only interact with the contracts and accounts listed in `evidence/manifest.json`.
