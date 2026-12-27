# Contract and evidence review · 26 December 2026

Scope is the [public main revision](https://github.com/Agozie180/oracle-firewall/tree/269ba3384bef99fa6e92200851c2e6a83b24126b) and the corrections below. The exact DoraHacks form, snapshot and judging status are unverified. GitHub returned public visibility and [successful CI](https://github.com/Agozie180/oracle-firewall/actions/runs/51171173173). This supersedes the earlier visibility warnings and self-scores. [Rise In](https://www.risein.com/programs/stellar-hacks-full-orbit) lists December 14–29 and an open theme. The [rules page](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules) did not yield readable terms in this review. Treat the older rubric, cutoff time and eligibility checklist as dated notes.

## Research and design gate

**Verified facts.** [SLP-0006](https://github.com/stellar/stellar-protocol/blob/master/limits/slp-0006.md) links a borrow to inflated USTRY and documents containment. [BlockSec](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain) describes the thin market. [Blockaid](https://blockaid.io/blog/73-quarantined-how-blockaid-and-stellar-validators-contained-a-10m-price-manipulation-attack) describes subsequent response. Gross borrowing, estimated loss and assets frozen are different quantities. The [published TX1 trace table](https://github.com/DK27ss/YieldBlox-10M-PoC#readme) matches all four timestamp/raw-value pairs in tests/common/mod.rs. This verifies transcription only. The [mainnet archive checks](INCIDENT_ANALYSIS.md#mainnet-archive-checks) recovered transaction metadata including diagnostic events. Exact historical reserves, administrator settings, market depth and the deployed victim binary remain unverified. The three publishers, 70% LTV and loan sizes are experimental choices.

**Verified facts.** [SDF guidance](https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices) has a July 20, 2026 publication time in its HTML and recommends deviation controls, TWAPs, consensus and breakers. [Horizon](https://horizon.stellar.org/) reported protocol 30. [Storage documentation](https://developers.stellar.org/docs/build/guides/storage/choosing-the-right-storage) distinguishes persistent archival and restoration from temporary deletion. TTL extension alone does not demonstrate recovery. [Stellar's provider directory](https://developers.stellar.org/docs/data/oracles/oracle-providers) lists RedStone USTRY coverage. None of the demo keys establishes feed independence or live provider integration.

**Verified facts.** The inspected [Blend price loader](https://github.com/blend-capital/blend-contracts-v2/blob/0bf9b74d22affa230554c0422d29936011c61e75/pool/src/pool/pool.rs) uses SEP-40 decimals and lastprice, rejects nonpositive prices and ages over 24 hours. The [health calculation](https://github.com/blend-capital/blend-contracts-v2/blob/0bf9b74d22affa230554c0422d29936011c61e75/pool/src/pool/health_factor.rs) and [pool interface](https://github.com/blend-capital/blend-contracts-v2/blob/0bf9b74d22affa230554c0422d29936011c61e75/pool/src/contract.rs) differ from this single-position reference pool. [V2.1 migration tooling](https://github.com/BLNT-Protocol/blend-v2.1-migration) describes unchanged V2 contracts. These references cannot establish the oracle safeguards deployed by any particular pool today.

**Inference and decision.** A positive fresh jump can satisfy the inspected loader. A consumer with a trustworthy earlier observation can check that jump before settlement. GO for a bounded reference demonstration and local corrections. NO-GO for production, ecosystem uniqueness, faithful Blend replication or a historical dollars-saved claim. The useful combination is operation-specific authorization, checked decisions and observable settlements. The components have prior art. A SEP-40 price adapter alone lacks the pool's debt and operation context.

**Design assumptions.** Preserve the existing pool, authorization, admin pause and policy semantics. Check malformed identities at the oracle boundary. Permit an authenticated debt-free exit even when collateral eligibility is missing. Compare equal local fixtures using the same guarded code with and without a prior accepted price. Preserve testnet artifacts separately. Changes to governance, bootstrap rules, oracle selection or deployment require a separate decision.

## Findings and local corrections

| Finding | Impact and correction | How to verify |
|---|---|---|
| Repeated source IDs | The bundled registry stores unique IDs. A replacement adapter could return one ID three times and satisfy the count. The firewall now rejects zero and duplicate IDs before aggregation. Distinct IDs still do not prove independent data. | `repeated_source_does_not_make_quorum` and `zero_source_is_rejected` check rejection and uninitialized price state. |
| Debt-free direct deposits | The pool accepted a borrow-only token as a direct deposit. The old withdrawal path returned error 20 even with zero debt. The firewall now requires collateral eligibility only for indebted positions. Authentication, pause, position and amount checks still apply. | `debt_free_direct_deposit_can_exit_without_collateral_policy` checks the user's balance and remaining collateral. |
| Baseline interpretation | On testnet an operator authorized a 150,000 USDC transfer. That pool never consulted the price. The transfer demonstrates a difference in settlement paths. It cannot isolate the effect of the jump. | `matched_price_history_control` compares two local pools with 2,000,000 USDC each and identical firewall logic. Both reject at the honest price. After the jump only the pool without an accepted prior price pays out. The test checks balances and debt. |
| Artifact provenance | The old reference to `c5294bc` did not match two recorded WASM files. The manifest now pins `8011adf`. The build script and CI compare all three recorded binaries with that revision. A byte comparison alone cannot establish build reproducibility. | Run `node tools/check-source.js` with full Git history. |
| Evidence completeness | The verifier now rejects empty or duplicate submitted transaction sets and requires recorded Soroban charges to match Horizon fees. Classic trustline fees are checked for a positive Horizon charge only. | Run `node tools/verify-evidence.js` with `VERIFICATION_REPORT` set to a separate output path to retain the historical report. |

## What remains open

- A first observation can already be inflated. Small successive moves can also pass a step-based breaker. The two limitation tests preserve these counterexamples. A deployment needs an explicit bootstrap trust model and controls for cumulative drift.
- The demo uses controlled publishers and synthetic liquidity. Independent data sourcing, executable depth, a real lending integration and recovery after storage archival remain unverified.
- The recorded addresses and transactions describe the earlier contracts. A new deployment would need separate addresses, receipts, cost measurements and evidence.

## Verification on 26 December

The recorded deployment passed 141 of 141 live checks with the stricter verifier. The offline dashboard passed 71 checks and the README passed 233. The updated firewall built for `wasm32v1-none` in release mode. No historical WASM was replaced.

In this historical review, all 104 workspace tests passed with one test thread, including the 721-day market replay and 1,200-step seeded simulation. The historical test report retains its original count of 100.

### Evidence and reproduction

The [review index](../evidence/review/records.json) contains five outcomes from four native Soroban tests. The [raw log](../evidence/review/test_run.log) and [test report](../evidence/review/test_report.json) cover the entire workspace. The 25,410 case executions include 3,328 configured property cases, 5,020 replay cases, 1,200 seeded steps and 15,862 [dataset evaluations](../evidence/review/dataset_eval.json). These reuse inputs. The stateful breaker rejected 9 of 721 daily observations. The [live report](../evidence/review/verification_report.json) covers the historical deployment only.

Run `node tools/check-review.js` offline to compare the reports, records and file hashes. This detects drift relative to the saved index. It does not authenticate the author or rerun the tests.

To replace only the review records, run these commands from the repository root in PowerShell with the Rust workspace and evidence tooling installed. Stop if any command fails. Live verification requires public Stellar endpoints and may change as testnet data expires.

```powershell
$env:TEST_REPORT_DIR = 'evidence/review'
$env:VERIFICATION_REPORT = "$env:TEST_REPORT_DIR/verification_report.json"
cargo run --locked -p oracle-firewall --example dataset_eval
node scripts/run-tests-and-collect.js
node tools/verify-evidence.js
node tools/check-review.js --record
node tools/check-review.js
```
