# Implementation Plan and Status

Status as of **2026-12-21**. Deadline: **2026-12-29 20:00 UTC** (Stellar Hacks: Full Orbit, DoraHacks). Claim labels follow [`RESEARCH.md`](RESEARCH.md).

## 1. Phase plan

| Phase | Goal | Acceptance criteria | Status | Evidence |
|---|---|---|---|---|
| **0. Research & scope** | Confirm the problem, the circuit rules, prior art and safety boundaries | Incident documented from primary sources; rules and rubric recorded; GO/NO-GO written | **DONE** | `docs/RESEARCH.md`, `HACKATHON_REQUIREMENTS.md`, `INCIDENT_ANALYSIS.md`, `COMPETITIVE_ANALYSIS.md` |
| **1. Risk core** | Pure deterministic policy engine | All aggregation, LTV, withdrawal, liquidation and rounding rules implemented with checked arithmetic; no floating point, no Soroban dependency | **DONE** | `crates/guard-core/src/lib.rs` |
| **2. Contracts** | Registry, lending pool, firewall | Three contracts with guard-only pool risk functions, admin/publisher/user auth, fail-closed oracle mapping, strict and attestable borrow, events, stats, TTL bumps | **DONE** | `crates/oracle-registry`, `crates/lending-pool`, `crates/oracle-firewall` |
| **3. Tests & evaluation** | Prove the controls and measure false positives on real data | 100+ test functions passing; property tests; real 3-venue daily data replayed through contracts; synthetic fault overlays; randomized stateful scenario with invariants after every step | **DONE** | 100 test functions / 25,410 cases; `evidence/test_report.json`, `evidence/dataset_eval.json`, `data/observations.json` |
| **4. Benchmarks** | Quantify host cost vs baseline | Baseline vs protected CPU/memory/fee estimates on the native host with caveats; micro sanity matrix | **DONE** | `evidence/benchmarks/local_bench.json` |
| **5. Testnet E2E** | Real deployment and incident replay on Stellar testnet | Fresh deploy; 32/32 expected-vs-actual checks; 125/125 assertions; protected vs baseline divergence proven by balances; bypass attempts rejected; liquidation executed | **DONE** | `evidence/testnet_e2e.json`, `evidence/manifest.json` |
| **6. Verifier & evidence lifetime** | One command re-checks live chain state; evidence survives a month | 141/141 checks passing; storage TTL extended to 60 days; raw RPC outcomes archived and hash-pinned; mainnet incident txs checked on Horizon | **DONE** | `evidence/verification_report.json`, `evidence/rpc_archive.json`, `evidence/ttl_extension.json`, `tools/verify-evidence.js` |
| **7. Documentation** | Make every claim checkable and every limit explicit | Research, requirements, incident, competitive, threat model, architecture, invariants, methodology, limitations, self-audit, integration, demo, security policy, final audit, README | **DONE** (this change set) | `docs/*.md`, `README.md`, `SECURITY.md` |
| **8. Judge-facing UI** | Communicate failure, assumption, intervention, difference and evidence in < 10 s | Zero-dependency static dashboard served by `node apps/web/server.js`; incident lab with 3 scenarios and protected/baseline toggle; invariants; historical incident; verification and live panels; integration; limitations; offline checks pass | **DONE** | `apps/web/**`, `scripts/check-web.js`, `scripts/check-readme.js`, `docs/DEMO.md` |
| **9. CI & final hostile audit** | Catch in-scope defects before submission; record findings honestly | CI workflows added; hostile audit with CONFIRMED / NOT REPRODUCED / NEEDS OWNER DECISION; confirmed defects fixed with regression checks | **DONE** (`ci` run 50817212235 and `verify-evidence` run 50817361156 both green on GitHub, 2026-12-21) | `.github/workflows/*.yml`, `docs/FINAL_AUDIT.md` |
| **10. Submission** | Submit on DoraHacks before the deadline | Repository **public**; final verifier run passes; dashboard loads; optional video; submission form completed | **BLOCKED on owner decision OD-1** | `HACKATHON_REQUIREMENTS.md` §4-5 |

## 2. Remaining work before the deadline

