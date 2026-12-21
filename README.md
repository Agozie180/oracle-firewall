<p align="center">
  <img src="docs/assets/logo.svg" width="210" alt="Oracle Firewall logo: a shield and firewall bar stopping a manipulated price spike at the boundary while an honest price line passes beneath">
</p>

<h1 align="center">Oracle Firewall</h1>

<p align="center"><strong>An in-path economic firewall for Soroban lending pools that stops oracle manipulation at the borrow, withdraw and liquidation boundary — and leaves receipts you can verify on-chain.</strong></p>

<p align="center">
  <a href="https://stellar.org"><img alt="Stellar Testnet" src="https://img.shields.io/badge/Stellar-Testnet-6366F1?style=for-the-badge&logo=stellar&logoColor=white"></a>
  <img alt="Soroban SDK 30.1.0" src="https://img.shields.io/badge/Soroban_SDK-30.1.0-0EA5E9?style=for-the-badge">
  <img alt="Tests: 100 passing, 25,410 cases" src="https://img.shields.io/badge/tests-100_passing_%C2%B7_25%2C410_cases-16A34A?style=for-the-badge">
  <img alt="Evidence: re-verified on-chain" src="https://img.shields.io/badge/evidence-re--verified_on--chain-2563EB?style=for-the-badge">
  <img alt="Replay: YieldBlox 2026-02-22" src="https://img.shields.io/badge/replay-YieldBlox_%C2%B7_2026--02--22-DC2626?style=for-the-badge">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-22C55E?style=for-the-badge">
</p>

---

## The problem this answers

On **2026-02-22** a thin-market collateral asset (USTRY) on YieldBlox DAO's Blend V2 pool on Stellar was pushed from about **$1.057** to **$106.737** and used as collateral to borrow roughly **61.25M XLM** and **1.0M USDC** — a drain publicly described as about **$10M** ([BlockSec](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain), [Olympix](https://olympix.security/exploits/the-yieldblox-exploit-how-olympix-could-have-prevented-the-10m-loss), [0xdefence case study](https://github.com/0xEl1yahu/0xdefence-stellar-oracle-manipulation), [Stellar SLP-0006](https://github.com/stellar/stellar-protocol/blob/master/limits/slp-0006.md)).

The oracle told the truth about the manipulated market. The lending pool had no way to ask *"is this price economically safe to act on?"*

**Oracle Firewall is that missing layer.** It sits on the critical path between a lending pool and its price sources. A borrow, collateral withdrawal or liquidation only reaches the pool if the price passes a quorum, freshness, cross-source agreement, circuit-breaker, liquidity-depth, LTV and exposure policy, evaluated deterministically inside the contract call. Otherwise the call is rejected before any value moves.

It is not an oracle. It is the guard that decides whether an oracle reading is safe enough to lend against.

## What was actually built

A four-crate Rust workspace targeting Stellar Soroban (**SDK 30.1.0**), with one shared pure-logic core and three contracts:

```
                     ┌──────────────────────────────────────────────────────┐
  publisher keys ───▶│ oracle-registry                                      │
  (3 sources,        │  publishes observations per (asset, source_id)       │
   per asset)        │  get_snapshot(asset) → all source observations       │
                     └──────────────────────────┬───────────────────────────┘
                                                │ get_snapshot
                     ┌──────────────────────────▼───────────────────────────┐
  user / liquidator ▶│ oracle-firewall      (the economic firewall)         │
  (signed calls)     │  deposit · withdraw · borrow · borrow_checked        │
                     │  liquidate · sync_price · quote_borrow               │
                     │  ── guard-core policy checks run here ──             │
                     │  quorum · staleness · spread · deviation             │
                     │  ±25% single-step breaker · depth floor              │
                     │  70% LTV · 80% liq. threshold · 5% bonus             │
                     │  debt cap · pause · storage TTL                      │
                     └───────┬──────────────────────────────────┬───────────┘
                             │ guarded calls                    │ events
                     ┌───────▼──────────────────┐     ("fw","accepted"|"rejected"|
                     │ lending-pool             │      "liq_ok"|"pricesync"|…)
                     │  only the guard may call │
                     │  borrow / withdraw_coll. │◀── pool_baseline is the same
                     │  / liquidate             │    contract with no-op guard
                     └──────────────────────────┘
```

