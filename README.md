<p align="center">
  <img src="docs/assets/logo.svg" width="210" alt="Oracle firewall logo: a shield and firewall bar stopping a manipulated price spike at the boundary while an honest price line passes beneath">
</p>

<h1 align="center">Oracle firewall</h1>

<p align="center"><strong>An in-path economic firewall for Soroban lending pools. It rejects oracle readings that are fresh and correctly reported but not safe to lend against - and leaves on-chain receipts you can verify.</strong></p>

<p align="center">
  <a href="https://stellar.org"><img alt="Stellar Testnet" src="https://img.shields.io/badge/Stellar-Testnet-6366F1?style=for-the-badge&logo=stellar&logoColor=white"></a>
  <img alt="Soroban SDK 30.1.0" src="https://img.shields.io/badge/Soroban_SDK-30.1.0-0EA5E9?style=for-the-badge">
  <img alt="Tests: 100 passing, 25,410 cases" src="https://img.shields.io/badge/tests-100_passing_%C2%B7_25%2C410_cases-16A34A?style=for-the-badge">
  <img alt="Live verification: 141 of 141 checks" src="https://img.shields.io/badge/live_verification-141%2F141-2563EB?style=for-the-badge">
  <img alt="Replay: YieldBlox 2026-02-22" src="https://img.shields.io/badge/replay-YieldBlox_%C2%B7_2026--02--22-DC2626?style=for-the-badge">
  <img alt="Unaudited prototype" src="https://img.shields.io/badge/status-unaudited_prototype-F59E0B?style=for-the-badge">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-22C55E?style=for-the-badge">
</p>

<p align="center"><strong>Built for Stellar Hacks: Full Orbit</strong> (DoraHacks, submission window 2026-12-14 16:00 UTC to 2026-12-29 20:00 UTC). Every commit in this repository was made inside that window.</p>

---

## Screenshots

Real captures of the local dashboard (`node apps/web/server.js`) on 2026-12-22 UTC, with the committed testnet evidence loaded and the read-only live panel fetched from public Stellar endpoints at capture time. They are not mockups; live values change between runs. Screenshots are 1440 x 1000. The GIF is downscaled to 1080 x 750 and cycles through the Incident lab Attack path.

![Dashboard hero: "The oracle was right. The pool still wasn't safe." beside four recorded testnet stats (141 of 141 verifier checks, 125 of 125 assertions, 112 landed testnet transactions, 0 vs 150,000 USDC paid to the attacker)](docs/assets/screenshots/01-dashboard-hero.png)

*Hero and honesty legend: each fact is labelled Recorded, Historical fixture, Live read or Not claimed.*

![Incident lab, With firewall selected: the circuit breaker rejects the inflated-price borrow with code 12 on a recorded testnet transaction](docs/assets/screenshots/02-incident-lab-protected.png)

*Incident lab, With firewall: all three sources print $106.7372830 and the protected borrow is rejected with `CircuitBreaker` (code 12), leaving a real testnet transaction hash.*

![Evidence panel: 141 of 141 verification checks beside the live chain read panel showing testnet RPC health, latest ledger and extended storage entries](docs/assets/screenshots/03-evidence-live-read.png)

*Evidence: verification checks by group beside the live read-only chain panel. The live value shown is the capture-time reading, not a fixed claim.*

![Measured results: 100 Rust test functions, 25,410 layered cases, 721 real XLM days, and dataset evaluation counts with the 9 of 721 stateful breaker rejections disclosed](docs/assets/screenshots/04-measured-results.png)

*Measured: tests, case accounting and the real-market dataset evaluation, including the 9 genuine daily moves rejected by the 25% breaker (1.248% false-positive cost at daily cadence).*

### Incident lab GIF

![Animated incident lab: all three sources print the manipulated USTRY price, the firewall rejects the borrow with code 12, the unprotected baseline pool pays out 150,000 USDC, and the final balances show 300,000 USDC in the protected pool vs 50,000 in the baseline pool](docs/assets/incident-lab.gif)

*Attack path in recorded order: manipulation -> With firewall rejects (code 12) -> Without firewall pays 150,000 USDC -> final balances (protected pool 300,000 USDC, baseline pool 50,000 USDC). The GIF shows the recorded 2026-12-20 testnet run; read the limitations below before drawing conclusions.*

---

## Start here

