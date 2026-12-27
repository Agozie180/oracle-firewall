# Follow-up review, 26 December 2026

Base revision `1872fbb`. The recorded deployment, the local working tree and the isolated testnet deployment are separate. The original WASM files match the artifacts at `8011adf940e0b7a46ff4114ae87870861b683a6d`. Matching files alone does not prove reproducible compilation.

## Findings

| Status | Severity | Evidence and consequence |
|---|---|---|
| CONFIRMED, fixed in source | Medium | [Firewall liquidation](../crates/oracle-firewall/src/lib.rs#L682) rounded successive conversions upward. In [the one-unit regression](../crates/oracle-firewall/tests/liquidation.rs#L14) the original payout was 20 raw units against a limit of 10. The revised payout is 10. The absolute difference was tiny in this fixture. No aggregate loss is inferred. |
| CONFIRMED | High if deployed without a trusted initial price | [Incident tests](../crates/oracle-firewall/tests/incident.rs) reproduce both first-observation acceptance and sustained gradual inflation. The step limit depends on accepted history. It cannot establish a fair market price or independent publisher ownership. |
| NOT REPRODUCED | High if present | [Authorization tests](../crates/oracle-firewall/tests/auth.rs) rejected direct guarded operations without guard authorization. The [pool](../crates/lending-pool/src/lib.rs#L517) enforces this independently of the UI. The tested cases cannot establish universal resistance to bypass. |
| NOT REPRODUCED | High if present | [Oracle tests](../crates/oracle-firewall/tests/adversarial.rs) cover traps, invalid returns and source identity. [Flow](../crates/oracle-firewall/tests/flow.rs), [policy](../crates/oracle-firewall/tests/policy.rs) and [liquidation](../crates/oracle-firewall/tests/liquidation.rs) cover valid settlement, healthy-position rejection, stale prices, pause and direct repayment. |
| NEEDS OWNER DECISION | High for real funds | [Pool admin](../crates/lending-pool/src/lib.rs#L98) can change the guard. Firewall admins can change the oracle and policies. Decide who controls those permissions, how to establish an initial price and how to recover from sustained oracle failure. Failing closed can delay liquidations while debt remains outstanding. |

The new calculation uses one division after scaling by both token precisions. A zero payout fails before transfer. Debt valuation still rounds upward. The legacy guard-core helpers remain for historical comparisons. The original deployment paid 171.6943122 XLM in the demo. The revised calculation gives 171.6943121 XLM.

## Reproduction and measurements

- Run `cargo test --locked --workspace -- --test-threads=1`. In this historical build, all 105 tests passed, including both replay suites. The README checker passed 233 checks. The incident suite includes the matched local control. At the honest price both pools refused 150,000 USDC. After the jump the pool with prior history paid zero and the other paid 150,000. The testnet baseline uses operator authorization. It is a different comparison.
- `node tools/check-history.js` matched results, fees and close times for both [historical transactions](INCIDENT_ANALYSIS.md) at ledgers 61340384 and 61340408. Missing historical pool state prevents an exact victim-pool reconstruction. Mainnet access was read-only.
- `node tools/verify-evidence.js` passed 141/141 checks on the published evidence. `node tools/check-review.js` matched the archived logs and hashes. `node scripts/check-web.js` passed 71 checks including HTTP responses and a simulated refresh. The hosted root, health, report and live routes returned HTTP 200. Visual and wallet interaction were outside this check.
- Set `TEST_REPORT_DIR=target/audit` for separate results. Run `cargo run --locked -p oracle-firewall --example dataset_eval` and repeat with `local_bench`. The dataset result matched the archived JSON across 721 complete days, 2,163 expected acceptances, 721 boundary rejections and 11,536 synthetic unsafe cases. The benchmark accepted 10/10 legitimate scenarios and rejected 17/17 unsafe scenarios with expected codes. Borrow instructions increased from 758,835 to 1,711,979 (2.26x). These are host estimates.
- Build each of `oracle-registry`, `lending-pool` and `oracle-firewall` using `cargo rustc --locked -p PACKAGE --target wasm32v1-none --release --crate-type cdylib`. Run `node tools/e2e-testnet.js --fresh-build` for isolated testnet evidence under `target/audit/fresh`. The default command uses archived artifacts.

## Submission and differentiation

[Rise In](https://www.risein.com/programs/stellar-hacks-full-orbit) lists December 14â€“29 and an open theme. The repository supplies source, run instructions, a dashboard link and testnet receipts. The [DoraHacks rules](https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules) could not be independently retrieved in this review. Exact cutoff, judging weights, eligibility and submitted links remain unverified.

The [September 2026 Stellar Pro results](https://www.risein.com/blog/stellar-pro-hackathon-153-builders-85-projects-and-a-path-to-enterprise) identify Pera Wallet and Pacta as track winners. Pacta also enforces financial terms before payment. Here the specific demonstration is a price-dependent lending decision with observable balances. [Reflector](https://github.com/reflector-network/reflector-contract) supplies oracle data and [Stellar Unified Price Oracle](https://github.com/Stellar-Unified-Price-Oracle/Stellar-Unified-Price-Oracle-Aggregator-API-Contract) describes multi-source filtering. Median aggregation alone is weak differentiation. The guarded settlement path and controlled comparison are stronger. This repository demonstrates a project registry and sample pool. A live external feed and an independent lending protocol integration remain unproven.
## Isolated testnet receipts

Finished 2026-12-26 18:26:05 UTC. The runner matched 112/112 submitted transaction statuses against RPC, passed 125/125 assertions and 33/33 expected outcomes, and observed one additional healthy-position rejection in simulation. The two failed transactions below are expected. The fresh firewall was `CCHBT5D7UPCWGW3GHWBKEI4JZLBPNX5NGGPVBXD5HWEI3NISGDXKNILL`. Its WASM SHA-256 matched the final rebuild at `6f37348d20274bd2d12e571992ef6d737fc8ab5626845eaa9178f4104739ddd5`.

Six receipts were separately read from testnet RPC. Successful checked calls can record a refusal without transferring funds. The first call has a misleading historical label containing `with_inflated`. It precedes publication of the spike.

| Ledger | Result | Transaction hash |
|---|---|---|
| 6457117 | Honest price, LTV refusal 15 | `98a4c6b2dcce1d547d5ba49be6fa78f113701337d52224a7a918e92e21fd5232` |
| 6457124 | Spike, breaker refusal 12 | `eea88a678e72682205c87b5645fd82ce3e6f10ec49a77947f7778f7df3e8cea1` |
| 6457136 | Operator baseline succeeded | `f918770b3cb2ad8d98bb7a99bed3b4ac247456c7da32839c99c0ee036691bc83` |
| 6457148 | Liquidation accepted, 1,716,943,121 raw units | `bd21e6b95781647d9e76fd14deaac9aed3e9fbf83f8c4ad904b90fc9dfc78b03` |
| 6457172 | Direct borrow failed | `b1fe8bbd47655e3d14e88e1635a8e34ef53bbbc0e12e33e6412db220089628ca` |
| 6457173 | Direct withdrawal failed | `727f27571fc512854259c48496d0dc759cef8ded02952b555718d13d7860af7a` |

The fresh balance snapshots show zero paid on the protected spike request and 150,000 USDC paid by the operator baseline. Final pool balances were 299,907.34564 and 50,000 USDC respectively. The liquidator's raw XLM balance increased from 100,000,000,000 to 101,716,943,121. The runner's original command field omitted the fresh-build flag. Subsequent runs record it explicitly.

**Assessment.** Credible prototype for a bounded settlement decision. Production use would require a trusted initial price, independent data and liquidity sources, governed admin rights, an outage plan and validation inside a real lending integration. The submitted dashboard remains tied to the original deployment.