| Crate / path | Role |
|---|---|
| `crates/guard-core` | Pure `no_std` risk engine: fixed-point math, policy validation, quorum/median aggregation, staleness/spread/deviation/depth/circuit-breaker checks, LTV and liquidation math. No Soroban storage, no floating point. |
| `crates/oracle-registry` | Multi-source observation registry with one publisher key per source (`publish`), snapshots (`get_snapshot`), and an admin maintenance switch. |
| `crates/lending-pool` | Minimal collateral/debt pool with a single `guard` address; `borrow`, `withdraw_collateral` and `liquidate` require guard auth. No interest, no bTokens, no flash loans. |
| `crates/oracle-firewall` | The firewall contract and client bindings. Strict entry points (`borrow`, `liquidate`) revert on policy failure; `borrow_checked` returns `Decision { accepted, code, … }`, emits a `("fw","rejected")` receipt and increments `Stats.rejected`. |

Design details are in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), threat assumptions in [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md), data and evaluation method in [`docs/METHODOLOGY.md`](docs/METHODOLOGY.md), and the honest boundary in [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) and [`docs/AUDIT.md`](docs/AUDIT.md).

## Measured on Stellar testnet

Everything below comes from **our own contracts and our own test Stellar Asset Contracts on Stellar testnet**, deployed and exercised by `node tools/e2e-testnet.js` on **2026-12-20** (run 09:57:57Z → 10:09:17Z). No third-party protocol was targeted, no mainnet transaction was submitted, and mainnet was used read-only (Horizon queries for the historical incident transactions).

### Deployed contracts and source of truth

| Contract | Testnet address | WASM SHA-256 (verified live against chain) |
|---|---|---|
| Oracle registry | `CC5KQZDA5ZQ5RS7AD7ERSJBQ4UFJ45TFE6NNCHA2OGV5QVIT3MX45BPD` | `a68c7a5623786287cb1a543312f0cefe5dc9d6fe4f3d42327f13591b5321e5a8` |
| Oracle firewall | `CDPZPFQHF5KEOXXV26XGXVHOS26ZQXZLQHYHZNPHEQVXETK5AEMICABN` | `b29c495a3d3cf72e8847f693e40f3cc81306a57eab2bff68adedff6fea3e9e1e` |
| Lending pool (protected) | `CC5MUHMA64675MWUSY2SPY6B64YRB5PUT6NT67EIJBU6VF2RPBCYJRE3` | `c13db70be6b2dbf017ea171290045f606dbef3344e9b3867b7eb7a69ead3fac6` |
| Lending pool (baseline, no checks) | `CCZGBUUJ4AMUFJXU3ZS37AMRHZMLGBRJCQ2IH6H3IMTSBS2MO2WALCQL` | `c13db70be6b2dbf017ea171290045f606dbef3344e9b3867b7eb7a69ead3fac6` |

Test assets are **our own testnet SACs**, not real assets: `XBGB0XLM` (`CA54HJTZCYWELWTJCD4V25JBEWI33JFEHR3ZJTDSQDABX7LLHXA2MOIR`), `UBGB0USDC` (`CBJBUY2N6UMH2O7VDRYFCVKHFQMU6KTPTXIGOLRVHATTBBTSUZKV3QTY`), `SBGB0USTRY` (`CDENUOHNBPSZZS6EZIL5UY5KTIMV45L7BMF6W2OCLRHWJXN2H7SIVOPF`).

### What happened in the testnet run

| Step | Protected pool (through firewall) | Baseline pool (no oracle/LTV checks) |
|---|---|---|
| Legit user: borrow 60 USDC against collateral | **Accepted** (strict `borrow`), then repaid and withdrew | — |
| Attacker deposits 100,000 USTRY collateral, tries to borrow 150,000 USDC at honest price | **Rejected `code 15`** (InsufficientCollateral: 70% LTV cap) | — |
| All 3 sources publish the incident trace price **$106.7372830** (≈100.9× honest) | Inflated borrow **rejected `code 12`** (circuit breaker, >25% single-step) | With inflated price already published, operator borrows **150,000 USDC successfully** |
| Sources restored to honest **$1.0574264 / $1.0574237** | Attacker borrows 50,000 USDC **within capacity (accepted)**, then repays | — |
| Oracle registry put in maintenance mode | Borrow **rejected `code 103`** (OracleUnavailable); after recovery, 1 USDC borrow **accepted** | — |
| XLM observations aged 301 s against the 300 s testnet staleness policy | Borrow **rejected `code 8`** (StaleObservation) | — |
| XLM price dropped 24%; liquidation of an underwater position | **20 USDC repaid, 171.6943122 XLM seized** (`liq_ok`), healthy-position liquidation rejected `code 17` at simulation | — |
| Direct call to pool `borrow` / `withdraw_collateral` (bypassing guard) | **On-chain FAILED** (auth), no firewall or pool event | — |

