# Implementation Plan and Status

Project status reviewed on 26 December 2026. Test counts updated for the 27 December branch. See [the submission checklist](HACKATHON_REQUIREMENTS.md#4-submission-checklist) for remaining external checks.

## 1. Phase plan

| Phase | Goal | Acceptance criteria | Status | Evidence |
|---|---|---|---|---|
| **0. Research & scope** | Confirm the problem, the circuit rules, prior art and safety boundaries | Incident documented from primary sources; rules and rubric recorded; GO/NO-GO written | **DONE** | `docs/RESEARCH.md`, `HACKATHON_REQUIREMENTS.md`, `INCIDENT_ANALYSIS.md`, `COMPETITIVE_ANALYSIS.md` |
| **1. Risk core** | Pure deterministic policy engine | All aggregation, LTV, withdrawal, liquidation and rounding rules implemented with checked arithmetic; no floating point, no Soroban dependency | **DONE** | `crates/guard-core/src/lib.rs` |
| **2. Contracts** | Registry, lending pool, firewall | Three contracts with guard-only pool risk functions, admin/publisher/user auth, fail-closed oracle mapping, strict and attestable borrow, events, stats, TTL bumps | **DONE** | `crates/oracle-registry`, `crates/lending-pool`, `crates/oracle-firewall` |
| **3. Tests & evaluation** | Prove the controls and measure false positives on real data | 100+ test functions passing; property tests; real 3-venue daily data replayed through contracts; synthetic fault overlays; randomized stateful scenario with invariants after every step | **DONE** | 110 test functions / 25,410 cases; `evidence/testnet-review/test_report.json`, `evidence/dataset_eval.json`, `data/observations.json` |
| **4. Benchmarks** | Quantify host cost vs baseline | Baseline vs protected CPU/memory/fee estimates on the native host with caveats; micro sanity matrix | **DONE** | `evidence/benchmarks/local_bench.json` |
| **5. Testnet E2E** | Real deployment and incident replay on Stellar testnet | Fresh deploy; 32/32 expected-vs-actual checks; 126/126 assertions; protected vs baseline divergence proven by balances; bypass attempts rejected; liquidation executed | **DONE** | `evidence/testnet_e2e.json`, `evidence/manifest.json` |
| **6. Verifier & evidence lifetime** | One command re-checks live chain state; evidence survives a month | 141/141 checks passing; storage TTL extended to 60 days; raw RPC outcomes archived and hash-pinned; mainnet incident txs checked on Horizon | **DONE** | `evidence/verification_report.json`, `evidence/rpc_archive.json`, `evidence/ttl_extension.json`, `tools/verify-evidence.js` |
| **7. Documentation** | Make every claim checkable and every limit explicit | Research, requirements, incident, competitive, threat model, architecture, invariants, methodology, limitations, self-audit, integration, demo, security policy, final audit, README | **DONE** (this change set) | `docs/*.md`, `README.md`, `SECURITY.md` |
| **8. Judge-facing UI** | Communicate failure, assumption, intervention, difference and evidence in < 10 s | Zero-dependency static dashboard served by `node apps/web/server.js`; incident lab with 3 scenarios and protected/baseline toggle; invariants; historical incident; verification and live panels; integration; testnet disclosures; offline checks pass | **DONE** | `apps/web/**`, `scripts/check-web.js`, `scripts/check-readme.js`, `docs/DEMO.md` |
| **9. CI & final hostile audit** | Catch in-scope defects before submission; record findings honestly | CI workflows added; hostile audit with CONFIRMED / NOT REPRODUCED / NEEDS OWNER DECISION; confirmed defects fixed with regression checks | **DONE** (`ci` runs 50817212235 and 50818956743 on 2026-12-21 and 51030733883 on 2026-12-22 all green; `verify-evidence` run 50817361156 green 2026-12-21) | `.github/workflows/*.yml`, `docs/FINAL_AUDIT.md` |
| **9b. Re-audit & judge-facing visuals** | Re-test every claim, attack the demo/evidence path, and show the real dashboard | 9 further dashboard/server defects fixed with regressions; verifier re-run 141/141; real screenshots, incident-lab GIF and docs corrections added | **DONE** (`docs/RE_AUDIT.md`; `check-web.js` 71/71; `check-readme.js` 229/229; verifier 2026-12-22T18:46:39.563Z) | `apps/web/**`, `scripts/check-web.js`, `docs/assets/**`, `README.md` |
| **10. Submission** | Submit on DoraHacks before the deadline | Repository **public**; final verifier run passes; dashboard loads; optional video; submission form completed | Public links verified. Form status unconfirmed. | `HACKATHON_REQUIREMENTS.md` §4-5 |

## 2. Publication status

The [public repository](https://github.com/Agozie180/oracle-firewall), [Vercel dashboard](https://oracle-firewall.vercel.app/) and [YouTube demo](https://youtu.be/h2cJSEkttzU) are available. The [review report](../evidence/review/verification_report.json) records 141/141 live checks on 26 December. The earlier 229 README checks refer to the 22 December run. The 26 December review recorded 233.

## 3. Known risks to the submission

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Live verifier fails at submission time (RPC outage, evidence TTL) | Low | Judges cannot confirm claims live | Evidence archived + hash-pinned; re-run TTL extension if needed; verifier exits non-zero honestly rather than faking success |
| Judge reads "replay" as "the real pool was hacked again" or "the exploit was prevented" | Medium | Credibility loss | README, UI legend, `INCIDENT_ANALYSIS.md` and `LIMITATIONS.md` state it is a mechanism replay on our own contracts, not a fork, and not a prevention claim |
| Judge treats synthetic unsafe cases as real-world coverage | Medium | Overstated confidence | Every table labels synthetic vs real; `LIMITATIONS.md` §3 says scenarios were written by the same author |
| CI workflow fails on GitHub runs (e.g. replay test timeout on free runners) | Low (runs observed on 2026-12-21 and 2026-12-22 passed; the 2026-12-21 runs took 7 min 50 s, the 2026-12-22 run 1 min 49 s with cache) | Red check on repo | A failed run can be re-run from the Actions UI if a runner flakes; confirm the current HEAD is green before submitting |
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
- [x] 110 Rust test functions pass; 25,410 generated/replayed cases documented with real vs synthetic separation.
- [x] Live E2E run with real transactions proves the protected/baseline divergence and failure modes.
- [x] One verification command re-reads live chain state and passes 141/141.
- [x] Evidence lifetime extended to 60 days; raw outcomes archived and hash-pinned.
- [x] All required research, architecture, threat, invariant, methodology, limitation and audit documents exist.
- [x] Dashboard runs with one zero-dependency command and passes 71 offline checks.
- [x] Hostile final audit and re-audit performed; confirmed defects fixed; owner decisions recorded.
- [x] Real dashboard screenshots and incident-lab GIF added to the README; repo map and stale counts corrected.
- [x] Public repository, hosted dashboard and video available.
- [ ] Confirm the final submission details on DoraHacks and check CI for the submitted revision.