| # | Item | Owner | Blocking? | Notes |
|---|---|---|---|---|
| 1 | Make the repository **public** (rules require it) or accept ineligibility | Owner | **YES** | Earlier instruction says keep private; no visibility change without explicit approval. Command in `HACKATHON_REQUIREMENTS.md` §4. |
| 2 | ~~Push the final commit to `main` and confirm the GitHub Actions `ci` workflow is green~~ | Maintainer | Done | `ci` run 50817212235 passed all three jobs on 2026-12-21; `verify-evidence` run 50817361156 passed 141/141 live checks from GitHub's runner. Re-check on the final commit if any further commit is pushed. |
| 3 | Re-run `node tools/verify-evidence.js` within 24 h of submission | Maintainer | No (unless it fails) | Evidence TTL is 60 days from 2026-12-21; verifier requires >= 30 days remaining. |
| 4 | Optional: record a 2-4 minute demo video | Owner | No | Script in `docs/DEMO.md`. |
| 5 | Optional: host the dashboard at a public URL | Owner | No | If hosted, put a rate-limited reverse proxy in front; do not expose `/api/live?refresh=1` directly to abuse. |

## 3. Known risks to the submission

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Owner keeps repository private | Medium | **Ineligible** per rules | Decision requested; rules and options documented |
| Live verifier fails at submission time (RPC outage, evidence TTL) | Low | Judges cannot confirm claims live | Evidence archived + hash-pinned; re-run TTL extension if needed; verifier exits non-zero honestly rather than faking success |
| Judge reads "replay" as "the real pool was hacked again" or "the exploit was prevented" | Medium | Credibility loss | README, UI legend, `INCIDENT_ANALYSIS.md` and `LIMITATIONS.md` state it is a mechanism replay on our own contracts, not a fork, and not a prevention claim |
| Judge treats synthetic unsafe cases as real-world coverage | Medium | Overstated confidence | Every table labels synthetic vs real; `LIMITATIONS.md` §3 says scenarios were written by the same author |
| CI workflow fails on GitHub runs (e.g. replay test timeout on free runners) | Low (first run passed 2026-12-21 in 7 min 50 s) | Red check on repo | Rust job completed in ~7.5 min on a free runner; re-run failed jobs in the Actions UI if a runner flakes |
| Dashboard live panel fails without network | Medium | Live panel shows an error | Honest error state; recorded evidence still renders from `/api/report`; `LIVE_CHECKS=0` for offline mode |
| Evidence RPC retention passes (~2026-12-27) before judging | High (expected) | Events/return values come from archive | Archive hash-pinned; envelope/result XDR checked live against Horizon; documented in README and `LIMITATIONS.md` |
| Production misuse of an unaudited prototype | Low | User loss | Not production-ready everywhere; `SECURITY.md`; no mainnet deployment |

## 4. Post-hackathon roadmap (not in scope now)

1. External audit and formal verification of `guard-core` arithmetic and firewall state transitions.
2. TWAP and cumulative-drift limits; bootstrap/listing policy for new assets.
3. Independent liquidity-depth source.
4. Multisig, role separation, timelocks; emergency pause runbook.
5. Blend-compatible oracle adapter (SEP-40 and Chainlink `data_id` inputs) and integration with a real pool created with the adapter as its immutable oracle.
6. Monitoring on `fw,rejected` / `fw,accepted` events; incident runbook.
7. Mainnet deployment only after the above.

## 5. Definition of done for this submission

- [x] Contracts compile to WASM and are deployed on Stellar testnet with public IDs.
- [x] 100 Rust test functions pass; 25,410 generated/replayed cases documented with real vs synthetic separation.
- [x] Live E2E run with real transactions proves the protected/baseline divergence and failure modes.
- [x] One verification command re-reads live chain state and passes 141/141.
- [x] Evidence lifetime extended to 60 days; raw outcomes archived and hash-pinned.
- [x] All required research, architecture, threat, invariant, methodology, limitation and audit documents exist.
- [x] Dashboard runs with one zero-dependency command and passes 42 offline checks.
- [x] Hostile final audit performed; confirmed defects fixed; owner decisions recorded.
- [ ] Repository public - **owner decision pending**.
- [ ] Final commit pushed and CI observed green.
- [ ] DoraHacks submission completed before 2026-12-29 20:00 UTC.
