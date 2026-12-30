<p align="center">
  <img src="docs/assets/logo.svg" width="210" alt="Oracle firewall logo: a shield and firewall bar stopping a manipulated price spike at the boundary while an honest price line passes beneath">
</p>

<h1 align="center">Oracle firewall</h1>

<p align="center"><strong>An in-path economic firewall for Soroban lending pools. It rejects oracle readings that are fresh and correctly reported but not safe to lend against - and leaves on-chain receipts you can verify.</strong></p>

<p align="center">
  <a href="https://stellar.org"><img alt="Stellar Testnet" src="https://img.shields.io/badge/Stellar-Testnet-6366F1?style=for-the-badge&logo=stellar&logoColor=white"></a>
  <img alt="Soroban SDK 30.1.0" src="https://img.shields.io/badge/Soroban_SDK-30.1.0-0EA5E9?style=for-the-badge">
  <img alt="Tests: 116 passing, 25,410 cases" src="https://img.shields.io/badge/tests-116_passing_%C2%B7_25%2C410_cases-16A34A?style=for-the-badge">
  <img alt="Live verification: 141 of 141 checks" src="https://img.shields.io/badge/live_verification-141%2F141-2563EB?style=for-the-badge">
  <img alt="Replay: YieldBlox 2026-02-22" src="https://img.shields.io/badge/replay-YieldBlox_%C2%B7_2026--02--22-DC2626?style=for-the-badge">
  <img alt="Unaudited prototype" src="https://img.shields.io/badge/status-unaudited_prototype-F59E0B?style=for-the-badge">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-22C55E?style=for-the-badge">
</p>

<p align="center"><strong>Built for Stellar Hacks: Full Orbit</strong></p>

