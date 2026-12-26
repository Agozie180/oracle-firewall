# Self-Audit

> **Historical audit.** Counts, publication status and owner decisions below describe the audited revision. As of 26 December 2026, the [public repository](https://github.com/Agozie180/oracle-firewall), [Vercel dashboard](https://oracle-firewall.vercel.app/) and [YouTube demo](https://youtu.be/h2cJSEkttzU) are available. See the [current review](REVIEW.md) and [mainnet archive findings](INCIDENT_ANALYSIS.md#mainnet-archive-checks) for subsequent evidence.

This is an **internal, self-conducted review** of the four contracts and the evidence pipeline. It is not an external security audit and no formal verification was performed. Its purpose is to state clearly what was checked, what was found, and what is knowingly left open.

## 1. Scope and method

Reviewed by reading the source end to end and matching each claim in the docs to code and tests:

- `crates/guard-core/src/lib.rs` — pure risk logic.
- `crates/oracle-registry/src/lib.rs` — observation registry.
- `crates/lending-pool/src/lib.rs` — pool accounting and auth.
- `crates/oracle-firewall/src/lib.rs` and `src/clients.rs` — policy admin, aggregation, guards, events, stats.
- `tools/e2e-testnet.js`, `tools/archive-rpc-evidence.js`, `tools/extend-evidence-ttl.js`, `tools/build-manifest.js`, `tools/verify-evidence.js`, `scripts/*.js` — evidence production, long-lived evidence capture and verification.
- The committed evidence JSON files (spot-checked against the testnet source data at authoring time).

## 2. Controls checklist

| Area | Expected control | Where verified | Result |
|---|---|---|---|
| Initialisation | `initialize` can run once; second call fails | `flow::deployment_views_and_double_initialize`, testnet init txs | OK |
| Admin auth | `set_policy`, `set_oracle`, `set_paused` (firewall); `register_source`, `set_maintenance` (registry); `set_guard` (pool) require admin | `auth::admin_only_functions_require_the_admin_signature` | OK |
| Publisher auth | `publish` requires the publisher key registered for `source_id`; cannot write another source's slot | `auth::publishers_can_only_write_their_own_source_and_need_auth`, `policy::registry_validates_publish_inputs` | OK |
| User auth | firewall `deposit`/`withdraw`/`borrow`/`borrow_checked`/`quote_borrow` take `user.require_auth()`; `liquidate` takes `liquidator.require_auth()`; pool `deposit_collateral`/`repay` take user auth; pool `add_liquidity`/`remove_liquidity` take provider auth | `auth::user_funds_and_positions_require_owner_authorization`, testnet runs (nested auth works through firewall) | OK |
| Guard-only pool functions | `borrow`, `withdraw_collateral`, `liquidate` call `require_guard` = `guard.require_auth()` | `auth::direct_pool_guard_functions_cannot_be_called_without_guard_authorization`; testnet bypass attempts rejected | OK |
| Arithmetic | all value/debt/seize math uses checked ops; collateral floored, debt and seize ceiled; overflow → error | `unit.rs`, `properties.rs`, `adversarial.rs`, `policy::rounding_floors_collateral_and_ceils_debt`, `policy::overflow_and_absurd_values_fail_closed` | OK |
| Policy validation | `set_policy` rejects inconsistent bounds (`max_ltv <= liquidation_threshold <= 10,000`, bonus ≤ 5,000, source counts, decimals, staleness, etc.) | `policy::invalid_policy_configuration_is_rejected` | OK |
| Fail-closed oracle | registry contract error, maintenance, trap/panic, wrong return type, non-contract oracle address → rejection or abort, never a default price | `adversarial.rs` (4 tests), `policy::quorum_diagnostics_fresh_stale_missing`, testnet maintenance case | OK |
| Rejection side-effect freedom | policy rejections in `borrow_checked` only bump `Stats.rejected`/`last_reject_code` and emit the receipt; no balance, position, price state or `accepted`/`price_syncs` change | `flow::borrow_checked_records_rejection_without_moving_funds_and_then_accepts`, `policy`/`liquidation` rejection tests, randomized invariants | OK |
| Event accuracy | `accepted` only on accepted decisions; `pricesync` only from `sync_price`; `rejected` only from `borrow_checked`; `liq_ok` only from liquidate | `flow.rs`, `liquidation.rs`, decoded on-chain in `verify-evidence.js` | OK |
| Storage lifetime | instance storage TTL bumped on every state-changing entry point; persistent entries bumped on write; live evidence entries extended to 60 days via a permissionless `ExtendFootprintTTLOp` tx | `flow::storage_ttl_is_extended_by_operations`, `lifetime.storage_ttl` check in `verify-evidence.js` | OK |
| Reentrancy | Soroban executes one contract invocation at a time; the only external calls are to the SAC (standard token, no callbacks), registry (no calls back to firewall) and pool (guard-only, no callback). No cross-contract reentrancy path found | manual review of call graph | OK |
| Accounting | pool `balance == liquidity + sum(collateral) + ...`; `total_debt == sum(debt)`; token conservation; `remove_liquidity` can only withdraw unencumbered liquidity | randomized invariants (checked after every one of 1,200 steps), `liquidation_flow_bonus_math_and_pool_accounting` | OK |
| Liquidation bounds | only strictly underwater positions (`NotLiquidatable` otherwise); repay ≤ debt; seize ≤ collateral; seize computed by firewall | `liquidation::*`, testnet healthy-liquidation rejection (code 17) and real liquidation | OK |

## 3. Observations and accepted risks

| ID | Observation | Severity | Disposition |
|---|---|---|---|
| A-1 | One admin key controls registry, firewall, pool guard rotation and test SAC supply. No multisig, role separation or timelock is enforced on-chain. | High in production | Accepted limitation, documented (`THREAT_MODEL.md` §3, `LIMITATIONS.md` §1.5). Production needs separate roles, multisig and timelocks. |
| A-2 | Circuit breaker has no baseline for the first accepted price of an asset. | High if an asset is listed during manipulation | Accepted limitation with executable test (`incident.rs::limitation_first_observation_has_no_circuit_breaker`). Mitigation (not implemented): bootstrap policy / initial LTV ramp. |
| A-3 | Breaker limits only a single step (±25%); 26 steps of +20% pass and reach the incident price. | Medium | Accepted limitation with executable test; admin cap `max_total_debt_e7` and pause are manual backstops (tested). No TWAP or cumulative-drift limit in this version. |
| A-4 | `liquidity_depth_e7` is self-reported by the publisher. | Medium | Accepted limitation; no on-chain depth oracle. Policy floor still rejects low reported depth. |
| A-5 | Registry does not enforce monotonic timestamps; a publisher can replace its observation with an older timestamp. | Low | By design: the consumer owns freshness checks; stale/future observations are rejected at use (`FutureTimestamp` fails the whole call; stale ones are dropped). |
| A-6 | Host-level panic or contract trap in the oracle path aborts the transaction instead of returning `Decision { accepted: false }`. | Low | By design (fail-closed, no funds move). Documented; `adversarial.rs::trapping_oracle_fails_closed` asserts no state change. |
| A-7 | `borrow_checked` mutates `Stats.rejected` / `last_reject_code` and emits an event on policy rejection; a strict `borrow` reverts with no receipt. | Informational | Intended "attestable" vs "strict" split; documented in `ARCHITECTURE.md`. Rejection receipts can be spammed only by paying fees. |
| A-8 | Pool `deposit_collateral` and `repay` are not guard-gated. | Informational | Safe direction: they only add collateral or reduce debt; `repay` caps `paid` at outstanding debt and transfers only `paid`. |
| A-9 | `sync_price` is permissionless and advances the circuit-breaker baseline when a valid price exists. | Low | By design so anyone can refresh; it runs the full oracle policy before accepting. |
| A-10 | Contracts use deprecated `env.events().publish` (SDK 30.1.0) rather than `#[contractevent]`. | Informational | Works and is decoded/verified on-chain; a code-style debt noted in source headers. |
| A-11 | Testnet E2E uses `max_staleness_secs = 300` and our own test SACs, not 60 s and real assets. | Informational | Documented in the evidence and README; 60 s boundary covered by tests. |
| A-12 | Testnet keypairs are stored unencrypted in `testnet-keys/keys.json`. | Low (testnet only) | Directory is gitignored and never committed; keys have no mainnet value. |
| A-13 | Testnet RPC prunes history (~120,960 ledgers, ~7 days); storage entries eventually expire; Horizon testnet does not expose Soroban events/return values (`resultMetaXdr`). | Medium for reproducibility | Mitigated for ≥30 days: `tools/extend-evidence-ttl.js` extended the 20 live entries the verifier reads to 60 days and the verifier fails below 30 days remaining (re-run the extension to renew; it is permissionless); `tools/verify-evidence.js` accepts RPC `NOT_FOUND` only when the tx ledger is below live `oldestLedger` and Horizon testnet confirms status/ledger/fee; outcomes after pruning decode from `evidence/rpc_archive.json` (SHA-256 pinned in the manifest, envelope/result XDR checked byte-for-byte against live Horizon). After pruning, archived `resultMetaXdr` is trusted via the manifest hash, not an independent archival RPC. Not permanent; full E2E can be re-run to refresh. |
| A-14 | Incident transactions' role is an attribution; trace values come from a third-party postmortem; loss figures are quoted. | Informational | Disclosed in the manifest and `LIMITATIONS.md` §4.1; the verifier checks on-chain transaction facts only. |
| A-15 | Verifier depends on the same public RPC/Horizon endpoints as the run. | Low | Mitigated by querying two independent services (RPC and Horizon) and decoding raw return values/events itself. Not a substitute for a third-party indexer. After RPC pruning, events/return values rest on the hash-pinned archive plus Horizon-anchored envelope/result XDR. |
| A-16 | `verify-evidence.js` checks a fixed manifest; it does not re-run the e2e or prove that `test_report.json` came from the current source tree. | Informational | The manifest records the source commit and WASM hashes, and the verifier re-hashes the WASM against the chain. Test coverage provenance is by reproducible command (`scripts/run-tests-and-collect.js`). |

## 4. Evidence-pipeline review

- `tools/build-manifest.js` refuses to build from a failed/partial e2e run (`all_assertions_passed`, `fatal_error`, `failures`, self-verification matches), re-derives the liquidation seize amount from `guard-core`'s ceiling formulas and checks **every** balance snapshot against the documented flow before writing the manifest. A mismatch exits non-zero.
- `tools/verify-evidence.js` contains no expected transaction outcomes hard-coded as "pass": every status, ledger, fee, return value, event, balance, stats field, liquidity value, WASM hash and historical transaction field is read live or from the hash-pinned raw RPC archive and compared with the manifest; of the outcome data, only decoded `resultMetaXdr` (events/return values) comes from `evidence/rpc_archive.json`, whose envelope/result XDR are checked live against Horizon and whose raw responses are compared with live RPC while retained. A failure exits 1. It also re-hashes the evidence files against the manifest (including `rpc_archive.json` and `ttl_extension.json`) so that editing evidence without regenerating invalidates verification.
- `tools/archive-rpc-evidence.js` captures raw testnet RPC `getTransaction` responses for the 10 key transactions, validates status/envelope hash/`resultMetaXdr` round-trip/events before writing, and exits non-zero without overwriting if any tx is missing or pruned. `tools/extend-evidence-ttl.js` builds and simulates an `ExtendFootprintTTLOp` for the 20 live ledger entries the verifier reads (dry-run mode available), submits it from the testnet admin key, and records before/after TTL per entry plus Horizon/RPC confirmation; it changes no contract state or balances.
- `tools/e2e-testnet.js` records `simulation_failed` outcomes for expected strict reverts (no tx hash is invented), records `send_failed` if a submission is rejected, and fails the run if a call that must be rejected succeeds. All recorded tx hashes are re-fetched via `getTransaction` at the end of the run.

## 5. Recommendations before any production use

1. Separate admin roles (registry admin, firewall policy admin, pool admin) with multisig and timelocks on `set_policy`, `set_oracle`, `set_guard` and `set_paused`.
2. Add a bootstrap/listing policy (initial LTV ramp, minimum observation history, admin-seeded reference price from a second independent source).
3. Add cumulative-drift and time-window controls (TWAP comparison, multi-step movement limits, automatic pause on aggregate deviation) on top of the single-step breaker.
4. Use independently verified liquidity/depth data rather than self-reported depth.
5. Replace the permissioned test registry with a production oracle integration (e.g. multiple independent feeds) and keep the firewall policy layer.
6. Commission an external audit and formal verification of `guard-core` arithmetic and the firewall's state transitions.
7. Publish an operational runbook for pausing, policy changes and incident response.
