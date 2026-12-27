# Threat Model

This analysis describes the original reference deployment. The [isolated review](LIMITATIONS.md) added optional two-signer controls and a fixed reference band. A separate Blend vault protects only its own position.

This document states what the oracle firewall is designed to stop, what it assumes, and what it explicitly does **not** defend against. It is written for a reviewer who wants to know whether the controls match the incident they are meant to address.

## 1. System under protection

A collateralised lending pool (in this repository, `crates/lending-pool`) where:

- a user posts one collateral asset and borrows one other asset;
- the pool is a **guard-gated** contract: `borrow`, `withdraw_collateral` and `liquidate` require the `guard` address to authorise the call;
- the **protected** deployment sets `guard = oracle-firewall contract`;
- the **baseline** deployment (measurement counterfactual only) sets `guard = operator account`, so it performs no oracle or LTV check.

The firewall owns all price and risk logic: it reads observations from `oracle-registry`, aggregates them through `guard-core`, enforces policy, and only then calls the pool.

## 2. Assets at risk

| Asset | Where it lives | Who can move it |
|---|---|---|
| Pool borrow-asset liquidity (e.g. test USDC) | `lending-pool` SAC balance | guard via `borrow` / `withdraw_collateral` / `liquidate`; LP via `remove_liquidity` only for unencumbered liquidity |
| Pool collateral (e.g. test XLM, USTRY) | `lending-pool` SAC balance | guard via `withdraw_collateral` / `liquidate`; user can only add (`deposit_collateral`) |
| Users' wallet balances | SAC balances | key holder; firewall pulls only with `user.require_auth()` |
| Policy and price state | firewall instance storage | admin (`set_policy`, `set_oracle`, `set_paused`) or guarded operations (`sync_price` and accepted decisions) |
| Oracle observations | registry persistent storage | the registered publisher key for that `source_id` only |

## 3. Actors and trust assumptions

| Actor | Power | Trust assumption | Residual risk |
|---|---|---|---|
| Admin key | registry admin, firewall admin, pool admin, SAC issuer/admin (on testnet one key) | Honest and available | Full compromise: can set policies, rotate oracle, mint test assets, pause. Not mitigated by contract code; production would need multisig/DAO + timelock and separated roles. |
| Publisher keys (3) | Write one observation per `(asset, source_id)` | At least `min_sources` sources are honest most of the time; a minority may be faulty or malicious | A **quorum-wide** bad print (all 3 agreeing on a manipulated price) passes median, spread and deviation checks; only the circuit breaker and depth floor remain. |
| Oracle registry | Source of raw price, decimals, timestamp, reported depth | Permissioned, operated by our keys; timestamps are publisher-claimed | A compromised publisher can lie about timestamp and liquidity depth. There is no independent on-chain depth measurement. |
| Firewall contract | Sole guard of the protected pool | Correct code, no upgrade entry point in this version | Bugs in `guard-core` arithmetic or in the firewall would directly affect funds; mitigated by exhaustive unit/property tests and checked arithmetic, not by formal verification. |
| Pool contract | Holds funds, trusts guard | Guard is the only authority for risky outflows | If `set_guard` were called by a compromised admin, the firewall would be bypassed. |
| User / attacker / liquidator | Own keys only | Cannot forge another account's authorisation | They can call any public firewall entry point (including `sync_price`, which is permissionless). |
| Market / external venues | Real historical XLM prices used offline for evaluation | Historical closes are genuine | Not on-chain at runtime; real deployments depend on the registry's observations being honest and fresh. |

## 4. Attack classes in scope

### A. Oracle price manipulation (the YieldBlox / USTRY 2026-02-22 pattern)

Thin-market spot price is pushed up ~100x and published as the oracle price; the attacker borrows far beyond the true collateral value.

Controls, in order of execution during `borrow_checked` / `borrow`:

1. **Quorum** (`min_sources = 3`): fewer than 3 fresh, liquid observations → `InsufficientSources` (7) / `StaleObservation` (8) / `InsufficientLiquidity` (10).
2. **Source sanity**: non-positive price (2), bad timestamp 0 (25), future timestamp (9), unsupported decimals (3), asset mismatch (4), too many sources (6).
3. **Reported depth floor** (`min_liquidity_depth_e7`): an observation claiming less depth than the floor is dropped before aggregation. A thin market's print should not be admitted as liquid.
4. **Median** across remaining sources: a single manipulated source is outvoted.
5. **Spread cap** (`max_spread_bps = 500`): max−min across accepted sources ≤ 5% of median.
6. **Per-source deviation cap** (`max_deviation_bps = 500`): each source within 5% of median.
7. **Circuit breaker** (`max_price_change_bps = 2500`): accepted median may not move more than 25% from the last accepted price for that asset. In the incident replay the print at $106.7372830 vs last accepted $1.0574264 (+9,993%) fails here with `CircuitBreaker` (12) on all three sources — even when every source agrees.
8. **LTV / liquidation threshold / exposure caps**: even a price that passes all oracle checks must still satisfy `max_ltv_bps = 7000`, `liquidation_threshold_bps = 8000` and `max_total_debt_e7`.

Every rejection in `borrow_checked` is recorded (counter + `("fw","rejected")` event) and leaves pool balances, positions, price state and exposure untouched. The strict `borrow` and `liquidate` revert instead.

Measured against the incident trace (`crates/oracle-firewall/tests/incident.rs`): the protected pool pays out 0; the baseline pool with the same collateral pays out 150,000 USDC.

### B. Stale, future or missing observations

- `now - timestamp > max_staleness_secs` → observation dropped (8 if quorum lost).
- `timestamp > now` → immediate `FutureTimestamp` (9), no partial acceptance.
- Registry in maintenance or invocation failure → `OracleUnavailable` (103).
- No observations → `NoObservations` (5).
- A real testnet transaction with XLM observations 301 s old under a 300 s policy returned `accepted=false, code=8`.