**[Watch the demo on YouTube](https://youtu.be/h2cJSEkttzU)** &nbsp; | &nbsp; **[Open the dashboard](https://oracle-firewall.vercel.app/)**

Follow the 150,000 USDC loan request through the price spike, then compare two local pools with different price histories.

## Run it yourself

Use Git and Node.js 24 with npm. No Rust build, browser wallet, operator key or hosted dashboard is required. The last command creates a fresh Stellar testnet account, requests free test XLM from Friendbot and deploys your own single-owner Blend vault. It deposits 100 test XLM, borrows 1 test USDC and withdraws 1 test XLM. **This leaves an open test loan.**

```sh
git clone https://github.com/Agozie180/oracle-firewall.git
cd oracle-firewall
npm ci --prefix tools --ignore-scripts
node tools/judge.js demo
```

The CLI prints explorer links and checks your live Blend shares against the withdrawal receipt. From the same folder:

| Command | Effect |
|---|---|
| `node tools/judge.js status` | Read the deployed code hash, fixed XLM reference, expiry and current shares without signing. |
| `node tools/judge.js renew` | Sign an extension of your own fixed reference to just under 24 hours from now, subject to the vault's checks. |
| `node tools/judge.js demo` | Resume the same run. Settled steps are skipped. |
| `node tools/judge.js demo second` | Start an independent named run. Use the same name after `status` or `renew`. |

Keep `scratch/judge/default/owner.secret` private. It is an unencrypted test-only key saved locally alongside `receipts.json` in a Git-ignored folder. Use one process per name. Your reference starts with 23 hours from the feed timestamp and has no automatic renewal. See [judge instructions and recovery](docs/VAULT.md#judge-workflow) for service dependencies and retries.

For a read-only review of our published run, use `node tools/check-renewal.js` after installation. No account is created.

## Renewable vault build

**30 December 2026 - [Stellar testnet vault](https://stellar.expert/explorer/testnet/contract/CDSS62WMHJEMFJG3GTTDUDIAYEJO4JALC7ZPZE5DJZO64OCXVKGCVK7D).** The owner renewed the fixed XLM reference until 31 December 2026 at 10:35 UTC, deposited 100 XLM, [borrowed 1 USDC](https://stellar.expert/explorer/testnet/tx/d9909529777bf6ebc552e5e240d3f0f4c231c90071ceaeafd1c09dae9d556e8e) and withdrew 1 XLM. An additional 4 USDC borrow and an 80 XLM withdrawal each returned vault error 15. Blend shares stayed unchanged after both failures. The position remained open at verification. The [nine receipts](evidence/renewal/blend.json) include setup and the two expected failures. They are separate from the earlier 131 transactions.

After installing the tools dependencies, run `node tools/check-renewal.js` for recorded checks. Add `--live` to verify transaction inputs, transfers, WASM, the reference and the current position against testnet. This requires retained RPC history and unchanged shares.

The [new vault](crates/blend-vault/src/lib.rs) allows its owner to extend the fixed XLM anchor by calling `renew`. Six [native tests](crates/blend-vault/src/tests.rs) exercise expiry, authorization, renewal, exits and rounding. See the [build and operating instructions](docs/VAULT.md). The historical vault has no renewal method. Its recorded expiry is 28 December at 12:05 UTC. The review firewall's USDC reference has a separate recorded expiry of 12:12:14 UTC that day.

## Isolated testnet review - 27 December 2026

The test badge tracks this branch. The dashboard and live verification badge refer to the original deployment. This branch adds optional two-signer controls to the reference pool and firewall, plus a separate [single-owner Blend vault](crates/blend-vault/src/lib.rs). The vault uses its own policy. It does not route through the reference firewall.

| Scope | Result and evidence |
|---|---|
| 1. Reference price and authorization | **VERIFIED** in [local tests](crates/oracle-firewall/tests/review.rs). A fixed reference bounds both the first reading and cumulative movement until expiry. Missing or expired references fail closed. With review off, a bad first price and compounding moves can pass. [Testnet receipts](evidence/testnet-review/review.json) show both contracts enrolled, a USDC reference set and single-signer changes to that reference and the guard rejected. The two keys were controlled by one test operator. Only USDC was anchored after the scenarios. See [enrollment and renewal](docs/INTEGRATION.md) before using other assets. |
| 2. Reflector | **VERIFIED** for [live quote diagnostics](evidence/testnet-review/blend.json). XLM and USDC returned 0. An absent ticker returned 5, zero maximum age returned 8, a halved anchor returned 12 and an oversized minimum pool balance returned 10. These were read-only calls with changed thresholds. No actual feed spike or liquidity crisis was observed. Pool cash does not measure market depth. The vault bootstraps XLM from the same feed for one day. |
| 3. Blend V2 | **VERIFIED** for the [vault position](evidence/testnet-review/blend.json). Depositing 100 XLM, borrowing 1 USDC and withdrawing 1 XLM succeeded. Borrowing another 4 USDC and withdrawing 80 XLM each failed at the 40% LTV limit (error 15, `limitBorrow` and `limitWithdraw`). Direct calls using the vault as owner failed authorization. Shares stayed unchanged. Earlier failed attempts do not count as limit tests. **BLOCKED** for protocol-wide enforcement. Other accounts can open their own positions. Mandatory coverage requires Blend to enforce the policy at its entry points. |
| 4. Historical state | **BLOCKED** for an exact reconstruction. [The scan](tools/recover-history.js) used Horizon footprints and public ledger changes from 61,340,352 through 61,340,408 in transaction order. It recovered [8 of 22 and 9 of 26 contract entries](evidence/testnet-review/history.json). An archive with the unresolved keys at each transaction boundary or an earlier complete snapshot plus intervening changes is needed. The incident replay is a **simulation**. |
| 5. Fresh deployment | **VERIFIED** with [110 local tests](evidence/testnet-review/test_report.json), [33 scenario comparisons and 174 assertions](evidence/testnet-review/testnet_e2e.json). The runner resumed after 41 settled setup transactions. The 112 base transactions, 14 Blend receipts and 5 review receipts total 131 distinct hashes, including expected failures. The [original evidence](evidence/testnet-review/original-verification.json) separately passed 141/141 checks. |
| 6. Documentation and publication | Review branch `verification/testnet-review-20261226`. The submitted contracts and dashboard remain separate. |

The isolated review firewall is `CDSKE44UWQ7P5WQGE434RLMIY6I3CQND7RTY5WZA7BASAY6PY2NOM5LK`. The vault is `CDC2M4EJUOIRTXKC4ZJ4GDH6RQPYLX7IH4IV7S6S3NA23LMPVAUBIBKZ`. Contract IDs, hashes and ledger numbers are in the linked JSON files.

Run from the repository root with Node 24. The last command requires the public testnet RPC to retain the transactions.

```sh
npm ci --prefix tools
node tools/check-testnet-review.js
node tools/check-testnet-review.js --live
```

## Evidence at a glance

**Original deployment, 22 December 2026.** The [testnet run](evidence/testnet_e2e.json) ran from 17:14:32 to 17:25:55 UTC. The [original verifier](evidence/verification_report.json) passed 141/141 at 18:46:39 UTC. The [26 December recheck](evidence/review/verification_report.json) at 16:54:50 UTC and [27 December recheck](evidence/testnet-review/original-verification.json) at 12:12:44 UTC each passed 141/141 against the same deployment.

**Separate builds.** The [26 December build](docs/FOLLOW_UP.md) tested liquidation rounding. The 27 December run above tested a different build before enrollment. Use `node tools/e2e-testnet.js --fresh-build` after rebuilding all three contracts to test this version separately.

| What to verify | Result | Records |
|---|---|---|
| Current Rust workspace | 116 tests passed, 0 failed. The suite includes six native vault tests, the liquidation rounding regression and five optional review tests. | [Test report](evidence/renewal/test_report.json) and [raw log](evidence/renewal/test_run.log) |
| Local price-history comparison | Both pools rejected 150,000 USDC at the honest price. After the jump, the pool with price history paid 0 USDC (code 12). The other paid 150,000 USDC. | [Balances and decisions](evidence/review/records.json) and [test code](crates/oracle-firewall/tests/incident.rs) |
| Market replay | The stateful breaker rejected 9 of 721 days. The 25,410 case executions include repeated inputs and synthetic scenarios. | [Dataset evaluation](evidence/review/dataset_eval.json) |
| Recorded Stellar testnet deployment | 141/141 checks passed in the 26 December 2026 recheck of the 22 December deployment. The protected borrow returned code 12. An operator authorized the baseline transfer directly. | [Verification report](evidence/review/verification_report.json) and [transaction receipts](evidence/testnet_e2e.json) |

The recorded deployment predates the source-ID and withdrawal fixes. The dashboard screenshots show the earlier 100-test run. The local comparison isolates the effect of price history. The operator transfer alone cannot establish that effect.

Run `node tools/check-review.js` offline to check the records against the logs and hashes. See the [review and reproduction steps](docs/REVIEW.md) for the full test and live verification commands.

---

## Screenshots

Captures from the 22 December 2026 version of the local dashboard (`node apps/web/server.js`) with the committed testnet evidence loaded. The read-only live panel is fetched from public Stellar endpoints at capture time, so its values change between runs. Screenshots are 1440 x 1000. The capture command and requirements are documented in `docs/DEMO.md`.

![Dashboard hero: "The oracle was right. The pool still wasn't safe." beside recorded testnet stats (141 of 141 verifier checks, 126 of 126 assertions, 112 submitted transactions, 0 vs 150,000 USDC paid to the attacker)](docs/assets/screenshots/01-dashboard-hero.png)

*Hero and honesty legend: each fact is labelled Recorded, Historical fixture, Live read or Not claimed.*

![Incident lab, With firewall selected: the circuit breaker rejects the inflated-price borrow with code 12 on a recorded testnet transaction](docs/assets/screenshots/02-incident-lab-protected.png)

*Incident lab, With firewall: all three sources print $106.7372830 and the protected borrow is rejected with `CircuitBreaker` (code 12), leaving a real testnet transaction hash.*

![Evidence panel: 141 of 141 verification checks beside the live chain read panel showing testnet RPC health, latest ledger and extended storage entries](docs/assets/screenshots/03-evidence-live-read.png)

*Evidence: verification checks by group beside the live read-only chain panel. The live value shown is the capture-time reading, not a fixed claim.*

![Historical dashboard results: 100 Rust test functions, 25,410 layered cases, 721 real XLM days, and dataset evaluation counts with 9 stateful breaker rejections out of 721 disclosed](docs/assets/screenshots/04-measured-results.png)

*Measured: tests, case accounting and the real-market dataset evaluation, including the 9 genuine daily moves rejected by the 25% breaker (1.248% false-positive cost at daily cadence).*

### Incident lab GIF

![Animated incident lab: all three sources print the manipulated USTRY price, the firewall rejects the borrow with code 12, the operator-authorized baseline pool pays out 150,000 USDC, and the animation rounds the protected balance to about 300,000 USDC vs 50,000 in the baseline pool](docs/assets/incident-lab.gif)

*Attack path in recorded order: manipulation -> With firewall rejects (code 12) -> Without firewall pays 150,000 USDC -> final balances. The exact recorded closing balances were 299,907.34564 and 50,000 USDC. These are synthetic project contracts and test assets, not a reconstruction of the victim pool.*

---

## Start here

| I want to... | Do this |
|---|---|
| **See the product** | `node apps/web/server.js` then open <http://127.0.0.1:4173> (zero npm dependencies, Node >= 20) |
| **See the product without running it** | [Screenshots](#screenshots) and the [incident lab GIF](#incident-lab-gif) - real captures of the local dashboard |
| **Verify the on-chain claims myself** | `node tools/verify-evidence.js` - recorded run: **141 / 141 checks passed** against live Stellar testnet RPC/Horizon and mainnet Horizon (`evidence/verification_report.json`) |
| **Check the dashboard offline** | `node scripts/check-web.js` - **73 checks passed** (static id cross-check, HTTP smoke, manifest/verifier parity and fake-fetch live-coalescing checks, no network) |
| **Check this README against the evidence** | `node scripts/check-readme.js` - every id, hash and headline number below is checked against `evidence/` |
| **See the testnet contracts** | [Contracts and WASM](#contracts-and-wasm) - 4 contracts, 3 test SACs, 112 submitted transactions |
| **Watch a 3-minute walkthrough script** | [`docs/DEMO.md`](docs/DEMO.md) |
| **Understand the incident** | [`docs/INCIDENT_ANALYSIS.md`](docs/INCIDENT_ANALYSIS.md) and [`docs/RESEARCH.md`](docs/RESEARCH.md) |
| **Integrate it** | [`docs/INTEGRATION.md`](docs/INTEGRATION.md) |
| **Read the evidence manifest** | [`evidence/manifest.json`](evidence/manifest.json) |
| **See what is wrong or missing** | [Limitations](#11-limitations), [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md), [`docs/FINAL_AUDIT.md`](docs/FINAL_AUDIT.md), [`docs/RE_AUDIT.md`](docs/RE_AUDIT.md) |

### Read this first (honesty box)

- **Testnet only.** The four original contracts were deployed on Stellar **testnet** using our own test asset contracts (`XSQH4XLM`, `USQH4USDC`, `SSQH4USTRY`). No real XLM, USDC or USTRY is involved, and no mainnet transaction was ever sent by this project.
- **Unaudited prototype, not production-ready.** There has been no external audit or formal verification. The README, `SECURITY.md`, the dashboard and `docs/LIMITATIONS.md` say so.
- **Mechanism replay, not a fork.** The 2026-02-22 incident is replayed with the published USTRY price trace on our own contracts. We do not claim the original exploit would have been prevented, and the later Blend testnet vault is separate from this simulation.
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
9. **Liquidation bounds** - only strictly underwater positions, `repay <= debt`, and `seize <= collateral`, with debt valued upward and the final collateral payout rounded down.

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
| accounting + tokens |                   | XSQH4XLM / USQH4USDC / .. |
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

**Trust boundary.** The pool trusts its `guard` address; the firewall trusts the registry's snapshot shape and validates every value; publishers are trusted only up to the quorum and policy caps. The original deployment uses a single admin key (see [Limitations](#11-limitations)).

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
| Historical mainnet transactions | Verified at ledgers 61,340,384 and 61,340,408 against the Stellar history archive and Horizon |
| Mainnet transaction metadata | Decoded both archived ledgers. Their headers and transaction results matched Stellar history byte for byte. See the [archive checks](docs/INCIDENT_ANALYSIS.md#mainnet-archive-checks). |
| Exact historical victim-pool reconstruction | **Not yet verified.** The replay uses our own contracts and synthetic positions. |

[SLP-0006](https://github.com/stellar/stellar-protocol/blob/master/limits/slp-0006.md) identifies the [transaction at ledger 61,340,408](https://horizon.stellar.org/transactions/3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657) as the XLM borrow. The earlier transaction is a separate invocation from the same account. The public [mainnet checkpoint ending at 61,340,415](https://history.stellar.org/prd/core-live/core_live_001/history/03/a7/fa/history-03a7faff.json) covers both ledgers. Its closing state is later than the borrow.

To check the records from the repository root, install the pinned dependencies with `npm ci --prefix tools` and run [`node tools/check-history.js`](tools/check-history.js). This read-only check compares the archived ledger headers and result sets with their recorded hashes, checks transaction status, fees and close times, and compares both transaction results byte for byte with Horizon.

An exact reconstruction would require the deployed contract code and the pool, position and oracle state immediately before the borrow, including any earlier changes in the same ledger. We have not reproduced that state or matched the resulting balance changes. The earlier checkpoint and all 57 subsequent ledger files through the borrow were located. Only the two incident metadata files were decoded in this review.

### 5.3 Local incident tests (`crates/oracle-firewall/tests/incident.rs`, 6 tests)

The five recorded tests below are joined by `matched_price_history_control`. With identical collateral, liquidity and loan terms, both arms reject 150,000 USDC at the honest price. After the jump, the arm with an accepted USTRY price rejects the loan and the arm without history pays it. Both execute the same firewall code.

| Test | What it shows |
|---|---|
| `trace_fixture_matches_documented_provenance` | The hard-coded trace equals the published raw values and timestamps |
| `incident_replay_protected_rejects_while_baseline_pool_is_drained` | Protected `borrow_checked` rejects the inflated borrow (code 12); the operator-authorized baseline pool pays out 150,000 USDC; honest restore works |
| `single_compromised_source_is_rejected_by_median_deviation_and_spread` | One lying source is rejected (code 11) while the others stay honest |
| `limitation_first_observation_has_no_circuit_breaker` | If the first-ever observation is already inflated, the breaker has no baseline |
| `limitation_sustained_gradual_inflation_passes_step_circuit_breaker` | 26 steps of +20% pass the 25% breaker and reach the inflated price |

### 5.4 Live testnet replay (2026-12-22, 682.6 s, our own testnet contracts)

1. Attacker deposits 100,000 USTRY in the protected pool and tries to borrow 150,000 USDC at the **honest** price -> rejected **code 15** (`InsufficientCollateral`, 70% LTV cap).
2. All three sources publish **$106.7372830** -> the protected borrow is rejected **code 12** (`CircuitBreaker`); the operator authorizes a 150,000 USDC baseline payout without a price check.
3. Honest prices are restored -> a 50,000 USDC borrow inside capacity is **accepted** (code 0), then repaid.
4. In the original deployment, XLM is crashed 24% to $0.1223104 -> liquidation of 20 USDC succeeds; seize = `ceil(ceil(20 x 1.05) x 10^7 / 1,223,104)` = **171.6943122 XLM** (re-derived independently by `tools/build-manifest.js` and checked by the verifier).
5. Registry maintenance -> protected borrow rejected **code 103** (`OracleUnavailable`); after recovery it is accepted.
6. XLM observations made 301 s old (policy staleness 300 s) -> protected borrow rejected **code 8** (`StaleObservation`).
7. Two direct bypass attempts (the attacker calling `pool.borrow` and `pool.withdraw_collateral` directly without the firewall) landed **FAILED** with no state change.

## 6. Protected vs baseline

The testnet baseline requires operator authorization and skips all price, LTV and exposure checks. The operator could authorize the same payout at the honest price. The fairer comparison is the local [`matched_price_history_control`](crates/oracle-firewall/tests/incident.rs), which holds the loan terms and firewall code constant and varies only accepted price history.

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

- **Current workspace** - [116 tests passed](evidence/renewal/test_report.json), 0 failed, 0 ignored.
- **Historical review, 26 December** - [104 tests passed](evidence/review/test_report.json) before the [rounding regression](docs/FOLLOW_UP.md) and [five review tests](crates/oracle-firewall/tests/review.rs).
- **Earlier dashboard run** - **100 Rust test functions passed, 0 failed, 0 ignored** (`evidence/test_report.json`): guard-core properties 13, guard-core unit 41, adversarial 4, auth 4, flow 8, incident 5, liquidation 6, policy 17, replay 2.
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

`evidence/testnet_e2e.json`: 2026-12-22T17:14:32.760Z to 17:25:55Z (682.6 s), against testnet RPC/Horizon.

| Measure | Result |
|---|---|
| Expected-vs-actual checks | **32 / 32** |
| Assertions | **126 / 126** |
| Transactions | 113 records: 112 submitted transactions plus 1 expected rejection observed at simulation (not submitted); the submitted set includes 2 expected FAILED direct-bypass calls |
| Soroban fees charged | 102 fee records total **282,290,520,876 stroops = 28,229.052088 XLM**, aggregated from recorded Horizon fee fields. This is a large testnet cost, not a typical per-run estimate; see the recorded fee-bump handling in `tools/e2e-testnet.js` |
| Classic transactions | 10 change-trust (trustline) transactions |
| Submit-to-confirmation wall time | 112 samples: min 1,524 ms, median **3,345 ms**, p95 **5,890 ms**, max 9,519 ms. Measured by the SDK polling loop on the machine that ran it; includes polling granularity, not validator execution time |
| Simulation wall time | 102 samples; median 545 ms, p95 576 ms |

### 7.5 Live verifier

`node tools/verify-evidence.js`, verified 2026-12-22T18:46:39.563Z: **141 / 141 checks passed** in 9 groups: `wasm` 3, `manifest` 7, `evidence` 14, `rpc` 3, `chain` 17, `outcome` 70, `state` 19, `lifetime` 4, `historical` 4. It re-hashes local WASM against the chain, re-reads recorded transactions on RPC or Horizon, checks decoded return values and events against a hash-pinned RPC archive, and re-reads balances, firewall stats, pool liquidity, storage TTLs and the two mainnet incident transactions.

## 8. Verifiable evidence

### One command

```bash
node tools/verify-evidence.js
```

Exit code 0 means every check passed. It overwrites `evidence/verification_report.json` with the run it just performed. It needs network access to `soroban-testnet.stellar.org`, `horizon-testnet.stellar.org` and `horizon.stellar.org` (read-only), and `tools/node_modules` (run `npm ci` in `tools/` first if missing).

### Contracts and WASM

| Contract | Address | WASM SHA-256 | Deploy tx |
|---|---|---|---|
| Oracle registry | `CCR3MEUMKLGY7JQQ3WNKVIBBNV7KPJRPM6G3MLGKIEQCMEWGX35BHYAE` | `111f26bcee9a5da7f7ed42d9a9b274e781a35709f68fc6ea9a321bfa0f19870f` (11,649 bytes) | `b3fd940dc96beadb5c8e99c775e6c844af78922705450982dfedb3d17edb9a9f` |
| Oracle firewall | `CCA2SSJJLHO4GPQUD2KUYW6WGYB7DK6EINZQOT4AA7Y32KPHUNKHTU2X` | `b29c495a3d3cf72e8847f693e40f3cc81306a57eab2bff68adedff6fea3e9e1e` (37,993 bytes) | `1f8cadf46983e8e00078e9c94046644e7787bde2b00e513ff5276f88e3eac5bd` |
| Lending pool (protected) | `CDDYAXGWNKJQ7X7YAOHOQSG7AJ76OD6F7BG3227SV5NKFHGASNHZYO4J` | `4e449760951d9dd8a0da6d270f7b4b5d65510e54032bdc23822059e98b36aff9` (16,409 bytes) | `f7c24f5d4e72b29d3ace47d857ef4711e032d49e7c6f331882ef670463e48091` |
| Lending pool (baseline) | `CC76QT35TGZRJK3R6EM6DLWFSZICWQ2OUYNLVINOLT32CURAMHG5HENT` | same `lending_pool.wasm` | `b25e926763624e79478d37f6f9c720727e223c7bec65515936b02bb3933464c5` |

WASM upload transactions: registry `7ed78351eb5043b84a1ff98f7907e79f903b39540d3835a9649f4595c76933e8`, pool `3cdd5b3038f4a476219ce0e98f266d0cd096f03e7d659f7a43c3e7f186ac3467`, firewall `a5b60964c03369799a699f723c3ff5378c86cc0b5786e15c95330d397df27178`.

### Test assets (our own test SACs - not real XLM, USDC or USTRY)

Issuer/admin account: `GCHYI34R7O2RF3AXKE5H7OFBR63OQOGELY2I5L22KRY6TBIET75XATUH`.

| Asset | Code | SAC address | Deploy tx |
|---|---|---|---|
| Test XLM | `XSQH4XLM` | `CCCBIXTCRXTLHXKUCBPC7PX6VDRR3KAZDDU6ZWDGWTGEJUY2YKVION6K` | `5a8740b6de4ba9cf063bbc4fcd8f5020c1b9728a80753f7aa18c2d730cf07c6b` |
| Test USDC | `USQH4USDC` | `CBN44AW2ZOIPQ4B4BURJGBTYSQKOFEAZ7EKGX3KSVBMQUD2JJZTUXHOI` | `ff1a07fff60392b632b18f9131d3bf3c79ac6a5cfe6d4ab084234f3058834980` |
| Test USTRY | `SSQH4USTRY` | `CCVRXHDOLCX7QAX5BLBL33BKGD4RGWBLHILUGN5BBRVZI3XVU5XYWIOZ` | `e2743e0e59a5983f54cd219e047daf21eb21287de8e9ebf93aec545ab995772e` |

### Key testnet transactions

Explorer links use `https://stellar.expert/explorer/testnet/tx/<hash>`.

| What it proves | Tx hash | Ledger | Outcome |
|---|---|---|---:|---|
| Legitimate 60 USDC borrow against 1,000 XLM through the firewall | `322815b410bb1a0b2a87e951e5c378497e9a0f9e03c23c99823bdfa63fb0427b` | 6,387,266 | Accepted, code 0, 3 sources |
| Legitimate 100 XLM withdrawal with 60 USDC debt open | `4556cdd04c2acdd0612e713fa6a9f53fa2dfd7fbce417064362e7b2b0e079786` | 6,387,269 | Accepted, code 0 |
| Protected 150,000 USDC borrow attempt at honest USTRY ($1.0574264) | `8a44e998b8d1a629aec679a032aa2f4188a398eb70a8e7c08b0fdd4c9e7f0e9c` | 6,387,275 | Rejected by contract, code 15 (`InsufficientCollateral`) |
| Protected 150,000 USDC borrow after all sources print $106.7372830 | `9aaec4c23f593a12bddfdd183266edf4310ea9077c9c7b4d92c140c2def6a2c8` | 6,387,282 | Rejected by contract, code 12 (`CircuitBreaker`) |
| Protected 50,000 USDC borrow after honest prices restored | `bad62f8d8c2b3c5536368a9f1378d043b95cd5d156ad2a4a967fc3a962a5864e` | 6,387,291 | Accepted, code 0 (repaid in the next tx) |
| Baseline pool pays 150,000 USDC against 100,000 USTRY (operator-authorized, no price or LTV checks) | `0fa063ef9a6756c2c94310fbc0b93b7ae92f998245db7efaf90b0978b9dc4ede` | 6,387,294 | Accepted on baseline pool |
| Liquidation of 20 USDC after a 24% XLM drop; seizes 171.6943122 XLM | `fcd4b759d45b07b07bc969a498cc4b3db6cc9b38187b2649137fd251ff6d7474` | 6,387,306 | Accepted, code 0 |
| Protected borrow during registry maintenance | `15d04bd8755ed371885326a36d38e50e04134bc608a0ca878ec1a0d5e6739337` | 6,387,310 | Rejected, code 103 (`OracleUnavailable`) |
| Protected borrow after oracle recovery | `0d32559e1898da19d430a3137998f13b1ef09f9031bea98cb1c95c1844e00e48` | 6,387,321 | Accepted, code 0 |
| Protected borrow with XLM observations 301 s old (policy 300 s) | `035ad611007670842e5befbf17552168e6896d127728958d8935818420bc3e29` | 6,387,326 | Rejected, code 8 (`StaleObservation`) |
| Direct pool borrow without the firewall (bypass attempt) | `1b038d24c81ca22a831bc3a6af1c9a381f33518a336dcfdb937fbe04e23bff59` | 6,387,330 | `FAILED` (auth), no state change |
| Direct pool withdraw without the firewall (bypass attempt) | `24e6f52a8d64810481e29a08e94daf97681655b77467a57d14fc20fd2a50b048` | 6,387,331 | `FAILED` (auth), no state change |

### Mainnet incident transactions (read-only verification)

| Tx hash | Ledger | Time (UTC) | Fee charged | Verified facts |
|---|---:|---|---:|---|
| `ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff` | 61,340,384 | 2026-02-22T00:22:09Z | 40,734 stroops | Successful `invoke_host_function` from `GBO7VUL2TOKPWFAWKATIW7K3QYA7WQ63VDY5CAE6AFUUX6BHZBOC2WXC` |
| `3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657` | 61,340,408 | 2026-02-22T00:24:27Z | 532,048 stroops | Same source; the hash printed in SLP-0006 as the exploiter's borrow |

**Attribution caveat:** the postmortems do not print raw transaction hashes. These two were located through Horizon mainnet as successful invocations from the incident source account in the minutes after the last trace observation (00:20:00Z). Calling them the exploit borrows is an attribution from the public timeline; the verifier checks the on-chain facts only. The second hash is independently cited in SLP-0006.

### Evidence lifetime

Testnet RPC retains a rolling window (~120,960 ledgers). Old Soroban return values/events rely on the archived raw RPC response after that endpoint prunes them; Horizon remains the live source for transaction status and result XDR.

- **Raw outcomes archived**: `evidence/rpc_archive.json` holds 10 key Soroban RPC responses; SHA-256 `aa7c5816670204dd50f86027674d04b365a68e17064382b39915302ca7ab7f75`, pinned in the manifest. The verifier anchors envelope/result XDR to live Horizon and compares the raw RPC response while retained.
- **Storage TTL extended to 60 days**: transaction `b13a5765ac615ea07eebdbb4c8b7c9937832a35758504ed093c30db34b0e7172` (ledger 6,387,528) extended 20 ledger entries to 1,036,800 ledgers. Horizon reports a charged fee of **25,012,362,111 stroops (2,501.2362111 XLM)**; this is a substantial testnet cost. See `evidence/ttl_extension.json`.
- **Verifier enforces lifetime**: all 20 entries must exist with at least 30 days of ledgers remaining. If less remains, the verifier fails; run `node tools/extend-evidence-ttl.js` only after reviewing its simulated fee and funding the testnet admin account, then re-run the verifier.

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

 - **Hero** - the headline "The oracle was right. The pool still wasn't safe.", the failure and failed assumption in the lead copy, and four stats from the recorded run (141/141 verifier checks, 126/126 assertions, 112 submitted testnet transactions, 0 vs 150,000 USDC paid to the attacker by the protected vs baseline pool).
- **Honesty legend** - every fact is tagged *Recorded*, *Historical fixture*, *Live read* or *Not claimed*.
- **Signal cards + diff strip** - three cards (the failure: the ~100.9x USTRY move; the failed assumption: quorum, median and spread all passed and the borrow was still catastrophic; the intervention: the firewall controls) and a diff strip with the protected pool's USDC left, the baseline pool's USDC left, and the attacker's final USDC.
- **Incident lab** - three tabs: **Attack path** (with a *With firewall* / *Without firewall* toggle), **Forced liquidation**, and **Outage, staleness & bypass**. Each step shows the actual call, the outcome code, the reason, recorded balance snapshots and a link to the transaction when one exists. The historical trace values are labelled as a historical fixture.
- **Invariants** - six control cards (quorum and freshness, outlier and spread rejection, circuit breaker, borrow capacity and exposure, withdraw and liquidation math, fail closed and unbypassable) and the 15 state assertions verified in the report.
- **Real incident** - timeline, the two mainnet transactions with live Horizon read lines, and the attribution caveat.
- **Evidence** - the verifier summary by group, the live chain read panel, the lifetime panel (60-day TTL extension, archive pin, 20 extended ledger entries) and the evidence-file SHA-256 table. A failed live read is displayed as an error, never replaced with recorded values.
- **Metrics and integration** - tests and case accounting, dataset evaluation (including the 11,536 synthetic unsafe cases), local host benchmarks with caveats, the testnet run and the developer integration steps.

`node scripts/check-web.js` starts the real server on an ephemeral port with `LIVE_CHECKS=0` and checks static element ids, routes, headers (GET and HEAD), canonical static paths, traversal probes, malformed URLs, method handling, JSON shapes, parity between `/api/report` and the manifest/verifier, and (against a fake `fetch`, no network) single-flight and forced-refresh cooldown in `/api/live`. It currently passes 73 checks.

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

Error codes: 1-25 are `RiskError` (`1 ZeroAmount`, `2 NonPositivePrice`, `3 UnsupportedDecimals`, `4 AssetMismatch`, `5 NoObservations`, `6 TooManySources`, `7 InsufficientSources`, `8 StaleObservation`, `9 FutureTimestamp`, `10 InsufficientLiquidity`, `11 ConflictingSources`, `12 CircuitBreaker`, `13 Overflow`, `14 InvalidPolicy`, `15 InsufficientCollateral`, `16 ExposureExceeded`, `17 NotLiquidatable`, `18 SeizeExceedsCollateral`, `19 UnsupportedAsset`, `20 CollateralDisabled`, `21 BorrowDisabled`, `22 PriceTooSmall`, `23 PositionAssetMismatch`, `24 RepayExceedsDebt`, `25 InvalidTimestamp`); firewall codes are `100 NotInitialized`, `101 AlreadyInitialized`, `102 Unauthorized`, `103 OracleUnavailable`, `104 InvalidOracleResponse`, `105 PoolRejected`, `106 InvalidConfig`, `107 Paused`, and, in review-enabled builds, `108 ReferenceUnavailable`.

Operational notes: `set_policy` is immediate (no timelock); `set_paused(true)` blocks risk operations while `repay` stays open; registry maintenance produces `OracleUnavailable` and recovers automatically when fresh data returns; `borrow_checked` attests policy rejections only - pool-level failures (`PoolRejected` 105) revert; `liquidate` and `health` use policy parameters without requiring the enable flags (wind-down friendly).

**Blend integration.** The [testnet vault](tools/blend-testnet.js) calls Blend directly for its own position. A pool-wide oracle adapter remains future work. See the [integration guide](docs/INTEGRATION.md).

## 11. Limitations

**Boring on purpose**

### Limitations and things this does not claim

Full list with tests: [`docs/LIMITATIONS.md`](docs/LIMITATIONS.md). The following limits describe the submitted deployment with review disabled.

1. **Single admin key.** One key controls registry, firewall policy/oracle/pause and pool guard. No multisig, role separation or timelock. High risk for production.
2. **First observation has no breaker baseline.** If the first-ever accepted price is already manipulated, only quorum, depth floor and LTV constrain it (`limitation_first_observation_has_no_circuit_breaker`).
3. **Gradual inflation passes the single-step breaker.** 26 steps of +20% reach about 100x; the borrow is accepted unless the exposure cap stops it (`limitation_sustained_gradual_inflation_passes_step_circuit_breaker`). Optional review adds a fixed reference band. There is no TWAP.
4. **A colluding quorum can agree on any price** that passes the breaker and depth floor. Three publishers are not three independent oracles.
5. **Liquidity depth is self-reported** by publishers; a publisher can overstate it.
6. **The breaker has a real false-positive cost.** On 721 daily real XLM closes the 25% breaker rejected 9 days (1.248%) of genuine large moves. Intraday syncing changes which moves are compared.
7. **No external audit, no formal verification, no mainnet deployment, no monitoring or incident runbook.** This is a pre-audit testnet prototype.
8. **Not a drop-in Blend pool.** The guard pattern is demonstrated on our own reference pool; a Blend-compatible adapter is future work.
9. **Replay, not fork.** We recovered transaction-level changes but have not reconstructed the full pool state; the trace values are real historical values replayed on synthetic contracts, positions and balances. The baseline pool is our own contract, not Blend V2.
10. **Incident attribution and loss figures are third-party.** The two mainnet hashes were located via Horizon from the incident source account in the incident window; the verifier checks transaction facts, not attribution. Loss figures ($10.2M-$10.86M) are quoted, not re-measured.
11. **Synthetic unsafe scenarios were written by us.** 11,536/11,536 rejections show the controls work on those faults; they are not evidence about unknown attack patterns.
12. **Registry accepts non-monotonic timestamps.** An older timestamp can overwrite a slot; it is rejected at use if stale. Future timestamps fail the call.
13. **`Stats.last_reject_code` is last-outcome, not history**, and is reset by accepted operations and `sync_price`.
14. **`borrow_checked` does not attest pool-level failures** (`PoolRejected` 105 reverts), and `liquidate`/`health` ignore the asset enable flags by design.
15. **Evidence depends on public infrastructure and time.** The verifier needs network access to public RPC/Horizon and at least 30 days of TTL remaining; the archive and TTL extension mitigate RPC pruning but the verifier still trusts those endpoints to answer honestly.
16. **Latency figures are wall-clock polling measurements**, not validator execution times. Local benchmark figures are native-host estimates, not testnet or mainnet costs.
17. **Testnet keys are unencrypted** in the gitignored `testnet-keys/keys.json`; they are testnet-only and have no value. Never commit them.
18. **Public dashboard.** Vercel serves the dashboard and read-only API. The live endpoint uses an in-memory cooldown per instance. No deployment-wide rate limit was verified.

## 12. Judging rubric map

The 2026-12-21 project notes list these weights, which this review could not independently confirm. Working product 30, Innovation 25, Market fit 25, Code quality 20. Full mapping in [`docs/HACKATHON_REQUIREMENTS.md`](docs/HACKATHON_REQUIREMENTS.md).

| Criterion | Where to confirm it |
|---|---|
| **Working product (30)** | `node apps/web/server.js` (dashboard, incident lab, live panel); 4 original contracts recorded on testnet; `node tools/verify-evidence.js` -> 141/141; 112 submitted testnet txs; protected borrow rejected code 12 while baseline pays 150,000 USDC; attacker gained 0 from the protected pool |
| **Innovation (25)** | In-path economic firewall with combined quorum/freshness/spread/breaker/depth/LTV/exposure/liquidation policy; strict vs attestable borrow with on-chain rejection receipts; hash-pinned live evidence pipeline with 60-day TTL; incident-lab replay separated from synthetic faults |
| **Market fit (25)** | Real 2026-02-22 incident (~$10M+ public estimates, SLP-0006 Final); SDF guidance recommends related controls; targets Stellar lending pools and oracle adapters; guard-pattern integration tested; local benchmarks measured separately from the E2E run, which recorded 28,229.052088 XLM in fees across 102 Soroban transactions |
| **Code quality (20)** | 116 passing test functions, 25,410 cases, 73 offline dashboard checks, README consistency check, CI workflows, 5-crate workspace with a pure `no_std` core and zero-dependency web app |

## 13. Repository map

```
apps/web/                    zero-dependency dashboard (server.js, lib/report.js, lib/live.js, public/)
artifacts/wasm/              built WASM pinned by the manifest (oracle_registry, lending_pool, oracle_firewall)
crates/blend-vault/          separate testnet Blend position with Reflector checks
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
docs/DEMO.md                 YouTube demo and 3-minute live presentation script
docs/REVIEW.md               review findings and verification commands
tools/check-history.js       read-only mainnet archive and Horizon checks
evidence/testnet-review/     110-test run, isolated deployment, Blend and enrollment receipts
evidence/renewal/            116-test run and renewable vault build hash
evidence/review/             Historical 104-test run, dataset evaluation, live checks and hashes
docs/assets/logo.svg         logo used by README and dashboard
docs/assets/screenshots/     real 1440 x 1000 PNG captures of the local dashboard
docs/assets/incident-lab.gif real dashboard capture: incident lab, protected vs baseline
evidence/manifest.json       authoritative generated manifest of contracts, txs, assertions, datasets, tests, benchmarks
evidence/testnet_e2e.json    full E2E record (113 tx entries, balances, phases, latency)
evidence/dataset_eval.json   dataset evaluation results
evidence/benchmarks/local_bench.json  host benchmark results
evidence/rpc_archive.json    hash-pinned raw RPC outcomes for the 10 key transactions
evidence/ttl_extension.json  TTL extension transaction and 20 entries
evidence/test_report.json    Historical 100-test summary and case accounting
evidence/verification_report.json  original verifier run (141/141)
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
node scripts/check-web.js          # 73 checks, ephemeral port, LIVE_CHECKS=0, fake-fetch live checks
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

Rebuilding the full testnet evidence creates new contracts and spends testnet fees. It requires a funded testnet admin account and its key in `testnet-keys/keys.json`. See `docs/METHODOLOGY.md` section 7. Run `node tools/e2e-testnet.js`, then archive the receipts with `node tools/archive-rpc-evidence.js`. Review the simulated fee with `node tools/extend-evidence-ttl.js --dry-run` before running `node tools/extend-evidence-ttl.js`. Finish with `node tools/build-manifest.js` and `node tools/verify-evidence.js`. Do not hand-edit the generated manifest.

CI: `.github/workflows/ci.yml` runs the Rust workspace tests, WASM builds, JS syntax checks, dashboard checks and README check; `.github/workflows/verify-evidence.yml` runs live verification on demand or weekly. Earlier GitHub Actions runs are historical checks on earlier commits and do not verify this current worktree. The original dashboard evidence report records `node tools/verify-evidence.js` at 2026-12-22T18:46:39.563Z (141/141). The deployed WASM artifacts match the committed manifest and live testnet according to that report. Run CI against the exact commit before treating it as CI-verified.

## 15. Safety, scope and owner decisions

- **No mainnet transactions.** The original replay used our own contracts. The separate vault called Blend and Reflector on testnet. Mainnet research uses read-only Horizon queries, Stellar history files and public ledger metadata.
- **No real assets.** The original deployment used our test SACs. The separate vault used testnet XLM and testnet USDC. Testnet keys are testnet-only and gitignored.
- **No production-readiness or prevention claim.** This is an unaudited prototype. It does not claim the original exploit would have been prevented.
- **Disclosure.** See [`SECURITY.md`](SECURITY.md).

**Historical project status on 26 December 2026**

| ID | Decision | Status / default |
|---|---|---|
| OD-1 | Repository visibility | Public [GitHub repository](https://github.com/Agozie180/oracle-firewall). |
| OD-2 | Hosted demo | [Open the dashboard](https://oracle-firewall.vercel.app/) or run `node apps/web/server.js` locally. |
| OD-3 | Demo video | [Watch the demo on YouTube](https://youtu.be/h2cJSEkttzU) or use the [presentation guide](docs/DEMO.md). |
| OD-4 | Evidence TTL renewal. | Re-run `node tools/extend-evidence-ttl.js` only after checking the simulated network fee; the latest recorded extension cost 25,012,362,111 stroops. Re-run the verifier if TTL falls below 30 days. |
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
