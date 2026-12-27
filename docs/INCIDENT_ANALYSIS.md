# Incident Analysis: YieldBlox DAO / Blend V2 USTRY Oracle Manipulation (2026-02-22)

This document separates what public sources say, what we verified on-chain ourselves, what our replay reproduces, and what remains unknown. Labels follow [`RESEARCH.md`](RESEARCH.md). Nothing here is a claim that our prototype would have prevented the original exploit.

## 1. One-paragraph summary

On 2026-02-22 an attacker manipulated the thin USTRY/USDC market on the Stellar DEX. The USTRY price consumed by YieldBlox DAO's Blend V2 pool oracle rose from about **$1.0574** to about **$106.7373** (~100.9x). Against USTRY collateral valued at the inflated price, the attacker borrowed roughly **61.25M XLM and 1.0M USDC**; public loss estimates exceed **$10M** ($10.2M-$10.86M). The oracle reported the manipulated market faithfully; the pool's oracle configuration/risk controls accepted it as collateral value. **VERIFIED FACT** for the price levels and mechanism (BlockSec, Olympix, 0xdefence, SLP-0006); **quoted third-party estimates** for the borrowed amounts and losses.

## 2. Timeline (UTC)

| When | Event | Source / label |
|---|---|---|
| 2026-02-22 00:05:00 | USTRY trace observation 1: raw 14-decimal `105742642288368` -> `10,574,264` e7 = **$1.0574264** | 0xdefence trace; VERIFIED FACT (as published) |
| 2026-02-22 00:10:00 | Observation 2: `105742379403813` -> `10,574,237` e7 = **$1.0574237** | same |
| 2026-02-22 00:15:00 | Observation 3: `10673728301028137` -> `1,067,372,830` e7 = **$106.7372830** | same |
| 2026-02-22 00:20:00 | Observation 4: `10673728301028137` -> **$106.7372830** (last trace observation) | same |
| 2026-02-22 00:22:09 | Mainnet tx `ae721cac…a31ff`, ledger 61,340,384, source `GBO7VUL2…C2WXC`, `invoke_host_function`, SUCCESS, fee charged 40,734 stroops | **Our Horizon mainnet query**, re-checked by `tools/verify-evidence.js`; attribution caveat below |
| 2026-02-22 00:24:27 | Mainnet tx `3e81a3f7…d4657` (the hash printed in SLP-0006 as the exploiter's borrow), ledger 61,340,408, same source, `invoke_host_function`, SUCCESS, fee charged 532,048 stroops | SLP-0006 for the hash; our Horizon query for the facts; attribution caveat below |
| 2026-02-22 (after) | Pool placed on ice; validators quarantined attacker accounts at the overlay layer; SLP-0006 says the quarantine locked ~48M XLM | SLP-0006 (Final, created 2026-05-07) |
| 2026-02-23 | 0xdefence publishes the trace reconstruction | 0xdefence commit `ef5e332b…` |
| 2026-02-26 | BlockSec publishes the incident analysis | BlockSec blog |
| 2026-05-07 | SLP-0006 created (Final) documenting the incident and account freezes | stellar-protocol repository |

Note on `T0`: the evidence manifest defines `T0 = 1,771,719,600` (00:20:00 UTC) as the **last** trace observation, while the replay description uses `t0` for the **first** trace observation (00:05:00 UTC). The four timestamps are 300 s apart; the replay syncs honestly at 00:05 and 00:10 and presents the inflated print at 00:15 and 00:20. See `FINAL_AUDIT.md` F-09.

## 3. Price trace

| # | Unix time | Raw 14-decimal value | Normalised to 7 decimals (e7) | USD price | Step vs previous |
|---:|---:|---:|---:|---:|---:|
| 1 | 1,771,718,700 | 105742642288368 | 10,574,264 | $1.0574264 | - |
| 2 | 1,771,719,000 | 105742379403813 | 10,574,237 | $1.0574237 | -0.00025% |
| 3 | 1,771,719,300 | 10673728301028137 | 1,067,372,830 | $106.7372830 | **+9,994.2%** |
| 4 | 1,771,719,600 | 10673728301028137 | 1,067,372,830 | $106.7372830 | 0% |

- Ratio of observation 3 to observation 1: **100.94x**. Move: **+9,994.09%**.
- The 14 -> 7 decimal normalisation is truncation, as Reflector reports 14 decimals and the firewall works in 7-decimal e7 units. Truncation does not change the conclusion.
- The 25% single-step circuit breaker in our firewall rejects the 00:15 print with **`CircuitBreaker` (code 12)** because `|106.7372830 - 1.0574237| / 1.0574237 = 99.94x`, i.e. a **+9,994% move**, far above the 25% limit.

## 4. Root cause and failed assumptions

**What the public analyses say (VERIFIED FACT as statements in the sources):**

- BlockSec: the attacker manipulated the USTRY/USDC market on SDEX; the pool's configured Reflector oracle path accepted the manipulated price, overvalued USTRY collateral and enabled the drain of USDC and XLM. It describes an **oracle misconfiguration** at the pool level.
- Olympix: categorises the exploit as oracle manipulation; estimates about $10.2M lost.
- 0xdefence: reconstructs the four USTRY trace values and timestamps and estimates about 61.25M XLM and 1.0M USDC borrowed.
- SLP-0006: the attacker manipulated the USTRY price feed used by the Stellar DEX Reflector oracle and used it against YieldBlox V2; the exploiter's borrow transaction is cited; validators quarantined accounts at the overlay layer.

**Failed assumptions in the victim configuration (REASONABLE INFERENCE from the above):**

1. *"A fresh, signed, on-chain price is a safe price to lend against."* The price was fresh and correctly reported the manipulated market. Freshness is necessary, not sufficient.
2. *"Thin-market spot price ≈ fair value for a 70%-LTV loan."* For a market with very little depth, pushing the spot price by 100x costs far less than the loan it unlocks.
3. *"The oracle provider is responsible for manipulation resistance."* SEP-40 itself places staleness, multi-provider checks, TWAPs and anomaly safeguards on the **consumer**. A DEX-price feed faithfully reflects the DEX.
4. *"Risk parameters can be changed after the fact."* Blend's docs state the oracle cannot be changed after a pool is created, so the choice of oracle/adapter is a one-time, irreversible risk decision.

**What is not claimed:** we do not claim Blend V2's core contracts had a bug; public analyses point to pool configuration/risk controls. We do not claim to know the exact victim pool parameters or the attacker's full transaction sequence.

## 5. What was verified on-chain by this project

`tools/verify-evidence.js` re-checks the following on every run (4 `historical.*` checks):

| Check | What is verified live |
|---|---|
| `historical.incident_window_invoke_host_function_1.horizon` | Horizon **mainnet** returns the transaction with the recorded `successful`, `ledger`, `fee_charged`, `max_fee`, source account, operation type and created time |
| `historical.incident_window_invoke_host_function_2.horizon` | same for the second transaction |
| `*.testnet_rpc_retention` | The testnet RPC returns `NOT_FOUND` for both mainnet hashes because these are different networks. This result does not measure mainnet retention. |

**Attribution caveat.** the public postmortems do not print these raw transaction hashes. They were located through Horizon mainnet as successful Soroban contract invocations from the incident source account inside the incident window (00:22:09Z and 00:24:27Z, shortly after the last trace observation at 00:20:00Z). Calling them "the exploit borrow transactions" is an attribution from the public timeline, not a fact asserted by the postmortem text; the verifier checks the transaction facts on Horizon, not the attribution. (SLP-0006 does print `3e81a3f7…d4657` as the exploiter's borrow, which independently corroborates that hash.)

### Mainnet archive checks

On 26 December 2026 we compared the two mainnet ledger metadata files below with the [Stellar history checkpoint ending at 61,340,415](https://history.stellar.org/prd/core-live/core_live_001/history/03/a7/fa/history-03a7faff.json). [SLP-0006](https://github.com/stellar/stellar-protocol/blob/master/limits/slp-0006.md) identifies the second transaction as the XLM borrow. The earlier invocation is included for context.

| Mainnet ledger and AWS metadata | Prior entries | Updated | Created | Operation events | Diagnostic events |
|---|---:|---:|---:|---:|---:|
| [61,340,384](https://aws-public-blockchain.s3.amazonaws.com/v1.1/stellar/ledgers/pubnet/FC5873FF--61312000-61375999/FC58051F--61340384.xdr.zst) | 6 | 6 | 0 | 2 | 33 |
| [61,340,408](https://aws-public-blockchain.s3.amazonaws.com/v1.1/stellar/ledgers/pubnet/FC5873FF--61312000-61375999/FC580507--61340408.xdr.zst) | 5 | 5 | 2 | 2 | 39 |

**How to interpret the counts.** We decoded each compressed ledger as a Stellar `LedgerCloseMetaBatch` and matched the transaction hash in the manifest. The ledger header and transaction result pair matched the corresponding Stellar history records byte for byte. Entry counts cover the individual operation. Diagnostic counts cover the transaction. The comparison does not independently authenticate all diagnostic fields.

**Coverage.** The [preceding checkpoint](https://history.stellar.org/prd/core-live/core_live_001/history/03/a7/fa/history-03a7fabf.json) ends at 61,340,351. All 36 distinct nonzero current and snapshot bucket references across its live and hot archive lists returned HTTP 200 to HEAD requests. Their reported compressed lengths totalled 4,296,103,476 bytes. We checked headers only. The [AWS public ledger dataset](https://stellar.org/blog/developers/rpc-now-with-infinite-scroll) listed all 57 sequences from 61,340,352 through 61,340,408 inclusive. We decoded the two ledger files linked above.

**Verification scope.** From the repository root, run `npm ci --prefix tools` and `node tools/check-history.js` to compare Stellar history with Horizon. That checker verifies the headers, transaction results, fees and close times. The AWS metadata counts and bucket availability checks above were separate research observations.

**Remaining gap.** A record of changed entries omits state that the operation only read. We have not reconstructed the exact pre-borrow pool, deployed code, oracle configuration or balances, including earlier changes within the same ledger. The demo runs on the project's own contracts and synthetic positions.

## 6. What the project reconstructed

### 6.1 Local incident tests (`crates/oracle-firewall/tests/incident.rs`, 6 tests)

Fixture: the four Reflector USTRY observations are hard-coded in `crates/oracle-firewall/tests/common/mod.rs`; `trace_fixture_matches_documented_provenance` asserts they match the published raw values and timestamps. Our contracts run with 3 oracle sources, 25% breaker, 5% spread/deviation caps, 70% max LTV, 80% liquidation threshold, 5% liquidation bonus, 60 s staleness, $10,000 minimum reported depth, XLM $0.1609348, USDC $1.00.

| Test | What it shows |
|---|---|
| `matched_price_history_control` | Both local pools reject at the honest price. After the jump, only the pool without a previously accepted price pays out. |
| `trace_fixture_matches_documented_provenance` | The hard-coded trace equals the documented raw values/timestamps |
| `incident_replay_protected_rejects_while_baseline_pool_is_drained` | Protected `borrow_checked` rejects the inflated borrow (code 12); the unprotected baseline pool pays out 150,000 USDC; honest restore works |
| `single_compromised_source_is_rejected_by_median_deviation_and_spread` | One lying source is rejected (code 11) when the others stay honest |
| `limitation_first_observation_has_no_circuit_breaker` | If the first-ever observation is already inflated, the breaker has no baseline; the LTV check is then the only constraint |
| `limitation_sustained_gradual_inflation_passes_step_circuit_breaker` | 26 steps of +20% pass the 25% single-step breaker and reach the inflated price |

### 6.2 Testnet replay (`evidence/testnet_e2e.json`)

Executed 2026-12-22 on our own freshly deployed testnet contracts and test SACs (3 oracle sources, 300 s staleness policy, $1,000,000 reported depth):

| Step | Protected pool | Baseline pool (guard = operator key, no oracle/LTV checks) |
|---|---|---|
| Attacker deposits 100,000 USTRY; tries to borrow 150,000 USDC at the honest price | Rejected **code 15** (InsufficientCollateral: 70% LTV cap) | - |
| All 3 sources publish **$106.7372830** | Borrow rejected **code 12** (CircuitBreaker) | Operator authorizes 150,000 USDC without reading the price |
| Honest prices restored ($1.0574264 / $1.0574237) | 50,000 USDC borrow within capacity **accepted**, then repaid | - |

The local [matched_price_history_control](../crates/oracle-firewall/tests/incident.rs) is the fairer comparison. It varies accepted history while keeping the code, liquidity and loan terms identical. The operator could approve the baseline payout at either price.

Recorded SAC balances: baseline pool USDC **200,000 -> 50,000**; attacker USDC **200,000 -> 350,000** (+150,000 only from the baseline pool); protected pool USDC **300,000 -> 299,907.3456400** (the only reduction is a separate legitimate borrow in the liquidation scenario, of which 20 was repaid). See `docs/LIMITATIONS.md` §4.1 and §5.

## 7. Reconstruction vs original

| Aspect | Original incident | This project's replay |
|---|---|---|
| Chain / state | Stellar mainnet, victim Blend V2 pool | Our own contracts on local host and Stellar testnet |
| Oracle | Reflector DEX feed consumed by the pool's oracle configuration | Our own 3-source `oracle-registry` (not Reflector; does not read SDEX) |
| Price trace | Four published USTRY observations, $1.0574 -> $106.7373 | Same four values/timestamps, hard-coded and provenance-checked |
| Collateral / borrow | Real attacker position, ~61.25M XLM + 1.0M USDC borrowed | 100,000 USTRY collateral; 150,000 USDC borrow attempt |
| Victim balances | Complete balances not reconstructed | Synthetic test SAC balances (1,000,000-scale testnet) |
| Assets | Real XLM, USDC, USTRY | Our own test SACs `XSQH4XLM`, `USQH4USDC`, `SSQH4USTRY` |
| Baseline | The victim pool as configured | Our own `lending-pool` with guard = operator key (no oracle/LTV checks) |
| What it demonstrates | - | The same price trace that drained an unchecked pool is rejected before any value moves when the firewall is in path |

## 8. Response and aftermath (from public sources)

- **VERIFIED FACT (SLP-0006)** - The pool was put on ice; Stellar validators quarantined attacker accounts at the overlay layer; SLP-0006 lists frozen accounts beginning `GBO7VUL2…`, `GATDQL767…`, `GCJOPSQNJ…` and states the quarantine locked roughly 48M XLM. SLP-0006 is a Final Stellar protocol limit document created 2026-05-07.
- **UNVERIFIED CLAIM** - A third-party blog (WhaleHub, updated 2026-10-06) says the USTRY market had under $1/hour of hourly volume and that XOXNO cross-checks Reflector TWAP against RedStone with ±10% XLM / ±5% stablecoin bounds. We did not confirm either from a primary source and do not rely on them.
- **VERIFIED FACT (Stellar docs, fetched 2026-12-21)** - RedStone launched on Stellar mainnet in March 2026 and now publishes feeds including USTRY; Chainlink Data Feeds launched on Stellar on 2026-09-29. The ecosystem now has more oracle choice than at the time of the incident. The consumer-side guard problem remains: none of these feeds removes the need for a pool to decide whether a price is safe to lend against.

## 9. Lessons encoded in this project

1. **Fresh + signed is not the same as safe to lend against.** The firewall checks freshness *and* cross-source agreement, depth floor, single-step move and LTV/exposure.
2. **A quorum-wide bad print needs a time-series check.** When all three sources agree on the manipulated price, only the circuit breaker (and exposure cap/pause) remains - which is exactly why our replay rejects code 12.
3. **A single-step breaker is not enough on its own.** Gradual inflation passes it; a TWAP/cumulative-drift control is future work and is listed as a limitation.
4. **First observations are dangerous for thin assets.** Listing policy (initial LTV ramp, minimum history, admin-seeded reference) is future work; the limitation is tested.
5. **Rejections should be provable.** `borrow_checked` records a rejected decision on-chain with an event and counter and moves no funds, so a blocked attack has a real transaction hash.

## 10. Open questions

- Exact victim pool configuration and the attacker's full transaction sequence (not public in the sources read).
- How much of the ~$10M+ was recovered or frozen (SLP-0006 mentions ~48M XLM locked; we did not verify USD recovery).
- Whether a production firewall should be a Blend-compatible oracle adapter (called on every risk operation) or a guard contract in front of a pool; see [`INTEGRATION.md`](INTEGRATION.md).
- How to source manipulation-resistant depth data on-chain (self-reported depth is a known limitation).