**Balance proof (7-decimal test-asset units, read live from the SACs):**

- Baseline pool USDC: **200,000 → 50,000** (the unchecked 150,000 USDC borrow left).
- Protected pool USDC: **300,000 → 299,907.3456400** — none of the 150,000 or 50,000 unsafe borrows moved funds; the only reduction is a separate, legitimate 112.65436 USDC borrow in the liquidation scenario, of which 20 was repaid.
- Attacker USDC: **200,000 → 350,000** (gained 150,000 only from the baseline pool; gained **0** from the protected pool) and attacker USTRY ended at **0** (all posted as collateral).
- Firewall stats after the run: **accepted 7, rejected 4, price_syncs 3**; last rejection `code 8`.

### Fees and latency observed on testnet

- **113 recorded transaction entries**: 112 landed (110 `SUCCESS` + 2 expected-failure bypass attempts) and 1 strict-entry rejection observed only at simulation (no transaction submitted, no hash invented).
- **102 Soroban transactions** with charged-fee records sum to **62,918,290 stroops (6.291829 XLM)** on testnet. 10 classic change-trust transactions were fee-checked through Horizon testnet.
- **Submission → confirmed latency** across 112 landed transactions (wall-clock on this machine, SDK polling loop, testnet congestion included): **p50 3.51 s, p95 6.02 s, min 1.24 s, max 6.48 s**. This is not validator execution time and not a mainnet latency claim.
- Every recorded transaction is re-fetched from testnet RPC and Horizon testnet by the verifier, and the verifier decodes return values and contract events for the 10 designated key transactions.

Key transaction hashes (full hashes, fees, ledgers and per-transaction records are in [`evidence/testnet_e2e.json`](evidence/testnet_e2e.json) and [`evidence/manifest.json`](evidence/manifest.json)):

| What it proves | Transaction |
|---|---|
| Legit strict borrow accepted (60 USDC) | `0f14826c7512a6c9…776002c6a` |
| Withdraw 100 XLM with open debt accepted | `9c48adfd540e71b2…fa88d1284a` |
| Inflated-price borrow rejected by circuit breaker (`code 12`) | `a80b288fcddc87de…bbe8faee6` |
| Honest-price borrow within capacity accepted (50,000 USDC) | `673d9bb494196580…e605f7103` |
| Baseline pool unchecked borrow succeeds (150,000 USDC) | `ba013cdf81e10fca…d33a5ad89` |
| Real liquidation: 20 USDC repaid, 171.6943122 XLM seized | `4b0fb655a458f09d…783ca2ecf` |
| Maintenance rejection (`code 103`) and recovery borrow | `404095e2f6d16855…587b2017` / `c23d2103be9b7219…70799d03` |
| 301 s stale observations rejected (`code 8`) | `264147f877d85b75…d82550` |

## Verify it yourself — one command

```bash
node tools/verify-evidence.js
```

This is the documented verification command. It does **not** trust the evidence files; it reads **live chain state** and exits non-zero on any mismatch. At the recorded verification run it passed **141 / 141 checks** and wrote [`evidence/verification_report.json`](evidence/verification_report.json). It checks:

1. Local evidence-file hashes against `evidence/manifest.json` (editing evidence without regenerating the manifest fails verification), including the RPC archive and TTL-extension record, plus the local WASM artifacts.
2. RPC health, network passphrase and latest ledger.
3. Each deployed contract's **on-chain WASM hash** matches the manifest, and the WASM bytes fetched from chain hash to the same SHA-256 as the committed artifact.
4. Each test asset is a Stellar Asset Contract (`stellar_asset`), with matching name, decimals, admin.
5. **All 112 landed transactions**: while the RPC retains them, `getTransaction(hash)` must return the recorded status and ledger; Horizon testnet must return matching `successful`, ledger and (for Soroban transactions) `fee_charged`. Once a transaction has aged out of the RPC retention window, the RPC must return `NOT_FOUND` with the tx ledger below the RPC's live `oldestLedger`, and Horizon testnet remains the live confirmation source.
6. Decoded **return values and contract events** for 10 key transactions, read from the archived raw RPC responses in `evidence/rpc_archive.json`: the archive is hash-pinned in the manifest, each envelope hashes to its tx hash, and `resultXdr`/`resultMetaXdr` round-trip as canonical XDR. Every run also checks the archive's `envelopeXdr`/`resultXdr` byte-for-byte against **live Horizon testnet**; while the RPC still retains a key transaction, its live response must match the archive on envelope, result, status, ledger, contract events and decoded return value (repeated testnet RPC calls returned the same operation `LedgerEntryChanges` in varying order inside `resultMetaXdr`, so raw meta bytes are informational only). The rejections really returned `accepted=false` with the expected code, strict borrows emitted `("fw","accepted")`, liquidation emitted `("fw","liq_ok")`, and rejected calls emitted **no event from the pool**.
7. Live SAC balances for every recorded final holder, live firewall `stats`, and live pool `liquidity(usdc)` for both pools.
8. Protected-vs-baseline balance assertions (attacker gained 0 from the protected pool, 150,000 from baseline; pools and liquidator reconcile to the raw unit).
9. **Evidence lifetime**: the TTL-extension transaction `50b2bf82…fda86e` is SUCCESS on Horizon testnet (and on RPC while retained), and all **20** ledger entries it extended still exist on-chain with TTL at or above the recorded extended value and **at least 30 days of ledgers remaining**.
10. Historical incident transactions on **Horizon mainnet**: `ae721cac…a31ff` (ledger 61,340,384, 00:22:09Z) and `3e81a3f7…d4657` (ledger 61,340,408, 00:24:27Z) — both successful `invoke_host_function` calls from the incident source account. It also re-observes that the testnet RPC returns `NOT_FOUND` for them (retention).

Rebuild the manifest from the evidence files (reads `evidence/testnet_e2e.json` and refuses a failed run):

```bash
node tools/build-manifest.js
```

### Evidence lifetime — a month or longer

The testnet RPC keeps a rolling window of about **120,960 ledgers (~7 days)**, so a month-long verification lifetime needs two extra steps. Both are plain testnet transactions/tools and are already recorded in the committed evidence:

- **Storage TTL extended to 60 days.** `node tools/extend-evidence-ttl.js` submitted a permissionless `ExtendFootprintTTLOp` testnet transaction [`50b2bf82…fda86e`](https://horizon-testnet.stellar.org/transactions/50b2bf82e3322a733b2025b398fda7f36cd03e23fad128188b4c317dd1fda86e) (ledger 6,362,883, SUCCESS; charged fee 53,289,684 stroops). It extended the **20 existing ledger entries** the verifier reads — 4 contract instances, 3 WASM code entries, 4 pool `Liquidity(asset)` keys, 3 SAC instances and 6 SAC contract balances — to the same `liveUntil` ledger, `latest + 1,036,800` ledgers (60 days at 5 s/ledger). The minimum before was only **105,492 ledgers (~6.1 days)** on the SAC instances. No contract was called and no balance or state value changed; the admin account paid the testnet XLM fee. Classic account trustlines are not subject to contract-data TTL and needed no extension. See [`evidence/ttl_extension.json`](evidence/ttl_extension.json).
- **Raw RPC responses archived before pruning.** `node tools/archive-rpc-evidence.js` captured the raw `getTransaction` responses for the 10 key transactions in [`evidence/rpc_archive.json`](evidence/rpc_archive.json). Horizon keeps full history but does not expose contract events or Soroban return values (`resultMetaXdr`), so the verifier decodes those outcomes from this archive. The archive is not taken on faith: its SHA-256 is recorded in the manifest, its envelope/result XDR must match live Horizon testnet byte-for-byte, and while the RPC still retains each transaction the live RPC response is compared with the archive (envelope, result, status, ledger, events, return value).

**What remains live after the RPC prunes our transactions (around 2026-12-27):** contract identity and on-chain WASM hashes, SAC metadata, every recorded transaction's status/ledger/fee and the historical mainnet transactions on Horizon, SAC balances, firewall stats, pool liquidity, protected-vs-baseline assertions, and remaining storage TTL. **What then relies on the archive:** only the decoded return values and contract events of the 10 key transactions; they are still anchored to live Horizon for envelope, result, status and ledger, but the archive file hash recorded in the manifest is the trust anchor for the event/meta bytes. Re-running `node tools/archive-rpc-evidence.js` after pruning fails rather than overwriting the archive. Re-run `node tools/extend-evidence-ttl.js` whenever remaining TTL approaches 30 days (the verifier requires `>= 518,400` ledgers and reports remaining days; re-extending is permissionless and can be repeated). Details and caveats are in [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md).

## Evaluation — 25,410 meaningful cases, real data separated from synthetic

Rust tests: **100 test functions passing, 0 failed** (`evidence/test_report.json`, `evidence/test_run.log`). Case accounting from that run:

| Evidence block | Cases | What is real and what is synthetic |
|---|---:|---|
| Property tests (`guard-core`, 13 properties × 256) | 3,328 | Generated random inputs to pure math: rounding, overflow, median, monotonicity, thresholds |
| Real-market contract replay | 5,020 | **Real** daily XLM closes and volume from Coinbase, Kraken, Binance (XLMUSDT treated as ≈USD), 721 complete three-venue days **2024-12-29 → 2026-12-19**, executed through the real contracts on the Soroban host |
| Seeded randomized scenario | 1,200 | Random interleavings of deposit/borrow/withdraw/repay/liquidate/pause/sync with accounting invariants checked after every step |
| Dataset-derived evaluation (`evidence/dataset_eval.json`) | 15,862 | Real prices for all legit/boundary/fresh/chain cases; **synthetic fault overlays** for all unsafe cases |
| **Total generated or replayed cases** | **25,410** | Testnet E2E live transactions are counted separately (112 landed) |

### Real price statistics (721 days, 2,163 venue observations)

| Metric | p50 | p95 | p99 | max |
|---|---:|---:|---:|---:|
| Cross-venue spread (bps) | 7 | 20 | 28 | 135 |
| Daily move (bps) | 214 | 888 | 1,411 | 2,793 |

The policy thresholds (500 bps spread, 500 bps deviation, 2,500 bps single-step breaker) sit above normal real-market behaviour, which is why most genuine days pass.

### Results on real prices (not synthetic)

| Evaluation block | Cases | Result |
|---|---:|---|
| Legitimate operations on real daily prices (borrow at 60% LTV, borrow at exact 70% cap, withdraw to exact 80% threshold) | 2,163 | **2,163 accepted, 0 rejected** (false-positive rate 0 on these cases) |
| Policy-boundary operations (one 1e-7 unit past the withdrawal boundary) | 721 | **721 rejected**, all with expected `code 15` |
| Fresh-snapshot checks (snapshot used immediately) | 721 | **721 accepted** |
| Stateful daily chain (one snapshot per daily close, breaker baseline carried forward) | 721 | **712 accepted, 9 rejected `code 12`** → measured false-positive rate **1.248%** at daily cadence |
| Real-market contract replay suite (round-trip borrow/repay/withdraw per day, 4 ops/day) | 5,020 | 721 days, 712 synced, 9 breaker rejections, 2,145 accepted decisions, final user balances restored exactly |

**The 1.248% is a real, measured cost of the 25% single-step breaker**: on 9 of 721 genuine days XLM moved more than 25% between consecutive daily closes. With intraday syncing the steps compared are different; this result is specific to daily cadence.

### Synthetic unsafe scenarios layered on real prices (`max_staleness_secs = 60` for oracle checks)

All **11,536** cases (16 scenarios × 721 days) were rejected with the expected code:

| Synthetic fault | Expected code | Cases | Matched |
|---|---:|---:|---:|
| Single-source pump 2× / 10× / 100×, dump 1000×, mis-scaled decimals | 11 (`SourceDeviation`) | 3,605 | 3,605 |
| All sources pump 2× / 10×, dump half (relative to last accepted) | 12 (`PriceDeviation`) | 2,163 | 2,163 |
| Stale 61 s | 8 (`StaleObservation`) | 721 | 721 |
| Thin liquidity below floor / one thin source | 10 (`InsufficientLiquidity`) | 1,442 | 1,442 |
| Quorum only two sources | 7 (`QuorumNotMet`) | 721 | 721 |
| Future timestamp +5 s | 9 (`FutureTimestamp`) | 721 | 721 |
| Zero price source | 2 (`ZeroPrice`) | 721 | 721 |
| Empty observation set | 5 (`NoObservations`) | 721 | 721 |
| Over-LTV borrow 71% (policy, not oracle) | 15 (`InsufficientCollateral`) | 721 | 721 |

A fixed micro sanity matrix in the benchmark runs 10 legitimate actions (all accepted) and 17 unsafe actions across 12 distinct rejection codes (all rejected); see `evidence/benchmarks/local_bench.json → micro_scenarios`. The YieldBlox incident trace itself ($1.057 → $106.737 USTRY from four raw 21-decimal/14-decimal Reflector values) is replayed in `crates/oracle-firewall/tests/incident.rs`: the manipulated print is rejected `code 12`; the honest restore succeeds; the first-ever observation limitation is tested explicitly.

## Benchmarks — local host cost vs measured testnet fees

`cargo run -p oracle-firewall --example local_bench` (15 samples per operation, Soroban **native test host**, SDK 30.1.0 `env.cost_estimate().fee()` mainnet fee snapshot; medians):

| Operation | Baseline CPU instructions | Protected CPU instructions | Ratio | Fee estimate delta (stroops) | Baseline mem B → protected mem B |
|---|---:|---:|---:|---:|---:|
| Collateral deposit | 403,247 | 710,481 | 1.76× | +1,153 | 116,918 → 223,414 |
| Borrow (`borrow_checked`, 2 oracle reads) | 758,835 | 1,680,809 | 2.21× | +8,173 | 263,977 → 611,806 |
| Strict `borrow` with inline collateral deposit | 758,835 | 2,597,783 | 3.42× | +2,979,404 | 263,977 → 1,023,857 |
| Withdraw with open debt (2 oracle reads) | 794,372 | 1,772,031 | 2.23× | +7,817 | 319,870 → 803,100 |
| Withdraw with zero debt (no oracle read) | 794,372 | 1,343,823 | 1.69× | +7,487 | 319,870 → 590,252 |

**Read these numbers correctly:** they are local host-metered resource counts and SDK fee estimates, **not** mainnet fees and **not** measured network latency. Native-host counters omit Wasm VM instantiation/bytecode reads, and the SDK fee function deliberately overestimates storage rent. The strict inline-deposit row costs more because it bundles a collateral deposit (storage writes + token transfer) into the same call. The *actually charged* testnet fees and *actually observed* confirmation latency are the separate figures reported above, and they are not comparable 1:1 to the fee estimate.

## Reproduce from scratch

```bash
# 1. Rust test suite (100 functions) and collect the report
node scripts/run-tests-and-collect.js          # or: cargo test --workspace

# 2. Replay on real XLM market data (fetches daily candles from 3 public exchanges)
node scripts/fetch-market-data.js
cargo run -p oracle-firewall --example dataset_eval
cargo test -p oracle-firewall --test replay -- --nocapture

# 3. Local host benchmarks
cargo run -p oracle-firewall --example local_bench

# 4. Fresh live testnet run (~11 min, uses funded testnet keys in gitignored testnet-keys/)
node tools/e2e-testnet.js

# 5. While RPC history still retains the new txs: archive outcome evidence, extend storage TTL
node tools/archive-rpc-evidence.js
node tools/extend-evidence-ttl.js

# 6. Rebuild manifest and independently verify against live chain state
node tools/build-manifest.js
node tools/verify-evidence.js
```

Requirements: Rust toolchain with the `wasm32v1-none` target, Node.js 20+, and network access to Stellar testnet RPC/Horizon and the three exchange public APIs.

## Limitations — what this does not claim

This is a testnet prototype with a self-conducted audit, not a production protocol. The full list is in [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md) and [`docs/AUDIT.md`](docs/AUDIT.md); the load-bearing points are:

- **No zero-false-positive claim.** The 25% single-step breaker rejected 9 of 721 genuine daily moves (1.248%) in the stateful daily chain. That is the measured cost of the rule at daily cadence.
- **No universal-prevention claim.** The breaker compares against the last *accepted* price and only limits one step (±25%). A first observation has no baseline (tested: if the first USTRY snapshot is already the inflated $106.7372830, a 150,000 USDC borrow is accepted and initialises the breaker); a gradual ramp of +20% per permissionless sync passes (26 steps tested reach $121.0490409 and the 150k borrow is accepted). An admin debt cap and pause are manual backstops; TWAP and cumulative-drift controls are not implemented.
- **Testnet only.** Contracts and test SACs are ours on Stellar testnet; no third-party protocol was touched, no mainnet transaction was submitted, and no real assets are involved. Incident prices are replayed from public postmortems, not live markets.
- **Historical reconstruction is mechanism-level.** The two mainnet transaction hashes were verified on Horizon mainnet as successful `invoke_host_function` calls from the incident source account in the incident window; attributing them specifically to exploit borrows is based on the public timeline, not postmortem text. The victim pool's ledger state cannot be recovered from current RPC infrastructure (testnet RPC returns `NOT_FOUND`), so this is a replay on our contracts, not a fork.
- **Third-party oracle data is illustrative.** Quorum is role-based in this prototype; `liquidity_depth_e7` is publisher-reported; one admin key controls configuration and there is no on-chain multisig/timelock. Production needs independent feeds, verified depth, separated roles and an external audit.
- **Evidence lifetime is bounded by storage TTL and archive trust.** The committed evidence is set up to stay verifiable for at least 30 days without re-running the E2E: storage entries were extended to 60 days (the verifier fails if any extended entry has fewer than 30 days of ledgers left, so re-run `node tools/extend-evidence-ttl.js`), RPC tx lookups fall back to Horizon testnet after the ~120,960-ledger window, and decoded return values/events after RPC pruning come from `evidence/rpc_archive.json`, whose hash is the trust anchor for `resultMetaXdr` (envelope/result remain live-anchored to Horizon). Without re-extension, entries expire; without the archive, Horizon still verifies transactions but not contract events/return values.
- **Statistics are layered, not independent samples.** 15,862 dataset cases are built on 721 days and count case executions, not independent market regimes; synthetic fault overlays prove the checks fire, not that they cover every manipulation strategy.

## Repository map

| Path | Contents |
|---|---|
| `crates/guard-core` | Pure risk engine + unit/property tests |
| `crates/oracle-registry`, `crates/lending-pool`, `crates/oracle-firewall` | Soroban contracts, integration tests per concern (`flow`, `policy`, `liquidation`, `incident`, `adversarial`, `auth`, `replay`) |
| `artifacts/wasm/*.wasm` | Release WASM artifacts whose hashes are verified on-chain |
| `data/observations.json`, `data/raw/` | Real XLM daily candles (Coinbase, Kraken, Binance) and raw API responses with URLs/status/SHA-256 |
| `scripts/` | `fetch-market-data.js`, `run-tests-and-collect.js` |
| `tools/e2e-testnet.js` | Live testnet run: upload, deploy, test SACs, scenarios, assertions, tx verification |
| `tools/archive-rpc-evidence.js`, `tools/extend-evidence-ttl.js` | Capture raw key-tx RPC responses before pruning; extend live storage TTL to 60 days |
| `tools/build-manifest.js`, `tools/verify-evidence.js` | Manifest builder and independent live-chain verifier (retention-, archive- and TTL-aware) |
| `evidence/` | `manifest.json`, `verification_report.json`, `testnet_e2e.json`, `rpc_archive.json`, `ttl_extension.json`, `dataset_eval.json`, `test_report.json`, `test_run.log`, `benchmarks/local_bench.json` |
| `docs/` | `ARCHITECTURE.md`, `THREAT_MODEL.md`, `METHODOLOGY.md`, `LIMITATIONS.md`, `AUDIT.md`, `assets/logo.svg` |

## Public sources used

- BlockSec — [YieldBlox DAO incident: oracle misconfiguration enabled a ~$10M drain](https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain)
- Olympix — [The YieldBlox exploit: how Olympix could have prevented the $10M loss](https://olympix.security/exploits/the-yieldblox-exploit-how-olympix-could-have-prevented-the-10m-loss)
- 0xdefence — [stellar-oracle-manipulation case study](https://github.com/0xEl1yahu/0xdefence-stellar-oracle-manipulation) (incident report quotes ~61,249,278 XLM and ~1,000,196 USDC)
- Stellar Protocol — [SLP-0006: Freeze YieldBlox Exploit Stellar Accounts](https://github.com/stellar/stellar-protocol/blob/master/limits/slp-0006.md)
- Stellar Horizon mainnet API (historical transaction facts) and Stellar testnet RPC/Horizon (our deployments and transactions)

---

<p align="center"><sub>Built for Stellar · MIT License · Evidence is reproducible with <code>node tools/verify-evidence.js</code></sub></p>
