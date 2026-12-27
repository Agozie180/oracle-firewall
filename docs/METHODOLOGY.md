# Methodology: Evidence, Testing, Data and Benchmarks

This document explains how every number in this repository was produced, what is real and what is synthetic, and how to reproduce or independently check each claim. Run the following command to verify the dashboard’s recorded deployment.

```
node tools/verify-evidence.js
```

It re-reads live Stellar testnet RPC and Horizon state and compares it with `evidence/manifest.json`, overwriting `evidence/verification_report.json` and exiting non-zero on any mismatch. Details are in section 8. To preserve the original report, use a separate output path as shown in the [review guide](REVIEW.md#evidence-and-reproduction). The original dashboard run contains 100 Rust tests. The [26 December review](../evidence/review/test_report.json) recorded 104. The [27 December workspace report](../evidence/testnet-review/test_report.json) records 110 passing tests and 25,410 generated or replayed cases. See the [archive checks](INCIDENT_ANALYSIS.md#mainnet-archive-checks) for the separate mainnet research.

## 1. Evidence map

| Evidence | Produced by | What it contains |
|---|---|---|
| `evidence/test_report.json` + `evidence/test_run.log` | `node scripts/run-tests-and-collect.js` | The original 100 Rust test functions (0 failed), per-suite counts, and a 25,410-case accounting of generated/replayed cases. |
| `evidence/dataset_eval.json` | `cargo run -p oracle-firewall --example dataset_eval` | Evaluation over 721 days of real XLM data: 15,862 dataset-derived cases and 16 unsafe scenarios × 721 days = 11,536 synthetic-fault cases. |
| `evidence/benchmarks/local_bench.json` | `cargo run -p oracle-firewall --example local_bench` | Local Soroban-native-host metered instructions, memory, ledger entries, SDK fee estimates, and a 27-case micro-scenario matrix. |
| `evidence/testnet_e2e.json` | `node tools/e2e-testnet.js` | One live Stellar testnet run: WASM uploads, deployments, test SACs, **113 transaction records** (112 landed: 110 successful + 2 expected-failure direct-bypass attempts; 1 strict-entry rejection observed at simulation only) with real hashes, status, ledger, simulation resources, charged fees, wall-clock latency, balances, and 32 expected-vs-actual assertions. |
| `evidence/rpc_archive.json` | `node tools/archive-rpc-evidence.js` | Raw Soroban RPC `getTransaction` responses (envelope, result, resultMeta, events) for the 10 key transactions, captured while the RPC still retains them; used to keep decoding return values/events after RPC pruning. |
| `evidence/ttl_extension.json` | `node tools/extend-evidence-ttl.js` | One real testnet `ExtendFootprintTTLOp` transaction that extended the 20 existing ledger entries read by the verifier to 60 days of ledgers, with before/after TTL per entry and Horizon/RPC confirmation. |
| `evidence/manifest.json` | `node tools/build-manifest.js` | Aggregates the above with historical incident references, contract addresses, WASM hashes, key transaction outcomes, state assertions and the evidence-lifetime record (archive SHA-256, TTL extension). Self-checks the balance flow; refuses to build from a failed e2e run. |
| `evidence/verification_report.json` | `node tools/verify-evidence.js` | Result of re-checking the manifest against live RPC/Horizon (141 checks in the recorded run). |

Raw logs are kept next to the JSON files; nothing in `evidence/` is hand-edited.

## 2. Real vs synthetic data

| Category | Classification | Where |
|---|---|---|
| Daily XLM close prices and XLM volume, 2024-01-01 .. 2026-12-19, from Coinbase, Kraken and Binance | **Real** (public exchange candles; USDT treated as ~USD) | `data/observations.json`, fetched by `node scripts/fetch-market-data.js` |
| Days on which all three venues report a close: 721 days, 2024-12-29 .. 2026-12-19 | **Real**; used by every dataset evaluation case. Kraken's public OHLC endpoint only returned its most recent 721 daily candles, so days before 2024-12-29 have no Kraken close | `data/observations.json` (1,084 days in the file, 721 with all three venues) |
| Raw HTTP response hashes and request URLs | Provenance for the real data | `data/raw/*_candles.json` (URLs, HTTP status, record counts, SHA-256 of the response body; bodies are not stored) |
| YieldBlox/USTRY incident trace: four Reflector 14-decimal prices and unix timestamps | **Real historical incident values** quoted from a public postmortem, replayed on synthetic contracts | `crates/oracle-firewall/tests/common/mod.rs`, `tests/incident.rs`, `tools/e2e-testnet.js` |
| Unsafe oracle/policy faults layered on the real daily prices (16 scenarios) | **Synthetic corruptions** applied on top of real prices | `examples/dataset_eval.rs`, `local_bench` micro scenarios |
| All testnet contracts, accounts, assets, positions, pool sizes and the "attacker" | **Synthetic** (our own deployments and test SACs) | `tools/e2e-testnet.js` |
| Incident loss figures (~61.25M XLM, ~1.0M USDC, >$10M) | Quoted from third-party analyses, **not independently re-measured** | `evidence/manifest.json` → `historical_incident` |

The real dataset is **XLM**, not USTRY. USTRY is represented only by the incident trace fixture. Nothing in the dataset evaluation is a real USTRY time series.

### Why daily closes

The public exchange endpoints used provide daily candles without an API key. The evaluation therefore tests daily-cadence behaviour explicitly (`max_staleness_secs = 86400` for the daily evaluation policy) and layers a live 60 s staleness policy only on the synthetic unsafe overlays, where a 60 s fault is injected. Real XLM statistics over the 721 complete days:

- Cross-venue spread (max−min in bps of median): p50 7, p95 20, p99 28, max 135.
- Day-over-day absolute move: p50 214, p95 888, p99 1,411, max 2,793 bps.

These are reported as observed; no distribution is assumed.

## 3. Test architecture and case accounting

Rust tests are run with `cargo test --workspace`. The collector script parses the output and adds case counts that Rust's harness does not print.

| Suite | Functions | Kind | Cases counted |
|---|---|---|---|
| `guard-core` `tests/unit.rs` | 41 | Unit tests of pure risk logic | not counted separately |
| `guard-core` `tests/properties.rs` | 13 | Property-based (seeded PRNG, 256 generated inputs per property) | 3,328 |
| `oracle-firewall` `tests/flow.rs` | 8 | Soroban contract integration: deposit/borrow/withdraw/repay, events, stats | — |
| `oracle-firewall` `tests/policy.rs` | 17 | Policy boundaries: staleness, spread, deviation, breaker, LTV, exposure, pause, maintenance | — |
| `oracle-firewall` `tests/liquidation.rs` | 6 | Healthy/unhealthy, seize math, bonus bounds, asset mismatch | — |
| `oracle-firewall` `tests/incident.rs` | 5 | Historical trace replay, baseline drain, single-source compromise, two limitation tests | — |
| `oracle-firewall` `tests/adversarial.rs` | 4 | Malformed oracle inputs, overflow, rounding direction, repeated rejections | — |
| `oracle-firewall` `tests/auth.rs` | 4 | Authorisation for admin, publisher, guard-only pool calls, user entry points | — |
| `oracle-firewall` `tests/replay.rs` → `real_market_data_contract_replay` | 1 | 721 real days through the real contracts in one Env | 5,020 |
| `oracle-firewall` `tests/replay.rs` → `seeded_randomized_scenarios_preserve_invariants` | 1 | 1,200 seeded random steps over 5 users with invariants after every step | 1,200 |
| `dataset_eval` example | — | 15,862 dataset-derived cases (incl. 11,536 unsafe overlays) | 15,862 |
| **Total** | **100** | | **25,410** |

Meaning of the larger counts:

- **Property tests (3,328)**: 13 hand-written properties over random inputs, 256 deterministic-seeded cases each (e.g. median bounds, normalisation monotonicity, rounding direction, breaker at exact boundary, monotonic debt checks).
- **Real market contract replay (5,020)**: for each of 721 real complete days (2024-12-29 .. 2026-12-19), the test sets the ledger time to `day_ts + 30`, publishes the three real XLM closes and real 24 h volume as depth plus USDC at $1.00, then executes in one contract Env: sync XLM, deposit collateral, borrow at 60% LTV, withdraw 100 XLM, attempt an over-LTV borrow (expected rejection code 15), repay, withdraw all collateral. That is 7 recorded operations per day (5,047 scheduled, some skipped when the day's sync was blocked by the breaker). Result: 712 days synced and accepted; 9 days rejected at sync with `CircuitBreaker` (12): 2025-01-01..2025-01-08 (after the turn of the year move) and 2026-05-29. After each day's operations the user's XLM and USDC balances are restored to their starting values, and at the end the test asserts they still are.
- **Randomized state machine (1,200 steps)**: seed `0x0f1ae5d020260222`, 5 users, random choice among publish/sync/deposit/borrow/borrow_checked/withdraw/repay/liquidate/pause/unpause, with time advancing between steps. After **every** step the test asserts: pool balance = tracked liquidity + sum of collateral; total debt = sum of position debts; token conservation = minted supply; position flags consistent with zero amounts; accepted operations increment stats and satisfy LTV/threshold bounds; rejected operations change no balance, position, price state or counter (except the rejection receipt); price state only moves on accepted operations. Outcome counts: accepted 144, rejected 262, price_syncs 72, pauses 45, unpauses 5, 767 time ticks.
- **Dataset evaluation (15,862)**:
  - 2,163 expected-accept operations (3 per day: borrow at 60% LTV, borrow at the exact 70% capacity boundary, withdraw to the exact 80% threshold) — all accepted (false-positive rate 0/2,163 on these cases).
  - 721 policy-boundary operations (withdraw one e7 unit past the threshold) — all rejected with code 15 as required by policy; these are not false positives.
  - 721 fresh-snapshot sync checks — all accepted.
  - 721 stateful daily-chain sync checks — 712 accepted, 9 rejected (code 12), the measured daily-cadence false-positive cost.
  - 11,536 unsafe operations: 16 synthetic fault scenarios × 721 days, all rejected with the expected error code (counts below).
  - The arithmetic is 2,163 + 721 + 721 + 721 + 11,536 = 15,862. `real_snapshot_checks` in the JSON groups the fresh (721) and stateful (721) sync cases together (1,442); `dataset_derived_case_count.total` is 15,862 including the unsafe overlays.

| Unsafe scenario | Expected code | Rejected / cases |
|---|---|---|
| `single_source_pump_2x` | 11 ConflictingSources | 721 / 721 |
| `single_source_pump_10x` | 11 | 721 / 721 |
| `single_source_pump_100x` | 11 | 721 / 721 |
| `single_source_dump_1000x` | 11 | 721 / 721 |
| `mis_scaled_source_decimals_0` | 11 | 721 / 721 |
| `all_source_pump_2x` | 12 CircuitBreaker | 721 / 721 |
| `all_source_pump_10x` | 12 | 721 / 721 |
| `all_source_dump_half` | 12 | 721 / 721 |
| `stale_61s` | 8 StaleObservation | 721 / 721 |
| `thin_liquidity_below_floor` | 10 InsufficientLiquidity | 721 / 721 |
| `one_thin_source` | 10 | 721 / 721 |
| `quorum_two_sources` | 7 InsufficientSources | 721 / 721 |
| `future_timestamp_5s` | 9 FutureTimestamp | 721 / 721 |
| `zero_price_source` | 2 NonPositivePrice | 721 / 721 |
| `empty_observation_set` | 5 NoObservations | 721 / 721 |
| `over_ltv_borrow_71pct` (policy) | 15 InsufficientCollateral | 721 / 721 |

### What the case counts do and do not mean

- They count **case executions**, not independent scenarios. Property cases are random inputs; replay days repeat the same shape of operations on different real prices; unsafe overlays reuse the same 721 days. The 15,862 dataset cases are layered on 721 real days.
- Testnet end-to-end checks are separate and not included in 25,410.
- The randomized run deliberately includes expected rejections (stale observations, pauses, over-LTV attempts, asset mismatches), which is why only 144 of 1,200 steps are accepted decisions.

## 4. Sampling and seeds

- Property tests: deterministic per-property seeds; 256 cases each. Recorded in `guard-core/tests/properties.rs`.
- Randomized state machine: xorshift64* with seed `0x0f1ae5d020260222`; fixed sequence, fully reproducible.
- Testnet accounts: `testnet-keys/keys.json` is generated once and reused across runs so re-runs do not need new friendbot funding. Keys are gitignored.
- Testnet contract deployments use a fresh random 32-byte salt on every run, so each run produces new contract IDs; the evidence of a run is bound to the IDs in `evidence/testnet_e2e.json` and `evidence/manifest.json`.

## 5. Benchmark methodology

### 5.1 Local host benchmarks (`examples/local_bench.rs`)

- Environment: Soroban SDK 30.1.0 **native test host** (contracts registered natively, not executed as Wasm). Metered by `env.cost_estimate()`: CPU instructions, memory bytes, ledger read/write entries, and SDK fee estimate (`env.cost_estimate().fee()` using the SDK's mainnet fee snapshot dated 2026-07-10).
- Samples: 15 per operation, with varying amounts (deposit 50–64 XLM, borrow 1–8 USDC) to avoid a single fixed-size artifact. Medians are reported.
- Operations compared on our own pools:
  1. `deposit_collateral` baseline vs `firewall.deposit` (no oracle access).
  2. `borrow` baseline vs `firewall.borrow_checked` (pre-funded collateral).
  3. `borrow_baseline` vs strict `firewall.borrow` with inline collateral deposit.
  4. `withdraw_collateral` with debt baseline vs `firewall.withdraw` with debt.
  5. `withdraw_collateral` baseline (with debt) vs `firewall.withdraw` with zero debt (oracle not called) — reference only, baseline has no zero-debt variant.
- Micro-scenario matrix: 10 legitimate borrows from 10% to exact 100% of capacity (all accepted) and 17 unsafe calls (all rejected with the expected code), then asserts the position was unchanged by the rejections and that `stats.accepted = 10, stats.rejected = 15` (15 of the 17 unsafe calls were `borrow_checked`; 2 were strict calls that reverted without recording a receipt).
- Caveats (also stored in the JSON): native-host counters omit Wasm instantiation, bytecode reads, XDR round-trips and transaction size; fees are SDK estimates, not charged fees; no wall-clock time is reported locally and local execution time is not network latency; baseline pools are our own contracts.

### 5.2 Testnet measurements (`tools/e2e-testnet.js`)

This is the only source of real network resource, fee and latency data in this repository. For every submitted transaction the script records:

- real `tx_hash`, ledger, status (`SUCCESS` or `FAILED`), created_at;
- **simulation resources**: CPU instructions, memory bytes, minimum resource fee, and transaction-data resources (instructions, disk read bytes, write bytes, resource fee) from a second `simulateTransaction` call;
- **charged fees**: `rpc.inspectChargedFees` on the landed transaction (declared max, charged inclusion, resource fee components, refund);
- **latency**: wall-clock time from the sendTransaction response to the first SDK poll reporting a non-`NOT_FOUND` status (`submit_to_confirmation_wall_ms`), and the wall time of the simulating `simulateTransaction` call (includes HTTP round-trip). The confirmation time includes the SDK polling interval (it is not validator-side execution time);
- expected vs actual return values and events for key transactions.

The testnet run uses `MAX_STALENESS_SECS = 300` instead of the 60 s production default so sequential testnet transactions do not expire mid-scenario; the deliberate 301 s stale case proves the check fires, and unit/replay tests cover the 60 s boundary. The oracle price trace, asset prices ($0.1609348 XLM, $1.00 USDC, $1.0574264 honest USTRY, $106.7372830 inflated USTRY) and pool sizes are stated in `evidence/manifest.json`. All assets are our own test SACs with random 4-character-prefixed codes, not real XLM/USDC/USTRY.

The run also executes read-only balance snapshots at each phase boundary (after setup, after legit borrow, after legit flow, after protected attack, after baseline attack, after liquidation, final).

### 5.3 Historical incident methodology

- The [mainnet archive checks](INCIDENT_ANALYSIS.md#mainnet-archive-checks) document the recovered transaction metadata and the remaining gap in exact pre-borrow state.
- Horizon **mainnet** keeps full history and confirms two successful `invoke_host_function` transactions from the incident source account during the incident window:
  - `ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff` — ledger 61,340,384, `2026-02-22T00:22:09Z`, fee charged 40,734 stroops, max fee 52,366, source `GBO7VUL2TOKPWFAWKATIW7K3QYA7WQ63VDY5CAE6AFUUX6BHZBOC2WXC`;
  - `3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657` — ledger 61,340,408, `2026-02-22T00:24:27Z`, fee charged 532,048 stroops, max fee 616,598, same source.
- **Attribution caveat**: the public postmortems do not print these hashes. They were located through Horizon as successful Soroban invocations from the incident source account in the minutes after the last trace observation (00:20:00Z). Calling them "the exploit borrows" is an attribution from the public timeline; the verifier checks the on-chain facts, not the attribution.
- The fixture prices are the four Reflector raw 14-decimal USTRY observations `[105742642288368, 105742379403813, 10673728301028137, 10673728301028137]` at unix timestamps `[1771718700, 1771719000, 1771719300, 1771719600]` (300 s apart), quoted from the 0xdefence case study (commit `ef5e332b35751175ed215e371a19ecdb071c144a`). They are hard-coded in `tests/common/mod.rs` and checked by `tests/incident.rs::trace_fixture_matches_documented_provenance`.
- Replay: our firewall, configured with 3 sources, 25% breaker, 5% spread/deviation, 70% LTV, 80% liquidation threshold, 5% bonus, 60 s staleness and $10,000 min depth, accepts the honest prices at t0 and t0+300, then rejects the all-source inflated print at t0+600 and t0+900 with `CircuitBreaker` (12). The baseline pool (guard = operator) pays 150,000 USDC against 100,000 USTRY. After honest prices return, a 50,000 USDC borrow is accepted.
- Historical assumptions are listed in `evidence/manifest.json` → `historical_incident.historical_assumptions`.

## 6. Error handling and failure recovery evidence

- Oracle maintenance on → `borrow_checked` returns `accepted=false, code=103`, records rejection; maintenance off + fresh prices → borrow accepted (testnet and unit tests).
- Stale data → code 8 (testnet 301 s case; policy tests).
- Panicking or reverting registry → invocation aborts (fail-closed) or maps to 103/104 (policy tests and unit tests of the error mapping).
- Paused firewall → 107 for every guarded entry point; unpause restores operation (randomized state machine and policy tests).
- Registry `publish` from a non-registered key or under another source id reverts (auth tests); admin-only functions revert for non-admins.

## 7. Reproducing

Prerequisites: Rust stable toolchain with the `wasm32v1-none` target; Node.js 18+; network access for testnet RPC/Horizon and market-data fetch.

```
# 1. JS dependencies for the testnet scripts
cd tools && npm ci && cd ..

# 2. Re-fetch market data (optional; writes data/raw/* and data/observations.json)
node scripts/fetch-market-data.js

# 3. WASM artifacts (already present in artifacts/wasm, checked by hash)
$env:STELLAR_CLI_VERSION='30.1.0'
cargo rustc -p oracle-registry --target wasm32v1-none --release --crate-type cdylib
cargo rustc -p lending-pool    --target wasm32v1-none --release --crate-type cdylib
cargo rustc -p oracle-firewall --target wasm32v1-none --release --crate-type cdylib
# copy target/wasm32v1-none/release/<crate>.wasm to artifacts/wasm/

# 4. Full Rust test suite and case accounting
node scripts/run-tests-and-collect.js

# 5. Dataset evaluation and local benchmark
cargo run -p oracle-firewall --example dataset_eval > evidence/dataset_eval.json
cargo run -p oracle-firewall --example local_bench > evidence/benchmarks/local_bench.json

# 6. Live testnet end-to-end run (deploys fresh contracts, ~5-10 minutes)
node tools/e2e-testnet.js

# 7. While the RPC still retains the new txs: archive raw key-tx responses, extend storage TTL
node tools/archive-rpc-evidence.js
node tools/extend-evidence-ttl.js

# 8. Build the manifest and verify it against live RPC/Horizon
node tools/build-manifest.js
node tools/verify-evidence.js
```

Caveats on reproducibility:

- Re-running `fetch-market-data.js` re-downloads candles; the most recent still-forming candle can differ from the stored hashes, while completed days should match.
- Re-running the testnet E2E creates new contract IDs, SACs and transactions (fresh salts); the checked-in `evidence/` refers to one specific run and its contracts. Old testnet contracts remain queryable on testnet (within Horizon history), but the manifest is verified against the run it describes.
- Testnet RPC prunes transaction history after ~120,960 ledgers (about 7 days). The committed evidence is set up to verify for at least 30 days without re-running the E2E: live storage TTLs were extended to 60 days by `tools/extend-evidence-ttl.js` (the verifier fails when fewer than 30 days of ledgers remain on any extended entry, so re-run the extension before then), RPC `NOT_FOUND` on pruned tx ledgers is accepted only when the ledger is below the live `oldestLedger` and Horizon testnet confirms the recorded outcome, and decoded return values/events after pruning come from `evidence/rpc_archive.json` (hash-pinned in the manifest; envelope/result XDR still checked live against Horizon). After RPC pruning the archive's `resultMetaXdr` cannot be re-fetched from Horizon; see `docs/LIMITATIONS.md` §4.3.

## 8. The verification command

`node tools/verify-evidence.js` reads `evidence/manifest.json` and the underlying evidence files (including `rpc_archive.json` and `ttl_extension.json`) and checks, against live infrastructure (141 checks in the recorded run):

1. **Local artifacts**: SHA-256 and size of each `artifacts/wasm/*.wasm` against the manifest and the upload return values.
2. **Network**: testnet RPC `getHealth`, `getNetwork` (passphrase must match), `getLatestLedger`.
3. **Contract identity**: for each deployed contract, `getContractInstance` wasm hash must equal the manifest's WASM hash, and the fetched WASM bytes must hash to it. For each test SAC, the executable must be `stellar_asset` and `name()` / `decimals()` / `admin()` must match the manifest.
4. **Every recorded testnet transaction**: RPC `getTransaction(hash)` must return the recorded status and ledger while the tx is retained; once its ledger is below the RPC's live `oldestLedger`, RPC must return `NOT_FOUND`. Horizon testnet `/transactions/{hash}` must confirm `successful` and `ledger`, and its `fee_charged` must equal the recorded charged fee for Soroban transactions (classic trustline transactions are checked for a positive fee).
5. **Key transaction outcomes**: for the 10 designated transactions, the archived raw RPC response must be self-consistent (envelope hashes to the tx hash, result/meta XDR round-trip, status/ledger match), its `envelopeXdr`/`resultXdr` must byte-match live Horizon testnet, and while the RPC retains the tx its live raw response must match the archive on envelope, result, status, ledger, contract events and decoded return value (raw `resultMetaXdr` bytes are informational because the testnet RPC was observed to reorder operation `LedgerEntryChanges` across calls). The decoded return value fields (e.g. `accepted=false, code=12`) and expected contract events (emitter contract, topics, data element index and value) must match, and transactions expected not to touch the pool must have no events from it.
6. **Live state**: SAC `balance()` for every holder in the final snapshot must equal the recorded ending balances; firewall `stats` must match the recorded accepted/rejected/price_syncs counters; the pool's `liquidity(usdc)` must match the recorded liquidity.
7. **State assertions**: manifest assertions (e.g. protected pool USDC = 300,000 + 20 repaid; attacker USDC = 200,000 + 150,000 from the baseline pool only) are re-checked against live balances.
8. **Evidence lifetime**: the TTL-extension transaction must be SUCCESS on Horizon testnet at the recorded ledger, source account and fee, and on RPC while retained (otherwise cleanly `NOT_FOUND` with tx ledger below live `oldestLedger`). Each of the 20 extended ledger entries (looked up by its recorded XDR key) must still exist with `liveUntilLedgerSeq` at least the recorded extended value and at least 30 days of ledgers (518,400 at 5 s/ledger) remaining.
9. **Historical incident**: Horizon mainnet for each incident transaction (successful, ledger, fee_charged, max_fee, source_account, created_at); testnet RPC `getTransaction` for the same hashes must return `NOT_FOUND` because they are mainnet hashes. This cross-network lookup cannot establish how long mainnet history is retained.
10. **Evidence consistency**: SHA-256 of the evidence files referenced by the manifest must match the files on disk, including `rpc_archive.json` and `ttl_extension.json`.

The report is written to `evidence/verification_report.json`. Any failed check makes the command exit with status 1. The verifier contains no hard-coded transaction outcomes: it decodes the chain responses/archive and compares them to the manifest. The RPC-pruning fallback path was also exercised locally by simulating `NOT_FOUND` (and an `oldestLedger` above all recorded tx ledgers) while keeping Horizon and live ledger entries real: 141/141 checks passed with all 112 transactions reported as pruned-and-Horizon-confirmed and key outcomes read from the archive. That simulation was a local test only, not committed evidence.