The production default staleness window in tests is 60 s. The testnet policy uses 300 s only because sequential testnet transactions take several seconds each; this is disclosed in the evidence and in `testnet_e2e.testnet_policy`.

### C. Mis-scaled / malformed source data

Prices arrive with per-source `decimals` and are normalised to 7 decimals inside `guard-core` (truncating above 7, scaling up below 7, rejecting >14 or non-positive). A source publishing 14-decimal Reflector-style values works; a source publishing the same magnitude with the wrong decimals produces an outlier rejected by deviation/spread (or, if all are wrong, by the circuit breaker if a last price exists).

### D. Unauthorised access to pool funds

- Direct `pool.borrow` / `pool.withdraw_collateral` / `pool.liquidate` by a non-guard fails `guard.require_auth()` (verified on testnet: simulation/auth rejection).
- `firewall.borrow` / `withdraw` / `deposit` require `user.require_auth()`; `firewall.liquidate` requires `liquidator.require_auth()`; nested pool calls are covered by the same top-level authorisation (validated live by a successful firewall deposit on testnet).
- `borrow_checked` cannot be abused to bypass policy: rejections never call the pool.
- Publishers cannot write under another source's id (registry checks the registered publisher for `source_id`).

### E. Liquidation abuse

- Liquidating a healthy position → `NotLiquidatable` (17); verified on testnet while the position was healthy.
- Repaying more than debt → `RepayExceedsDebt` (24).
- Seize amount exceeding collateral → `SeizeExceedsCollateral` (18).
- Seize amount is computed by the firewall (rounded down once in raw collateral units, with `liquidation_bonus_bps` capped at 5,000) and passed to the pool; the liquidator cannot choose it.
- Wrong position/collateral/borrow asset → `PositionAssetMismatch` (23).

### F. Rounding, overflow and boundary abuse

- Collateral value is floored, debt value ceiled, seize amount floored; exact-boundary borrows at 70% are accepted and one unit above is rejected (tested for each of the 721 real days and in unit tests).
- All arithmetic is checked; overflow → `Overflow` (13).
- Withdrawals with debt are checked against the 80% liquidation threshold, not the 70% LTV: withdrawing to exactly the threshold passes, one unit past fails with 15. Zero-debt withdrawals need no oracle call.

### G. Oracle outage / fail-closed behaviour

- Registry maintenance → `OracleUnavailable` (103), no funds move; after maintenance ends and fresh prices are published, borrowing resumes (verified on testnet: 1 USDC borrow accepted after recovery).
- If the registry contract call panics at the host level, the firewall invocation aborts (fail-closed, no funds move) — this surfaces as a transaction failure rather than a `Decision`, which is documented in `docs/LIMITATIONS.md`.

### H. Repeated failed calls / griefing

- `borrow_checked` rejections are cheap and only mutate firewall counters; they cannot drain the pool.
- `sync_price` is permissionless by design so anyone can refresh the circuit-breaker baseline; it only writes a price that passes every oracle policy check.

## 5. Explicitly out of scope / not defended

1. **First-observation manipulation**: an asset with no prior accepted price has no circuit-breaker baseline. If the first price seen for an asset is already manipulated and the reported depth passes the floor, it is accepted subject to LTV only. See `tests/incident.rs::limitation_first_observation_has_no_circuit_breaker` and `docs/LIMITATIONS.md`.
2. **Gradual (low-and-slow) inflation**: moving the price by less than 25% per accepted sync (e.g. +20% per step) never trips the single-step breaker. `limitation_sustained_gradual_inflation_passes_step_circuit_breaker` shows 26 steps of +20% reach the incident-level inflated price if each step is accepted; the LTV of new borrows is evaluated against the current (inflated) price. There is no time-weighted or multi-step drift limit in this version.
3. **Compromised oracle quorum with a fresh baseline**: if all sources (or the registry admin/publisher keys) collude to publish a manipulated price within the breaker band, or a single source is trusted (`min_sources = 1`), the firewall cannot tell a bad print from a real move.
4. **Falsely reported liquidity depth**: depth is self-reported by publishers; the firewall has no independent way to measure market depth on-chain.
5. **Compromised or malicious admin**: admin can change policies, rotate the oracle, or (via pool admin) change the guard. No timelock or multisig is enforced by the contracts.
6. **Upgradability / contract bugs**: contracts are immutable in this version; there is no upgrade path, and no formal verification or external audit has been performed.
7. **Economic risks in extreme but legitimate volatility**: the 25% single-step breaker rejects genuine moves larger than 25% between consecutive accepted syncs. At daily cadence with real XLM data this costs 9 rejected days out of 721 (1.25% false-positive rate). Intraday syncing changes the comparison; a 24% move (inside the breaker) was accepted and liquidated normally on testnet.
8. **Pool-level market risk**: interest accrual, bad-debt socialisation, multi-asset portfolios, cross-asset exposure correlation, liquidity crunches and oracle latency arbitrage are not modelled. There is one collateral asset and one borrow asset per position.
9. **Front-end / key-management / phishing**: user key compromise is outside the contracts.

## 6. Safety boundary for this project's own testing

- All transactions submitted by this project are on **Stellar testnet**, against contracts and test SACs deployed by this project from friendbot-funded keys.
- The YieldBlox / Blend V2 incident is a third-party mainnet event. The historical replay uses synthetic positions. The separate vault interacts with Blend and Reflector on testnet only.
- Mainnet access is read-only: Stellar history, AWS ledger metadata, Horizon queries for the historical incident transactions and public exchange candle downloads for XLM.