| I want to... | Do this |
|---|---|
| **See the product** | `node apps/web/server.js` then open <http://127.0.0.1:4173> (zero npm dependencies, Node >= 20) |
| **See the product without running it** | [Screenshots](#screenshots) and the [incident lab GIF](#incident-lab-gif) - real captures of the local dashboard |
| **Verify the on-chain claims myself** | `node tools/verify-evidence.js` - recorded run: **141 / 141 checks passed** against live Stellar testnet RPC/Horizon and mainnet Horizon (`evidence/verification_report.json`) |
| **Check the dashboard offline** | `node scripts/check-web.js` - **71 checks passed** (static id cross-check, HTTP smoke, manifest/verifier parity and fake-fetch live-coalescing checks, no network) |
| **Check this README against the evidence** | `node scripts/check-readme.js` - every id, hash and headline number below is checked against `evidence/` |
| **See the testnet contracts** | [Contracts and WASM](#contracts-and-wasm) - 4 contracts, 3 test SACs, 112 landed transactions |
| **Watch a 3-minute walkthrough script** | [`docs/DEMO.md`](docs/DEMO.md) |
| **Understand the incident** | [`docs/INCIDENT_ANALYSIS.md`](docs/INCIDENT_ANALYSIS.md) and [`docs/RESEARCH.md`](docs/RESEARCH.md) |
| **Integrate it** | [`docs/INTEGRATION.md`](docs/INTEGRATION.md) |
| **Read the evidence manifest** | [`evidence/manifest.json`](evidence/manifest.json) |
| **See what is wrong or missing** | [Limitations](#11-limitations), [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md), [`docs/FINAL_AUDIT.md`](docs/FINAL_AUDIT.md), [`docs/RE_AUDIT.md`](docs/RE_AUDIT.md) |

### Read this first (honesty box)

- **Testnet only.** The four contracts are deployed on Stellar **testnet** using our own test asset contracts (`XBGB0XLM`, `UBGB0USDC`, `SBGB0USTRY`). No real XLM, USDC or USTRY is involved, and no mainnet transaction was ever sent by this project.
- **Unaudited prototype, not production-ready.** There has been no external audit or formal verification. The README, `SECURITY.md`, the dashboard and `docs/LIMITATIONS.md` say so.
- **Mechanism replay, not a fork.** The 2026-02-22 incident is replayed with the published USTRY price trace on our own contracts. We do not claim the original exploit would have been prevented, and we did not touch any third-party protocol.
- **Third-party figures are labelled.** Borrowed amounts, loss estimates and the incident transaction attribution come from public analyses and Horizon queries; `docs/RESEARCH.md` labels every claim VERIFIED FACT, REASONABLE INFERENCE, UNVERIFIED CLAIM, DESIGN ASSUMPTION or OPEN QUESTION.

---

## 1. The problem

On **2026-02-22** an attacker manipulated the thin USTRY market on the Stellar DEX. The USTRY price consumed by YieldBlox DAO's Blend V2 pool oracle moved from about **$1.0574** to about **$106.7373** (about **100.9x**, +9,994%). Against inflated USTRY collateral the attacker borrowed roughly **61.25M XLM and 1.0M USDC**; public loss estimates are **$10.2M to $10.86M**.

Sources: [BlockSec](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain) (2026-02-26), [Olympix](https://olympix.security/exploits/the-yieldblox-exploit-how-olympix-could-have-prevented-the-10m-loss) (2026-02), [0xdefence trace reconstruction](https://github.com/0xEl1yahu/0xdefence-stellar-oracle-manipulation) (2026-02-23, commit `ef5e332b`), and Stellar Protocol [SLP-0006](https://github.com/stellar/stellar-protocol/blob/master/limits/slp-0006.md) (Final, created 2026-05-07). Public analyses attribute the failure to **oracle configuration / risk controls at the pool level**, not to a bug in Blend V2's core contracts.

## 2. The failed assumption

> *"A fresh, signed, on-chain price is a safe price to lend 70% against."*

The oracle reported the manipulated market faithfully. Freshness was not the problem. The missing check was economic: is this reading safe to act on under this pool's policy, right now?

This is not a controversial claim. SEP-40, the Stellar oracle consumer interface, explicitly puts **staleness checks, multiple providers, TWAPs, anomaly safeguards and avoiding illiquid assets** on the *consumer*. The Stellar Development Foundation's [DeFi security guidance](https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices) recommends *"price deviation guards, time-weighted averages, multi-source consensus, and circuit breakers"* and says *"trust no single price feed for liquidation decisions if you can avoid it."* Blend's own docs note that a pool's oracle **cannot be changed after the pool is created** and that oracle adapters may aggregate feeds or apply a TWAP.

## 3. The intervention

**Oracle firewall** sits on the call path between a lending pool and its price sources. A borrow, collateral withdrawal or liquidation reaches the pool only if the price reading passes a deterministic policy inside the contract call:

1. **Quorum and identity** - at least `min_sources` observations (1 to 16) for the requested asset; asset mismatches fail the call.
2. **Timestamp validity** - zero and future-dated timestamps fail the call; stale observations are dropped.
3. **Normalisation** - prices from up to 14 decimals are normalised to 7 decimals with truncation; zero/non-positive prices and bad decimals are rejected.
4. **Median and cross-source agreement** - the candidate is the median; max-min spread and per-source deviation from the median are capped.
5. **Single-step circuit breaker** - the accepted price cannot move more than `max_price_change_bps` (25% in the incident replay) from the last accepted price.
6. **Liquidity-depth floor** - observations below `min_liquidity_depth_e7` are dropped (a thin source cannot set the price).
7. **Borrow capacity** - `existing_debt + new_borrow <= floor(collateral_value x max_ltv_bps / 10_000)` and pool-wide debt `<= max_total_debt_e7`.
8. **Withdraw safety** - with debt open, remaining collateral must stay above the liquidation threshold; with zero debt no oracle read is needed.
9. **Liquidation bounds** - only strictly underwater positions, `repay <= debt`, and `seize <= collateral`, with conservative (ceiling) rounding on debt and seize amounts.

Two borrow modes:

- **`borrow` (strict)** - any rejection reverts the whole transaction.
- **`borrow_checked` (attestable)** - policy rejections return `Decision { accepted: false, code }`, increment `Stats.rejected`, emit `("fw","rejected", (user, collateral_asset, borrow_asset, code, rejected_count))` and move **no funds**. A blocked attack therefore has a real transaction hash and an on-chain reason. Structural errors and pool-level failures (`PoolRejected` 105) still revert.

Fail-closed behaviour: oracle maintenance maps to `OracleUnavailable` (103); any other registry error maps to `InvalidOracleResponse` (104); a trapping oracle aborts the call; there is no fallback to a stale or last-known price.

## 4. Implementation

```
user / liquidator (signed)
        |
        v
+---------------------+   get_snapshot(asset)   +-------------------+
|   oracle-firewall   | ----------------------> |  oracle-registry  |
|  guard-core policy  |                         | 3 publisher slots |
+---------------------+                         +-------------------+
        | guard-only call: borrow / withdraw_collateral / liquidate
        v
+---------------------+   SAC transfers   +---------------------------+
|    lending-pool     | ----------------> | test assets (SAC)         |
| accounting + tokens |                   | XBGB0XLM / UBGB0USDC / .. |
+---------------------+                   +---------------------------+
```

| Component | What it is |
|---|---|
| `crates/guard-core` | Pure `no_std` risk engine: normalisation, aggregation, circuit breaker, LTV, withdraw, liquidation and rounding maths. No Soroban dependency, no floating point, checked arithmetic throughout. |
| `crates/oracle-registry` | On-chain source registry: admin registers one publisher per `source_id`; each publisher writes one observation per asset; `get_snapshot` returns all observations (or `Maintenance`). |
| `crates/oracle-firewall` | The guard: admin functions (`initialize`, `set_policy`, `set_oracle`, `set_paused`), guarded `deposit` / `withdraw` / `borrow` / `borrow_checked` / `liquidate`, read-only `quote_borrow` / `health`, price state per asset, stats and events. |
| `crates/lending-pool` | Reference pool: LP liquidity, collateral positions, `borrow` / `withdraw_collateral` / `liquidate` callable only by its `guard`; `deposit_collateral` and `repay` stay open; `set_guard` by admin. |
| `apps/web` | Zero-dependency Node server + static dashboard: `/api/report` (committed evidence), `/api/live` (read-only live RPC/Horizon reads), `/api/health`. |
| `tools/` | `e2e-testnet.js`, `build-manifest.js`, `verify-evidence.js`, `archive-rpc-evidence.js`, `extend-evidence-ttl.js` (Node, pinned `@stellar/stellar-sdk` 17.5.0). |
| `scripts/` | `fetch-market-data.js`, `run-tests-and-collect.js`, `check-web.js`, `check-readme.js`. |

**Trust boundary.** The pool trusts its `guard` address; the firewall trusts the registry's snapshot shape and validates every value; publishers are trusted only up to the quorum and policy caps. The admin is a single key in this prototype (see [Limitations](#11-limitations)).

**Testnet policy used in the E2E run** (oracle/LTV fields from `evidence/manifest.json` `testnet_e2e.testnet_policy`; `max_total_debt_e7` from `tools/e2e-testnet.js` `DEBT_CAP`. The contract and unit-test default staleness is 60 s; testnet uses 300 s so three sequential publisher transactions do not expire mid-scenario):

| Parameter | Value |
|---|---|
| `min_sources` | 3 |
| `max_staleness_secs` | 300 |
| `max_spread_bps` / `max_deviation_bps` | 500 / 500 (5%) |
| `min_liquidity_depth_e7` | 100,000,000,000 ($10,000 floor; observations reported $1,000,000) |
| `max_price_change_bps` | 2,500 (25% single-step breaker) |
| `max_ltv_bps` | 7,000 (70%) |
| `liquidation_threshold_bps` | 8,000 (80%) |
| `liquidation_bonus_bps` | 500 (5%) |
| `max_total_debt_e7` (USDC borrow asset) | 10,000,000,000,000,000 ($1,000,000,000 pool-wide debt cap) |

## 5. Reconstruction

### 5.1 The published USTRY trace (real historical values, replayed on our contracts)

| # | Time (UTC, 2026-02-22) | Raw 14-decimal value | e7 price | USD | Step vs previous |
|---:|---|---:|---:|---:|---:|
| 1 | 00:05:00 | `105742642288368` | 10,574,264 | $1.0574264 | - |
| 2 | 00:10:00 | `105742379403813` | 10,574,237 | $1.0574237 | -0.00025% |
| 3 | 00:15:00 | `10673728301028137` | 1,067,372,830 | $106.7372830 | **+9,994.2%** |
| 4 | 00:20:00 | `10673728301028137` | 1,067,372,830 | $106.7372830 | 0% |

Source: 0xdefence trace; asserted by `crates/oracle-firewall/tests/incident.rs::trace_fixture_matches_documented_provenance`. The 25% circuit breaker rejects observation 3 with **`CircuitBreaker` (code 12)**.

### 5.2 What is real and what is synthetic

| Element | Status |
|---|---|
| Four USTRY trace values and timestamps | Real historical values from the public trace |
| XLM $0.1609348, USDC $1.00 | From the public trace |
| Contracts, oracle registry, pool, attacker position, balances | Synthetic - our own contracts and test SACs |
| Baseline pool | Our own `lending-pool` with guard = operator key (no oracle/LTV checks); **not** Blend V2 |
| Local fixture (`tests/incident.rs`) | 3 sources, 25% breaker, 5% caps, 70% LTV, 80% threshold, 5% bonus, 60 s staleness, $10,000 depth floor, 100,000 USTRY collateral, 150,000 USDC borrow attempt |
| Testnet replay | 300 s staleness, $1,000,000 reported depth, 100,000 USTRY collateral, 150,000 USDC borrow attempt |

The victim pool's ledger state is **not recoverable**: the incident ledger 61,340,384 is far outside the testnet RPC retention window (~120,960 ledgers) and no mainnet archive snapshot was obtained. This is a mechanism replay on our contracts, not a state fork.

### 5.3 Local incident tests (`crates/oracle-firewall/tests/incident.rs`, 5 tests)

| Test | What it shows |
|---|---|
| `trace_fixture_matches_documented_provenance` | The hard-coded trace equals the published raw values and timestamps |
| `incident_replay_protected_rejects_while_baseline_pool_is_drained` | Protected `borrow_checked` rejects the inflated borrow (code 12); the unprotected baseline pool pays out 150,000 USDC; honest restore works |
| `single_compromised_source_is_rejected_by_median_deviation_and_spread` | One lying source is rejected (code 11) while the others stay honest |
| `limitation_first_observation_has_no_circuit_breaker` | If the first-ever observation is already inflated, the breaker has no baseline |
| `limitation_sustained_gradual_inflation_passes_step_circuit_breaker` | 26 steps of +20% pass the 25% breaker and reach the inflated price |

### 5.4 Live testnet replay (2026-12-20, 680 s, our own testnet contracts)

1. Attacker deposits 100,000 USTRY in the protected pool and tries to borrow 150,000 USDC at the **honest** price -> rejected **code 15** (`InsufficientCollateral`, 70% LTV cap).
2. All three sources publish **$106.7372830** -> the protected borrow is rejected **code 12** (`CircuitBreaker`); the baseline pool pays out 150,000 USDC.
3. Honest prices are restored -> a 50,000 USDC borrow inside capacity is **accepted** (code 0), then repaid.
4. XLM is crashed 24% to $0.1223104 -> liquidation of 20 USDC succeeds; seize = `ceil(ceil(20 x 1.05) x 10^7 / 1,223,104)` = **171.6943122 XLM** (re-derived independently by `tools/build-manifest.js` and checked by the verifier).
5. Registry maintenance -> protected borrow rejected **code 103** (`OracleUnavailable`); after recovery it is accepted.
6. XLM observations made 301 s old (policy staleness 300 s) -> protected borrow rejected **code 8** (`StaleObservation`).
7. Two direct bypass attempts (the attacker calling `pool.borrow` and `pool.withdraw_collateral` directly without the firewall) landed **FAILED** with no state change.

## 6. Protected vs baseline

Same trace, same attacker, two pools on testnet. Final balances read live from the SACs (tokens):

| Holder | Asset | Start | End | What happened |
|---|---|---:|---:|---|
| Protected pool | USDC | 300,000 | 299,907.34564 | Paid **0** to the attacker; the 92.65436 reduction is a legitimate user loan (112.65436 borrowed, 20 repaid by the liquidator) backed by 828.3056878 XLM collateral |
| Baseline pool | USDC | 200,000 | **50,000** | Paid 150,000 USDC against 100,000 USTRY worth about $105,742 at the honest price |
| Attacker | USDC | 200,000 | **350,000** | +150,000, all from the baseline pool |
| Attacker | USTRY | 200,000 | 0 | 100,000 deposited in each pool |
| Attacker | XLM | 10,000 | 10,000 | Unchanged |
| Protected pool | USTRY | 0 | 100,000 | Collateral held |
| Baseline pool | USTRY | 0 | 100,000 | Collateral held |
| Protected pool | XLM | 200,000 | 200,828.3056878 | Includes 828.3056878 XLM user collateral |
| Baseline pool | XLM | 200,000 | 200,000 | Unchanged |
| Liquidator | XLM | 10,000 | 10,171.6943122 | Seized 171.6943122 XLM |
| Liquidator | USDC | 200,000 | 199,980 | Repaid 20 USDC |
| User | USDC | 10,000 | 10,112.65436 | Legitimate borrow (112.65436) |
| User | XLM | 10,000 | 9,000 | 1,000 deposited; 171.6943122 seized; 828.3056878 still in the pool |
| LP | USDC / XLM / USTRY | 500,000 / 600,000 / 100,000 | unchanged | Liquidity provider |

Firewall final stats: `accepted 7`, `rejected 4`, `price_syncs 3`, `last_reject_code 8`. `last_reject_code` is the last outcome code, not a history - index the `fw,rejected` events instead.

**Why not just use a better oracle?** Oracle providers (Reflector, RedStone, Chainlink, Pyth, Band, DIA) deliver prices; they do not decide whether a price is safe to lend against, and a quorum-wide bad print defeats outlier filters. Blend's oracle slot is immutable after pool creation and its docs already permit adapters. A firewall complements providers and TWAP adapters by enforcing per-asset policy, pool-wide exposure, attestable rejection receipts and a re-runnable evidence harness at the borrow boundary. Full comparison: [`docs/COMPETITIVE_ANALYSIS.md`](docs/COMPETITIVE_ANALYSIS.md).

## 7. Measured results

### 7.1 Tests and generated/replayed cases

- **100 Rust test functions passed, 0 failed, 0 ignored** (`evidence/test_report.json`): guard-core properties 13, guard-core unit 41, adversarial 4, auth 4, flow 8, incident 5, liquidation 6, policy 17, replay 2.
- **25,410 generated or replayed cases** (`evidence/test_report.json` `case_accounting`):

| Source | Cases | Notes |
|---|---:|---|
| Property tests (`guard-core/tests/properties.rs`) | 3,328 | 13 properties x 256 random cases |
| Real-market contract replay (`oracle-firewall/tests/replay.rs`) | 5,020 | 721 real XLM days (2024-12-29 to 2026-12-19) through the real contracts |
| Seeded randomized scenario (`replay.rs`) | 1,200 | 5 users, seed `0x0f1ae5d020260222`, invariants checked after every step |
| Dataset evaluation (`dataset_eval` example) | 15,862 | Real prices plus synthetic fault overlays; see 7.2 |

These count case executions, not unique adversarial scenarios; `docs/METHODOLOGY.md` explains the accounting and caveats.

### 7.2 Real market data and synthetic fault overlays

Data: `data/observations.json`, 721 days with all three venues (Coinbase, Kraken, Binance), 2,163 real daily price observations, fetched 2026-12-19. Daily XLM move: p50 214 bps, p95 888, p99 1,411, max 2,793. Cross-venue spread: p50 7 bps, p95 20, p99 28, max 135.

| Evaluation | Result |
|---|---|
| Legitimate operations on real prices (borrow at 60% LTV, borrow at exact 70% capacity, withdraw to exact 80% threshold) | **2,163 / 2,163 accepted, 0 rejected** |
| Policy boundary (withdraw one e7 unit past the threshold) | 721 / 721 rejected with code 15 as intended |
| Fresh-state snapshots | 721 / 721 accepted |
| Stateful daily chain (one snapshot per daily close) | 712 accepted, **9 rejected** (1.248%): 2025-01-01 to 2025-01-08 and 2026-05-29, genuine daily moves of 2,583 to 3,565 bps. This is the measured false-positive cost of the 25% breaker at daily cadence. |
| Synthetic unsafe overlays on real prices (16 scenarios x 721 days) | **11,536 / 11,536 rejected, 11,536 / 11,536 matched the expected error code** |

| Unsafe scenario | Expected / observed code | Rejected |
|---|---|---:|
| `single_source_pump_2x`, `single_source_pump_10x`, `single_source_pump_100x`, `single_source_dump_1000x`, `mis_scaled_source_decimals_0` | 11 `ConflictingSources` | 721 each |
| `all_source_pump_2x`, `all_source_pump_10x`, `all_source_dump_half` | 12 `CircuitBreaker` | 721 each |
| `stale_61s` | 8 `StaleObservation` | 721 |
| `future_timestamp_5s` | 9 `FutureTimestamp` | 721 |
| `thin_liquidity_below_floor`, `one_thin_source` | 10 `InsufficientLiquidity` | 721 each |
| `quorum_two_sources` | 7 `InsufficientSources` | 721 |
| `zero_price_source` | 2 `NonPositivePrice` | 721 |
| `empty_observation_set` | 5 `NoObservations` | 721 |
| `over_ltv_borrow_71pct` | 15 `InsufficientCollateral` | 721 |

The unsafe scenarios are synthetic faults written by us and layered on real prices; they test the controls, not real attacker behaviour. Micro sanity matrix in `local_bench.json`: 10/10 legitimate borrows accepted, 17/17 unsafe micro-scenarios rejected with the expected code, and the position is unchanged after all rejections.

### 7.3 Local host benchmarks (not testnet fees)

`evidence/benchmarks/local_bench.json`: 15 samples per operation, Soroban native test host, `soroban-sdk` 30.1.0 fee estimate snapshot (mainnet snapshot dated 2026-07-10). These are host-metered costs, not network latency or fees actually charged.

| Operation | CPU instructions baseline -> protected | Ratio | Fee estimate stroops baseline -> protected | Delta |
|---|---:|---:|---:|---:|
| Collateral deposit | 403,247 -> 710,481 | 1.76x | 5,176,074 -> 5,177,227 | +1,153 |
| Borrow (attestable, `borrow_checked`) | 758,835 -> 1,680,809 | 2.21x | 3,709,079 -> 3,717,252 | +8,173 |
| Borrow (strict, inline collateral deposit) | 758,835 -> 2,597,783 | 3.42x | 3,709,079 -> 6,688,483 | +2,979,404 |
| Withdraw with debt | 794,372 -> 1,772,031 | 2.23x | 2,213,837 -> 2,221,654 | +7,817 |
| Withdraw without debt | 794,372 -> 1,343,823 | 1.69x | 2,213,837 -> 2,221,324 | +7,487 |

Caveats (from the file): native-host counters omit Wasm VM instantiation, bytecode reads and transaction size; fee fields are SDK estimates, not charged fees; no wall-clock time is reported; the baseline pools are our own contracts on our own test assets.

### 7.4 Testnet E2E run

`evidence/testnet_e2e.json`: 2026-12-20T09:57:57Z to 10:09:17Z (680 s), against testnet RPC/Horizon.

| Measure | Result |
|---|---|
| Expected-vs-actual checks | **32 / 32** |
| Assertions | **125 / 125** |
| Transactions | 113 entries: 112 submitted (110 SUCCESS + 2 expected FAILED bypasses) + 1 expected rejection verified by simulation (no hash invented) |
| Soroban fees charged | 102 transactions, **62,918,290 stroops = 6.291829 XLM** (includes uploads, deploys, setup and all scenario calls) |
| Classic transactions | 10 change-trust (trustline) transactions |
| Submit-to-confirmation wall time | 112 samples: min 1,236 ms, median **3,497 ms**, p95 **6,017 ms**, max 6,475 ms. Measured by the SDK polling loop on the machine that ran it; includes polling granularity, not validator execution time |
| Simulation wall time | 102 samples: min 536 ms, median 583 ms, p95 883 ms, max 1,123 ms |

### 7.5 Live verifier

`node tools/verify-evidence.js`, verified 2026-12-22T10:00:54.117Z: **141 / 141 checks passed** in 9 groups: `wasm` 3, `manifest` 7, `evidence` 14, `rpc` 3, `chain` 17, `outcome` 70, `state` 19, `lifetime` 4, `historical` 4. It re-hashes local WASM against the chain, re-reads every recorded transaction on RPC or Horizon, checks decoded return values and events against a hash-pinned RPC archive, re-reads final SAC balances, firewall stats, pool liquidity, storage TTLs and the two mainnet incident transactions.

## 8. Verifiable evidence

### One command

```bash
node tools/verify-evidence.js
```

Exit code 0 means every check passed. It overwrites `evidence/verification_report.json` with the run it just performed. It needs network access to `soroban-testnet.stellar.org`, `horizon-testnet.stellar.org` and `horizon.stellar.org` (read-only), and `tools/node_modules` (run `npm ci` in `tools/` first if missing).

### Contracts and WASM

| Contract | Address | WASM SHA-256 | Deploy tx |
|---|---|---|---|
| Oracle registry | `CC5KQZDA5ZQ5RS7AD7ERSJBQ4UFJ45TFE6NNCHA2OGV5QVIT3MX45BPD` | `a68c7a5623786287cb1a543312f0cefe5dc9d6fe4f3d42327f13591b5321e5a8` (11,370 bytes) | `4cdbe194ecaa1867bfedf9f5d47bdb414867cad575b60a86beddb10d4fe255af` |
| Oracle firewall | `CDPZPFQHF5KEOXXV26XGXVHOS26ZQXZLQHYHZNPHEQVXETK5AEMICABN` | `b29c495a3d3cf72e8847f693e40f3cc81306a57eab2bff68adedff6fea3e9e1e` (37,993 bytes) | `985232d20e0fea6dfe750d8b0db83d91cee8559994a7c9a118e64ff7ffc2fa24` |
| Lending pool (protected) | `CC5MUHMA64675MWUSY2SPY6B64YRB5PUT6NT67EIJBU6VF2RPBCYJRE3` | `c13db70be6b2dbf017ea171290045f606dbef3344e9b3867b7eb7a69ead3fac6` (16,220 bytes) | `0946239979e4aad07eefc0078044df621259bb7a02435618018aecd2d132eda8` |
| Lending pool (baseline) | `CCZGBUUJ4AMUFJXU3ZS37AMRHZMLGBRJCQ2IH6H3IMTSBS2MO2WALCQL` | same `lending_pool.wasm` | `33818b70587a897678b566d6a6966e584171ee27971b412148265ea436ae91de` |

WASM upload transactions: registry `3a3b77d834b1513833a9475ff373030d2a1034eac10623ddaef8c9cbc4819788`, pool `b4331f838208d9c27577532af587d1257037d8a44195972be81d618e78ee83a3`, firewall `156268ad68e15eaa00917eaf9458637f050c4524b138370b843327d6a55e6f35`.

### Test assets (our own test SACs - not real XLM, USDC or USTRY)

Issuer/admin account: `GCHYI34R7O2RF3AXKE5H7OFBR63OQOGELY2I5L22KRY6TBIET75XATUH`.

| Asset | Code | SAC address | Deploy tx |
|---|---|---|---|
| Test XLM | `XBGB0XLM` | `CA54HJTZCYWELWTJCD4V25JBEWI33JFEHR3ZJTDSQDABX7LLHXA2MOIR` | `91855d73b989bdf802f5a9d83763f18027cdfb97b6853cd711b2cd3a35938099` |
| Test USDC | `UBGB0USDC` | `CBJBUY2N6UMH2O7VDRYFCVKHFQMU6KTPTXIGOLRVHATTBBTSUZKV3QTY` | `90dab22b548dfdc97afae3a30f8c3b34750e52edac7a131c9463e1df1124065c` |
| Test USTRY | `SBGB0USTRY` | `CDENUOHNBPSZZS6EZIL5UY5KTIMV45L7BMF6W2OCLRHWJXN2H7SIVOPF` | `73c2e6d083db77f515cbb18daad91760a7a1d41407108de9533d8e8fdad033f4` |

### Key testnet transactions

Explorer links use `https://stellar.expert/explorer/testnet/tx/<hash>`.

| What it proves | Tx hash | Ledger | Outcome |
|---|---|---|---:|---|
| Legitimate 60 USDC borrow against 1,000 XLM through the firewall | `0f14826c7512a6c9b52a73a7cc0e9cade1da6f58c62eafa3e9150fc776002c6a` | 6,347,465 | Accepted, code 0, 3 sources |
| Legitimate 100 XLM withdrawal with 60 USDC debt open | `9c48adfd540e71b2cb724908c34f40639cc6d86ae1337e14c07dfcfa88d1284a` | 6,347,468 | Accepted, code 0 |
| Protected 150,000 USDC borrow attempt at honest USTRY ($1.0574264) | `8f364498ee10e09d0d963429f6f22b0bdeb4778701b452b0e68b31e6f02ccf47` | 6,347,474 | Rejected **code 15** (`InsufficientCollateral`) |
| Protected 150,000 USDC borrow after all sources print $106.7372830 | `a80b288fcddc87de3d6b261cd8159ad211a5083b75cd6a8192fba57bbe8faee6` | 6,347,481 | Rejected **code 12** (`CircuitBreaker`) |
| Protected 50,000 USDC borrow after honest prices restored | `673d9bb494196580c5d459ce822b927024456db7beb01a29a5fd629e605f7103` | 6,347,490 | Accepted, code 0 (repaid in the next tx) |
| Baseline pool pays 150,000 USDC against 100,000 USTRY (no guard checks) | `ba013cdf81e10fcafff173fd9761eea64f58940cadb612a736cb2aed33a5ad89` | 6,347,493 | Accepted on baseline pool |
| Liquidation of 20 USDC after a 24% XLM drop; seizes 171.6943122 XLM | `4b0fb655a458f09dd667a3e265c075951fbdb90274130a575d78283783ca2ecf` | 6,347,505 | Accepted, code 0 |
| Protected borrow during registry maintenance | `404095e2f6d16855670204d671eb1747f7ff35eedf873f8dc90ffbc0587b2017` | 6,347,509 | Rejected **code 103** (`OracleUnavailable`) |
| Protected borrow after oracle recovery | `c23d2103be9b7219c4f82179ae9eaf75136e505f17281d498c99850370799d03` | 6,347,521 | Accepted, code 0 |
| Protected borrow with XLM observations 301 s old (policy 300 s) | `264147f877d85b75eb736943cbc05bf8433abfac7fa61ac5873d331601d82550` | 6,347,526 | Rejected **code 8** (`StaleObservation`) |
| Direct pool borrow without the firewall (bypass attempt) | `8f6e243de3beb586fffbb36800477774ed78c1c70fae71f095279956593a8934` | 6,347,530 | **FAILED** (auth), no state change |
| Direct pool withdraw without the firewall (bypass attempt) | `1cbd579369303d13eb65afca17b0df2682477c75d99a23ea50eea2b23805a6ae` | 6,347,531 | **FAILED** (auth), no state change |

### Mainnet incident transactions (read-only verification)

| Tx hash | Ledger | Time (UTC) | Fee charged | Verified facts |
|---|---:|---|---:|---|
| `ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff` | 61,340,384 | 2026-02-22T00:22:09Z | 40,734 stroops | Successful `invoke_host_function` from `GBO7VUL2TOKPWFAWKATIW7K3QYA7WQ63VDY5CAE6AFUUX6BHZBOC2WXC` |
| `3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657` | 61,340,408 | 2026-02-22T00:24:27Z | 532,048 stroops | Same source; the hash printed in SLP-0006 as the exploiter's borrow |

**Attribution caveat:** the postmortems do not print raw transaction hashes. These two were located through Horizon mainnet as successful invocations from the incident source account in the minutes after the last trace observation (00:20:00Z). Calling them the exploit borrows is an attribution from the public timeline; the verifier checks the on-chain facts only. The second hash is independently cited in SLP-0006.

### Evidence lifetime

Testnet RPC retains a rolling window (~120,960 ledgers), so transaction history will be pruned around **2026-12-27**. To keep the evidence verifiable for a month:

- **Raw outcomes archived**: `evidence/rpc_archive.json` holds the RPC responses and decoded outcomes for the 10 key transactions, SHA-256 `1d4a8066ef53c1ec9dc52ffc71860023172185e8794ee7ddfba81397b8b5d356`, pinned in the manifest. The verifier checks its envelope/result XDR byte-for-byte against live Horizon testnet and, while retained, against live RPC.
- **Storage TTL extended to 60 days**: transaction `50b2bf82e3322a733b2025b398fda7f36cd03e23fad128188b4c317dd1fda86e` (ledger 6,362,883, fee 53,289,684 stroops, `ExtendFootprintTTLOp`) extended 20 ledger entries from a minimum of 105,492 ledgers (~6.1 days) to `latest + 1,036,800` ledgers (60 days). Details in `evidence/ttl_extension.json`.
- **Verifier enforces lifetime**: all 20 entries must exist with at least 30 days of ledgers remaining. If less remains, the verifier fails honestly; run `node tools/extend-evidence-ttl.js` (it spends a small testnet fee from the admin key in `testnet-keys/keys.json`), then re-run the verifier.

## 9. Run the dashboard

```bash
node apps/web/server.js
# Oracle firewall dashboard
#   local:   http://127.0.0.1:4173
```

Zero npm dependencies, Node >= 20 (uses global `fetch`). `apps/web` reads the committed evidence files and, for the live panel, performs read-only RPC/Horizon reads at request time.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4173` | Listen port (validated 1-65535) |
| `HOST` | `127.0.0.1` | Bind address. If you expose it, put a rate-limited reverse proxy in front (see `docs/DEMO.md`) |
| `LIVE_CHECKS` | `1` | Set to `0` to disable outgoing live reads; `/api/live` then reports `disabled: true` |
| `LIVE_CACHE_MS` | `20000` | Live-read cache window; invalid values fall back to 20,000 ms |

Routes: `/` (dashboard), `/styles.css`, `/app.js`, `/assets/logo.svg`, `/api/health`, `/api/report` (committed evidence), `/api/live` (live reads; `?refresh=1` bypasses the cache). `GET`/`HEAD` only; other methods return 405. CSP is self-only (`default-src 'self'`), no external fonts or scripts.

What the page shows, top to bottom:

- **Hero** - the headline "The oracle was right. The pool still wasn't safe.", the failure and failed assumption in the lead copy, and four stats from the recorded run (141/141 verifier checks, 125/125 assertions, 112 landed testnet transactions, 0 vs 150,000 USDC paid to the attacker by the protected vs baseline pool).
- **Honesty legend** - every fact is tagged *Recorded*, *Historical fixture*, *Live read* or *Not claimed*.
- **Signal cards + diff strip** - three cards (the failure: the ~100.9x USTRY move; the failed assumption: quorum, median and spread all passed and the borrow was still catastrophic; the intervention: the firewall controls) and a diff strip with the protected pool's USDC left, the baseline pool's USDC left, and the attacker's final USDC.
- **Incident lab** - three tabs: **Attack path** (with a *With firewall* / *Without firewall* toggle), **Forced liquidation**, and **Outage, staleness & bypass**. Each step shows the actual call, the outcome code, the reason, recorded balance snapshots and a link to the transaction when one exists. The historical trace values are labelled as a historical fixture.
- **Invariants** - six control cards (quorum and freshness, outlier and spread rejection, circuit breaker, borrow capacity and exposure, withdraw and liquidation math, fail closed and unbypassable) and the 15 state assertions verified in the report.
- **Real incident** - timeline, the two mainnet transactions with live Horizon read lines, and the attribution caveat.
- **Evidence** - the verifier summary by group, the live chain read panel, the lifetime panel (60-day TTL extension, archive pin, 20 extended ledger entries) and the evidence-file SHA-256 table. A failed live read is displayed as an error, never replaced with recorded values.
- **Metrics, integrate and limitations** - tests and case accounting, dataset evaluation (including the 11,536 synthetic unsafe cases), local host benchmarks with caveats, the testnet run, the developer integration steps and the honest limits.

`node scripts/check-web.js` starts the real server on an ephemeral port with `LIVE_CHECKS=0` and checks static element ids, routes, headers (GET and HEAD), canonical static paths, traversal probes, malformed URLs, method handling, JSON shapes, parity between `/api/report` and the manifest/verifier, and (against a fake `fetch`, no network) single-flight and forced-refresh cooldown in `/api/live`. It currently passes 71 checks.

## 10. Developer integration

The tested pattern is the **guard pattern**: the pool's risk-moving functions require authorisation from a `guard` address; set `guard = firewall`.

| Step | Call |
|---|---|
| 1. Deploy and initialise | `registry.initialize(admin)`, `firewall.initialize(admin, registry)`, `pool.initialize(admin, firewall)` |
| 2. Register sources | `registry.register_source(source_id, publisher)` for each source (1, 2, 3) |
| 3. Set policies | `firewall.set_policy(asset, AssetPolicy { ... })` per asset; validated by `validate_policy` |
| 4. Seed liquidity | `pool.add_liquidity(provider, asset, amount)` |
| 5. Publish prices | `registry.publish(publisher, source_id, asset, price, decimals, timestamp, liquidity_depth_e7)` |
| 6. Bootstrap the accepted price | `firewall.sync_price(asset)` (permissionless, still subject to policy/breaker) |
| 7. User flows | `firewall.deposit`, `firewall.borrow` (strict) or `firewall.borrow_checked` (attestable), `firewall.withdraw`, `pool.repay` directly, `firewall.liquidate` |
| 8. Read-only | `firewall.quote_borrow`, `firewall.health`, `firewall.stats` |

Error codes: 1-25 are `RiskError` (`1 ZeroAmount`, `2 NonPositivePrice`, `3 UnsupportedDecimals`, `4 AssetMismatch`, `5 NoObservations`, `6 TooManySources`, `7 InsufficientSources`, `8 StaleObservation`, `9 FutureTimestamp`, `10 InsufficientLiquidity`, `11 ConflictingSources`, `12 CircuitBreaker`, `13 Overflow`, `14 InvalidPolicy`, `15 InsufficientCollateral`, `16 ExposureExceeded`, `17 NotLiquidatable`, `18 SeizeExceedsCollateral`, `19 UnsupportedAsset`, `20 CollateralDisabled`, `21 BorrowDisabled`, `22 PriceTooSmall`, `23 PositionAssetMismatch`, `24 RepayExceedsDebt`, `25 InvalidTimestamp`); firewall codes are `100 NotInitialized`, `101 AlreadyInitialized`, `102 Unauthorized`, `103 OracleUnavailable`, `104 InvalidOracleResponse`, `105 PoolRejected`, `106 InvalidConfig`, `107 Paused`.

Operational notes: `set_policy` is immediate (no timelock); `set_paused(true)` blocks risk operations while `repay` stays open; registry maintenance produces `OracleUnavailable` and recovers automatically when fresh data returns; `borrow_checked` attests policy rejections only - pool-level failures (`PoolRejected` 105) revert; `liquidate` and `health` use policy parameters without requiring the enable flags (wind-down friendly).

**Blend integration (design, not built).** Blend pools call a single immutable SEP-40 oracle fixed at pool creation. A production integration would wrap the firewall logic in a Blend-compatible oracle adapter or route the pool's risk operations through the firewall. This repository does not ship that adapter and did not call or modify any Blend pool. Steps, Rust and JavaScript examples, event topics and the production checklist are in [`docs/INTEGRATION.md`](docs/INTEGRATION.md); the verified reference implementation of every call is `tools/e2e-testnet.js`.

## 11. Limitations

Full list with tests: [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md). The ones that matter most:

1. **Single admin key.** One key controls registry, firewall policy/oracle/pause and pool guard. No multisig, role separation or timelock. High risk for production.
2. **First observation has no breaker baseline.** If the first-ever accepted price is already manipulated, only quorum, depth floor and LTV constrain it (`limitation_first_observation_has_no_circuit_breaker`).
3. **Gradual inflation passes the single-step breaker.** 26 steps of +20% reach about 100x; the borrow is accepted unless the exposure cap stops it (`limitation_sustained_gradual_inflation_passes_step_circuit_breaker`). No TWAP or cumulative-drift limit exists yet.
4. **A colluding quorum can agree on any price** that passes the breaker and depth floor. Three publishers are not three independent oracles.
5. **Liquidity depth is self-reported** by publishers; a publisher can overstate it.
6. **The breaker has a real false-positive cost.** On 721 daily real XLM closes the 25% breaker rejected 9 days (1.248%) of genuine large moves. Intraday syncing changes which moves are compared.
7. **No external audit, no formal verification, no mainnet deployment, no monitoring or incident runbook.** This is a pre-audit testnet prototype.
8. **Not a drop-in Blend pool.** The guard pattern is demonstrated on our own reference pool; a Blend-compatible adapter is future work.
9. **Replay, not fork.** The victim pool's state is not recoverable; the trace values are real historical values replayed on synthetic contracts, positions and balances. The baseline pool is our own contract, not Blend V2.
10. **Incident attribution and loss figures are third-party.** The two mainnet hashes were located via Horizon from the incident source account in the incident window; the verifier checks transaction facts, not attribution. Loss figures ($10.2M-$10.86M) are quoted, not re-measured.
11. **Synthetic unsafe scenarios were written by us.** 11,536/11,536 rejections show the controls work on those faults; they are not evidence about unknown attack patterns.
12. **Registry accepts non-monotonic timestamps.** An older timestamp can overwrite a slot; it is rejected at use if stale. Future timestamps fail the call.
13. **`Stats.last_reject_code` is last-outcome, not history**, and is reset by accepted operations and `sync_price`.
14. **`borrow_checked` does not attest pool-level failures** (`PoolRejected` 105 reverts), and `liquidate`/`health` ignore the asset enable flags by design.
15. **Evidence depends on public infrastructure and time.** The verifier needs network access to public RPC/Horizon and at least 30 days of TTL remaining; the archive and TTL extension mitigate RPC pruning but the verifier still trusts those endpoints to answer honestly.
16. **Latency figures are wall-clock polling measurements**, not validator execution times. Local benchmark figures are native-host estimates, not testnet or mainnet costs.
17. **Testnet keys are unencrypted** in the gitignored `testnet-keys/keys.json`; they are testnet-only and have no value. Never commit them.
18. **The dashboard is a local tool.** `/api/live?refresh=1` is an unauthenticated cache bypass; bind to loopback or put a rate-limited reverse proxy in front.

## 12. Judging rubric map

Official weights (read 2026-12-21): Working product 30, Innovation 25, Market fit 25, Code quality 20. "Claims the judges can't confirm count as not done." Full mapping in [`docs/HACKATHON_REQUIREMENTS.md`](docs/HACKATHON_REQUIREMENTS.md).

| Criterion | Where to confirm it |
|---|---|
| **Working product (30)** | `node apps/web/server.js` (dashboard, incident lab, live panel); 4 contracts live on testnet; `node tools/verify-evidence.js` -> 141/141; 112 landed testnet txs; protected borrow rejected code 12 while baseline pays 150,000 USDC; attacker gained 0 from the protected pool |
| **Innovation (25)** | In-path economic firewall with combined quorum/freshness/spread/breaker/depth/LTV/exposure/liquidation policy; strict vs attestable borrow with on-chain rejection receipts; hash-pinned live evidence pipeline with 60-day TTL; incident-lab replay separated from synthetic faults |
| **Market fit (25)** | Real 2026-02-22 incident (~$10M+ public estimates, SLP-0006 Final); SDF guidance recommends exactly these controls; targets Stellar lending pools and oracle adapters; guard-pattern integration tested; costs measured (+1.76x to +3.42x instructions, +1,153 to +8,173 stroops on non-strict paths; 6.291829 XLM testnet fees for the whole 102-tx Soroban run) |
| **Code quality (20)** | 100 passing test functions, 25,410 cases, 71 offline dashboard checks, README consistency check (228 checks), CI workflows, 4-crate workspace with a pure `no_std` core, zero-dependency web app, full docs set, honest limitations, hostile final audit and re-audit (9 further dashboard/server defects found and fixed) |

## 13. Repository map

```
apps/web/                    zero-dependency dashboard (server.js, lib/report.js, lib/live.js, public/)
artifacts/wasm/              built WASM pinned by the manifest (oracle_registry, lending_pool, oracle_firewall)
crates/guard-core/           pure no_std risk engine + property and unit tests
crates/oracle-registry/      on-chain publisher registry (get_snapshot)
crates/lending-pool/         reference guarded lending pool
crates/oracle-firewall/      the firewall contract, integration tests, examples (dataset_eval, local_bench)
data/observations.json       real daily XLM prices from Coinbase, Kraken, Binance (721 common days)
docs/RESEARCH.md             circuit, incident, ecosystem, standards, prior art, GO / NO-GO, claim labels
docs/HACKATHON_REQUIREMENTS.md  official rules, compliance checklist, rubric mapping, owner decisions
docs/INCIDENT_ANALYSIS.md    timeline, trace, failed assumptions, replay vs original, open questions
docs/COMPETITIVE_ANALYSIS.md providers, adapters, pool parameters, monitoring vs in-path firewall
docs/THREAT_MODEL.md         threat actors and controls A-H, out of scope, safety boundary
docs/ARCHITECTURE.md         components, entry points, events, error codes, trust boundaries
docs/INVARIANTS.md           precise invariants O-1..O-7, R-1..R-7, S-1..S-8, E-1..E-7 and non-invariants
docs/METHODOLOGY.md          evidence map, real vs synthetic, case accounting, benchmark and verification method
docs/IMPLEMENTATION_PLAN.md  phases, status, remaining work, risks, roadmap
docs/LIMITATIONS.md          every known weakness with the test that demonstrates it
docs/AUDIT.md                earlier internal self-audit A-1..A-16
docs/FINAL_AUDIT.md          hostile final audit: CONFIRMED / NOT REPRODUCED / NEEDS OWNER DECISION
docs/RE_AUDIT.md             re-audit, end-to-end retest, breakage analysis, self-score, N-01..N-09 fixes
docs/INTEGRATION.md          developer integration guide
docs/DEMO.md                 3-minute demo script
docs/assets/logo.svg         logo used by README and dashboard
docs/assets/screenshots/     real 1440 x 1000 PNG captures of the local dashboard
docs/assets/incident-lab.gif real dashboard capture: incident lab, protected vs baseline
evidence/manifest.json       authoritative generated manifest of contracts, txs, assertions, datasets, tests, benchmarks
evidence/testnet_e2e.json    full E2E record (113 tx entries, balances, phases, latency)
evidence/dataset_eval.json   dataset evaluation results
evidence/benchmarks/local_bench.json  host benchmark results
evidence/rpc_archive.json    hash-pinned raw RPC outcomes for the 10 key transactions
evidence/ttl_extension.json  TTL extension transaction and 20 entries
evidence/test_report.json    100-test summary and case accounting
evidence/verification_report.json  last live verifier run (141/141)
evidence/test_run.log        recorded test output
scripts/                     fetch-market-data.js, run-tests-and-collect.js, check-web.js, check-readme.js
tools/                       e2e-testnet.js, build-manifest.js, verify-evidence.js, archive-rpc-evidence.js, extend-evidence-ttl.js
.github/workflows/           ci.yml (offline tests + checks), verify-evidence.yml (manual/scheduled live verification)
SECURITY.md                  security policy and disclosure
.env.example                 non-secret configuration example
```

## 14. Reproduce everything

```bash
# Dashboard (no network needed for /api/report; /api/live needs network)
node apps/web/server.js

# Offline checks
node scripts/check-web.js          # 71 checks, ephemeral port, LIVE_CHECKS=0, fake-fetch live checks
node scripts/check-readme.js       # README claims vs evidence files
for f in tools/*.js scripts/*.js apps/web/server.js apps/web/lib/*.js apps/web/public/app.js; do node --check "$f"; done

# Live verification (read-only network; overwrites evidence/verification_report.json)
(cd tools && npm ci)
node tools/verify-evidence.js

# Rust tests (single-threaded like the recorded run; replay suite takes about 4.5 minutes)
cargo test --workspace -- --test-threads=1

# Dataset evaluation and host benchmarks (rewrite their evidence files)
cargo run -p oracle-firewall --example dataset_eval
cargo run -p oracle-firewall --example local_bench
```

Rebuilding the full testnet evidence is a fresh network run that spends testnet fees and creates new contracts: `node tools/e2e-testnet.js` then `node tools/build-manifest.js` (requires the admin key in `testnet-keys/keys.json` and a funded testnet admin account; see `docs/METHODOLOGY.md` section 7). Do not hand-edit `evidence/manifest.json`: it is generated, and the verifier pins the evidence files it lists.

CI: `.github/workflows/ci.yml` runs the Rust workspace tests, WASM builds, JS syntax checks, the dashboard checks and the README check; `.github/workflows/verify-evidence.yml` runs the live verifier on demand or weekly and uploads the report as an artifact. Observed green on GitHub: `ci` run 51030733883 on commit `9f15c2b` (2026-12-22T10:11:04Z to 10:12:53Z; all three jobs: Rust workspace tests, Demo dashboard offline checks, Evidence tooling syntax), earlier `ci` runs 50817212235 and 50818956743 (2026-12-21), and `verify-evidence` run 50817361156 (2026-12-21), which printed `VERIFIED: 141/141 checks passed` against live endpoints from GitHub's runner and uploaded the report artifact. The only annotations were non-failing Node.js 20 deprecation warnings. Locally, the 2026-12-22 re-audit re-ran the independent verifier (141/141 at 2026-12-22T10:00:54.117Z), the offline checks below (71/71 dashboard, 228/228 README) and the full Rust suite (100 passed, 0 failed, 0 ignored); the three WASM builds previously exited 0 and reproduced the pinned SHA-256 hashes with `STELLAR_CLI_VERSION=30.1.0`, as the SDK requires. Each later push triggers its own `ci` run, so confirm the current HEAD on GitHub Actions before submitting.

## 15. Safety, scope and owner decisions

- **No mainnet transactions.** No third-party protocol was called, modified or targeted. Mainnet access is limited to read-only Horizon queries for the two incident transactions.
- **No real assets.** All test assets are our own testnet SACs. Testnet keys are testnet-only and gitignored.
- **No production-readiness or prevention claim.** This is an unaudited prototype. It does not claim the original exploit would have been prevented.
- **Disclosure.** See [`SECURITY.md`](SECURITY.md).

**Owner decisions still open** (details in [`docs/HACKATHON_REQUIREMENTS.md`](docs/HACKATHON_REQUIREMENTS.md) section 5 and [`docs/FINAL_AUDIT.md`](docs/FINAL_AUDIT.md) section 3):

| ID | Decision | Status / default |
|---|---|---|
| OD-1 | **Repository visibility.** DoraHacks rules require a public repository; this repository is currently private by the owner's instruction. | **Blocking eligibility.** No visibility change is made without explicit owner approval. Command to make it public is in `docs/HACKATHON_REQUIREMENTS.md` section 4. |
| OD-2 | Hosted demo link vs local run command. | Local run command only; rules accept either. |
| OD-3 | Optional 2-4 minute demo video. | Not recorded; script in `docs/DEMO.md`. |
| OD-4 | Evidence TTL renewal if verification happens after about 2027-01-20. | Re-run `node tools/extend-evidence-ttl.js` then the verifier if TTL falls below 30 days. |
| OD-5 | Mainnet deployment / production use. | Not planned; requires audit and hardening first (`docs/IMPLEMENTATION_PLAN.md` section 4). |

## Sources

- Stellar Hacks: Full Orbit rules and page, DoraHacks (fetched 2026-12-21): <https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules>
- Stellar Protocol SLP-0006 (Final, created 2026-05-07): <https://github.com/stellar/stellar-protocol/blob/master/limits/slp-0006.md>
- Stellar Protocol SEP-0040 (Draft, v0.1.0): <https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0040.md>
- BlockSec incident analysis (2026-02-26): <https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain>
- Olympix incident analysis (2026-02): <https://olympix.security/exploits/the-yieldblox-exploit-how-olympix-could-have-prevented-the-10m-loss>
- 0xdefence case study (2026-02-23): <https://github.com/0xEl1yahu/0xdefence-stellar-oracle-manipulation>
- Stellar Developers, Oracle Providers (fetched 2026-12-21): <https://developers.stellar.org/docs/data/oracles/oracle-providers>
- Blend docs, Selecting an Oracle: <https://docs.blend.capital/pool-creators/selecting-an-oracle.md>
- SDF, Stellar DeFi Security Standards and Best Practices: <https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices>
- SDF Soroban Audit Bank: <https://stellar.org/grants-and-funding/soroban-audit-bank>

## License

MIT - see [`LICENSE`](LICENSE).
