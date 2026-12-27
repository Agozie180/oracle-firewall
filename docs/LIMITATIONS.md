# Limitations

Sections 1.1, 1.2 and 1.5 describe the 22 December deployment and the default configuration with review disabled. The dashboard reports that deployment.

## Optional controls on the isolated deployment

The [27 December receipts](../evidence/testnet-review/review.json) show enrollment on the new firewall and protected pool, a USDC reference and two rejected single-signer changes. Enrollment came **after** the [base run](../evidence/testnet-review/testnet_e2e.json). The receipts do not show a full multi-asset loan with review enabled. Both test keys were held by one operator.

- [Local tests](../crates/oracle-firewall/tests/review.rs) cover the first observation, cumulative movement, expiry and borrowing with both references. With firewall review enabled, the policy band applies against a fixed reference as well as the last accepted price. Syncing cannot move the reference. An otherwise valid quote outside the band fails with code 12. A missing or expired reference returns 108 and can block liquidation.
- [Enrollment](INTEGRATION.md) is permanent and separate for each contract. The firewall requires both signatures for references, policy changes, oracle rotation and unpausing. The admin can pause alone. Pool enrollment adds the second signature to guard changes. Registry administration remains separate. The contracts cannot establish the independence of signers or prices. Renewing at a biased price can shift the band. Losing a signer can prevent renewal.
- The separate [Blend testnet vault](../evidence/testnet-review/blend.json) covers its own position only. Reflector diagnostics used adjusted thresholds for age, movement and minimum pool cash. Pool cash cannot establish market depth. The original registry still relies on publisher reports.

## 1. Security limitations of the mechanism

### 1.1 First observation has no circuit breaker

The circuit breaker compares an accepted price with the **last accepted price** of that asset. An asset that has never been synced has no baseline. If the first price ever accepted for an asset is manipulated (and passes the depth floor, spread and deviation checks), it is accepted and becomes the new baseline.

Evidence: `crates/oracle-firewall/tests/incident.rs::limitation_first_observation_has_no_circuit_breaker` — with no prior USTRY price, an all-source inflated first observation ($106.7372830) is accepted and a 150,000 USDC borrow against 100,000 USTRY succeeds.

The optional reference limits the first reading only if the signers supply a trustworthy anchor.

### 1.2 Gradual inflation passes the single-step breaker

The breaker bounds one accepted step to ±25%, not cumulative drift. An attacker who can keep all sources printing prices that move less than 25% per accepted sync walks the price up without tripping it.

Evidence: `tests/incident.rs::limitation_sustained_gradual_inflation_passes_step_circuit_breaker` — 26 steps of +20% (26 permissionless `sync_price` calls plus the initial sync = 27 price syncs) take USTRY from $1.0574237 to 1,210,490,409 e7 (≥ the incident's $106.7372830), after which the 150,000 USDC borrow is accepted with `rejected = 0`. The pool-wide `max_total_debt_e7` cap is an independent admin-controlled backstop (the same test lowers it to $100,000 and the next borrow fails with code 16 `ExposureExceeded`), and the admin can pause the firewall, but neither is triggered automatically by price drift.

With review disabled there is no cumulative bound. Neither mode implements a time-weighted average price or automatic pause.

### 1.3 A colluding or compromised oracle quorum is not detected from prices alone

With `min_sources = 3`, a single compromised source is outvoted by the median and/or rejected by the 5% deviation and spread caps (`single_compromised_source_is_rejected_by_median_deviation_and_spread`; dataset scenarios `single_source_pump_2x/10x/100x`, `single_source_dump_1000x`, `mis_scaled_source_decimals_0` all reject with code 11). If **all** sources agree on a manipulated price, only the circuit breaker and the reported-depth floor stand in the way; if the bad print is within 25% of the last accepted price, nothing does. With `min_sources = 1` (allowed by `validate_policy`) there is no outlier protection at all.

### 1.4 Liquidity depth is self-reported

`liquidity_depth_e7` is supplied by each publisher and stored by the registry. The firewall compares it with the policy floor but has no independent on-chain measurement of order-book depth. A compromised publisher can claim deep liquidity for a thin market. The registry is a permissioned 3-source testbed (operated by our publisher keys), **not** Reflector, does not ingest SDEX order books and does not reproduce the incident oracle implementation.

### 1.5 Administration is a single key with no timelock

In the original deployment one admin key is registry admin, firewall admin, pool admin and issuer of the three test SACs. A compromised admin key can change policies, rotate the oracle, pause/unpause, and (through the pool's `set_guard`) redirect the guard. That deployment does not enforce role separation, multisig or timelocks. The registry also intentionally does not enforce monotonic timestamps; a publisher can overwrite its own observation with an older one, which the firewall then rejects as stale at use time.

### 1.6 Not audited, not formally verified, narrow economic model

- No external audit, no formal verification. Confidence rests on unit/property/integration/replay tests and the live testnet run.
- One collateral asset and one borrow asset per position (`PositionAssetMismatch` otherwise). No interest accrual, no bad-debt socialisation, no multi-asset portfolios, no cross-asset correlation limits, no borrow/supply caps per user beyond `max_total_debt_e7`.
- `sync_price` is permissionless. It only accepts prices that pass every oracle policy check, but anyone can pay to advance the breaker baseline when a valid price is available.
- Panicking oracle/registry calls are fail-closed (the transaction aborts; no funds move) rather than returning a `Decision`; well-formed contract errors map to codes 103/104 (`tests/adversarial.rs`).

## 2. False positives: the breaker blocks some genuine moves

There is **no zero-false-positive claim**. The 25% single-step breaker rejects genuine moves larger than 25% between consecutive accepted prices. Measured on real daily XLM closes (one sync per day, 721 complete days):

- 9 of 721 days were rejected with `CircuitBreaker` (12): **false-positive rate 0.01248 (1.25%)** — 2025-01-01 through 2025-01-08 (after the turn-of-year move; the last accepted price stayed at the 2024-12-31 value of 0.3320220) and 2026-05-29. Details are in `evidence/dataset_eval.json` → `real_snapshot_checks.stateful_daily_chain.rejected_days`.
- With a fresh price state (no memory of the prior day), all 721 daily snapshots are accepted; the false positive is a cost of the stateful breaker at daily cadence. Intraday syncing compares smaller steps, so the parameter trade-off differs, but a real >25% move within one sync interval will always be rejected until the admin raises `max_price_change_bps` or the price converges through accepted steps.
- On the tested legit operations: 2,163/2,163 accepted (borrows at 60% and at the exact 70% boundary, withdrawals to the exact 80% threshold), the 721 one-unit-past-boundary withdrawals rejected with the policy code 15, and 10/10 micro-scenario borrows accepted. These are the tested cases only; real acceptance in production depends on the chosen staleness window, source availability and volatility.

The testnet policy uses a 300 s staleness window (production default in tests: 60 s). A genuine 24% XLM drop (inside the 25% breaker) was accepted on testnet and the position was liquidated.

## 3. Unsafe rejection is measured only on constructed cases

11,536 of 11,536 synthetic unsafe operations (16 scenarios × 721 real days) were rejected with the expected error code, and 17/17 unsafe micro-scenarios were rejected. This shows the controls fire as designed on those fault classes; it is not a statement that all possible manipulations are covered (see 1.1–1.4), and the scenarios were written by the same author as the code.

## 4. Evidence and measurement limitations

### 4.1 Historical incident

- **Exact pool state remains unverified.** The [mainnet archive checks](INCIDENT_ANALYSIS.md#mainnet-archive-checks) confirmed the incident records and some changed entries. The [later scan](../evidence/testnet-review/history.json) recovered 8 of 22 and 9 of 26 required contract entries. The simulation uses synthetic positions and the project’s own contracts.
- **Transaction attribution.** The two mainnet transactions `ae721cac…a31ff` (ledger 61,340,384, 00:22:09Z) and `3e81a3f7…d4657` (ledger 61,340,408, 00:24:27Z) are verified on Horizon mainnet as successful `invoke_host_function` calls from the incident source account in the incident window. The public postmortems do not print these hashes; calling them "the exploit borrows" is an attribution from the public timeline, not a claim from the postmortem text.
- **Trace provenance.** The four Reflector raw 14-decimal USTRY prices and timestamps come from a third-party case study (0xdefence, commit `ef5e332b…`), which cites `DK27ss/YieldBlox-10M-PoC`. They were not independently decoded from mainnet ledger meta by this project. Loss figures (~61.25M XLM, ~1.0M USDC, >$10M) are quoted from BlockSec / Olympix / 0xdefence and not re-measured. Small differences in published loss estimates exist between sources (e.g. $10.2M vs $10.86M vs "$10M+").
- **Assumptions.** T0 = 1,771,719,600 (2026-02-22 00:20:00 UTC) is taken as the last trace observation; all three sources are assumed to print the manipulated price at t0+600 s and t0+900 s; position size (100,000 USTRY collateral, 150,000 USDC borrow) is a synthetic scenario sized to the incident's reported magnitudes. The full list is in `evidence/manifest.json` → `historical_incident.historical_assumptions`.

### 4.2 Market dataset

- The real series is **XLM**, not USTRY: daily closes and volume from Coinbase, Kraken and Binance (XLMUSDT treated as ~USD). `data/observations.json` has 1,084 days (2024-01-01 .. 2026-12-19); Kraken's public OHLC endpoint only returned its most recent 721 daily candles, so the evaluation uses the 721 days (2024-12-29 .. 2026-12-19) on which all three venues report a close.
- One fetch snapshot. Raw response bodies are not stored; `data/raw/*_candles.json` keep request URLs, HTTP status, record count and SHA-256 of each raw response. Re-running `scripts/fetch-market-data.js` re-downloads, and the still-forming trailing candle may hash differently; completed days should not.
- Unsafe cases (11,536) are synthetic corruptions layered on those real prices; the daily-cadence evaluation policy uses `max_staleness_secs = 86,400` because daily candles are not 60 s fresh.

### 4.3 Original testnet end-to-end run (22 December 2026)

- All assets are our own test SACs (`X…XLM`, `U…USDC`, `S…USTRY` codes) issued by the admin key, not real assets. Prices are observations published by our three testnet publisher keys, not market data.
- The operator authorizes the baseline transfer without oracle, LTV or exposure checks. The price does not determine the payout. The local [matched_price_history_control](../crates/oracle-firewall/tests/incident.rs) isolates the effect of prior price history with identical firewall code and loan terms.
- The testnet policy uses `max_staleness_secs = 300` instead of the 60 s production default (documented in `testnet_e2e.testnet_policy`); sequential testnet transactions take seconds each. A deliberate 301 s stale case proves the check fires.
- Strict entry points (`borrow`, `liquidate`) revert on policy failure, so those rejections were observed at **simulation** and not submitted as transactions (recorded as `outcome: simulation_failed`, no tx hash). `borrow_checked` rejections land as successful transactions and are verifiable on-chain.
- Latency is wall-clock on the machine that ran the script from the sendTransaction response to the first SDK poll that reports a non-`NOT_FOUND` status. It includes SDK polling granularity and HTTP round-trips; it is **not** validator execution time and not a low-latency benchmark. Simulation wall time similarly includes network round-trip.
- Charged fees are testnet fees for that specific run (resource fees depend on ledger state, rent and inclusion fee bid); they are not mainnet fees.
- **Evidence lifetime (month-scale, not permanent).** Testnet RPC prunes transaction history after ~120,960 ledgers (~7 days at 5 s/ledger). The committed evidence is prepared to stay verifiable for at least 30 days without re-running the E2E:
  - **Storage TTL.** `node tools/extend-evidence-ttl.js` submitted `ExtendFootprintTTLOp` testnet tx `b13a5765…0e7172` (ledger 6,387,528, SUCCESS) extending the 20 existing ledger entries the verifier reads (4 contract instances, 3 WASM code entries, 4 pool `Liquidity(asset)` keys, 3 SAC instances, 6 SAC contract balances) to 60 days of ledgers (`latest + 1,036,800`; minimum before was 120,648 ledgers ≈ 7.0 days). No contract was called and no balance/state value changed; the admin testnet key paid the fee. The verifier fails when any extended entry has fewer than 30 days (518,400 ledgers) remaining, so re-run the extension (permissionless, repeatable while entries are live) before then. Classic account trustlines are not subject to contract-data TTL. If entries are allowed to expire/archive, live reads fail until restored; this script does not restore archived entries.
  - **RPC pruning fallback.** After a transaction ledger falls below the RPC's live `oldestLedger`, `getTransaction` returns `NOT_FOUND`; the verifier accepts that only in that case and relies on Horizon testnet for status/ledger/fee (Horizon testnet keeps full history since its reset). `getHealth` is re-read after the lookup to avoid a window-boundary race; `NOT_FOUND` while the ledger is still inside the window fails closed.
  - **Archived decoded outcomes.** Horizon does not expose contract events or Soroban return values (`resultMetaXdr`). `evidence/rpc_archive.json` stores the raw RPC responses for the 10 key transactions, captured on 2026-12-22 while the RPC still served them (SHA-256 recorded in `evidence/manifest.json`). The verifier checks envelope→tx-hash, XDR round-trip, live Horizon byte-equality of `envelopeXdr`/`resultXdr`, and live RPC equality while retained. After RPC pruning, the `resultMetaXdr` bytes that carry events/return values are self-archived and rely on the manifest hash, not on an independent archival Soroban RPC. Re-running `node tools/archive-rpc-evidence.js` after pruning fails and does not overwrite the archive.
  - **Observed RPC serialization variation.** Repeated testnet RPC `getTransaction` calls for the same transaction returned the operation `LedgerEntryChanges` in a different order inside `resultMetaXdr` (byte-identical envelope, result and contract events). The verifier therefore compares `resultMetaXdr` bytes as informational only and compares the decoded return value semantically while the RPC still retains a tx.
- Ending native XLM balances of the testnet accounts were not captured; asset balances in the evidence are the scenario accounting unit. Fees are paid in testnet XLM.

### 4.4 Local benchmark

- `evidence/benchmarks/local_bench.json` measures the **Soroban native test host** (contracts registered natively, not Wasm execution). It omits Wasm instantiation, bytecode reads, host XDR round-trips and transaction size, so real on-chain CPU/memory and fees are higher.
- Fee fields are `env.cost_estimate().fee()` SDK estimates using soroban-sdk 30.1.0's mainnet fee snapshot (2026-07-10), not fees charged. The SDK documents that its storage-rent estimate is a deliberate overestimate.
- Base fees dominate the SDK fee estimates (millions of stroops) because of storage rent; the *delta* between baseline and protected is the meaningful part. No wall-clock timing is reported locally, and local execution time is not network latency.
- Samples: 15 per operation with varying amounts; medians are reported. Amounts are small (50–64 XLM deposits, 1–8 USDC borrows).

### 4.5 Case counts

`25,410` counts case executions, not independent scenarios: 3,328 property inputs, 5,020 real-market replay operations over 721 days, 1,200 randomized steps, and 15,862 dataset-evaluation cases layered on the same 721 days. Testnet E2E cases are counted separately in `evidence/testnet_e2e.json`. See `docs/METHODOLOGY.md` for the breakdown.

## 5. What is not claimed

- No claim of zero false positives or zero false negatives beyond the tested datasets.
- No claim of universal prevention of oracle manipulation.
- No claim that the victim protocol was reproduced or that its on-chain state was recovered.
- No claim that the local benchmark numbers are network or mainnet costs.
