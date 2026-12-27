# Architecture

The project is a Soroban (Stellar smart contract) **oracle firewall** for collateralised lending pools. It sits between a lending pool and its price source, validates every price used for a risk decision, and enforces loan-to-value (LTV), liquidation-threshold and exposure limits before the pool moves any asset.

The repository is a five-crate Rust workspace plus scripts and evidence tooling:

| Path | Role |
|---|---|
| `crates/guard-core` | Pure, `no_std`-friendly risk logic. No Soroban storage, no token calls. Unit + property tests. |
| `crates/oracle-registry` | On-chain registry of source observations (one current observation per `(asset, source_id)`), publisher authentication, maintenance switch. |
| `crates/lending-pool` | Minimal collateralised lending pool: positions, liquidity, collateral, borrow, repay, liquidate. No oracle knowledge. |
| `crates/oracle-firewall` | The firewall contract: policy admin, oracle aggregation via `guard-core`, guarded `deposit` / `withdraw` / `borrow` / `borrow_checked` / `liquidate` / `sync_price`, decision stats and events. Also hosts the integration tests and the `dataset_eval` / `local_bench` examples. |
| `crates/blend-vault` | Separate testnet vault with its own Reflector checks and Blend position. |

The diagram describes the original deployment. The [optional reviewer and reference band](INTEGRATION.md) were enabled on an isolated deployment after its base run. See [coverage limits](LIMITATIONS.md).

## Component diagram

```
                          ┌──────────────────────────────┐
   publisher1 ──publish──▶│        oracle-registry       │◀── admin: register_source,
   publisher2 ──publish──▶│  per (asset, source) tuple   │    set_maintenance
   publisher3 ──publish──▶│  get_snapshot(asset)          │
                          └──────────────┬───────────────┘
                                         │ Snapshot (raw prices, decimals, ts, depth)
                                         ▼
   user / liquidator ────▶┌──────────────────────────────┐
   (authorises the call)  │        oracle-firewall       │
                          │  AssetPolicy per asset        │
                          │  guard-core aggregation       │
                          │  PriceState (last accepted)   │
                          │  DecisionStats, events        │
                          └──────────────┬───────────────┘
                                         │ guard-only calls (pool.require_guard)
                                         ▼
                          ┌──────────────────────────────┐
   LP ───add_liquidity───▶│         lending-pool         │
   user ─────────repay───▶│  Position(user), Liquidity,   │
                          │  TotalDebt, SAC transfers     │
                          └──────────────────────────────┘
```

A pool is **protected** when its `guard` is the firewall contract address. A pool whose `guard` is an ordinary account (our "baseline" deployment uses the operator key) has no oracle or LTV checks: `borrow` and `withdraw_collateral` only require that guard's signature, so the operator can move funds up to available liquidity. The baseline exists solely as an in-project counterfactual for measurements; it is not a third-party protocol.

## `guard-core`: pure risk logic

`crates/guard-core/src/lib.rs` contains every arithmetic and policy rule. It is deterministic and independent of Soroban storage, which is why it can be exhaustively property-tested.

### Price aggregation (`aggregate_price`)

Inputs: slice of `RawObservation { source_id, price, decimals, timestamp, liquidity_depth_e7, asset_matches }`, `PricePolicy`, `PriceState`, ledger timestamp `now`.

1. `validate_policy` rejects inconsistent policies (`InvalidPolicy`).
2. Empty input → `NoObservations`; more than `MAX_OBSERVATIONS` (16) → `TooManySources`.
3. For every observation, in order:
   - `asset_matches == false` → `AssetMismatch`;
   - `timestamp == 0` → `InvalidTimestamp`; `timestamp > now` → `FutureTimestamp` (all three fail the whole call immediately);
   - price is normalised to 7 decimals (`normalize_price`, truncation when `decimals > 7`, multiplication when `< 7`; `decimals > 14` → `UnsupportedDecimals`, non-positive price → `NonPositivePrice`);
   - `liquidity_depth_e7 < min_liquidity_depth_e7` → observation skipped and counted as illiquid;
   - `now - timestamp > max_staleness_secs` → observation skipped and counted as stale.
4. If fewer than `min_sources` remain, the most specific reason is returned: `StaleObservation` if stale observations would have reached the minimum, else `InsufficientLiquidity` if illiquid ones would have, else `InsufficientSources` (or `NoObservations`/`StaleObservation`/`InsufficientLiquidity` when none remain).
5. The remaining prices are sorted; the **median** (floor of the mean of the two middle values for an even count) is the candidate price; it must be positive.
6. Spread check: `(max - min) * 10_000 > median * max_spread_bps` → `ConflictingSources`.
7. Per-source deviation check: `|price_i - median| * 10_000 > median * max_deviation_bps` → `ConflictingSources`.
8. Circuit breaker: if `PriceState.initialized`, `|median - last_price_e7| * 10_000 > last_price_e7 * max_price_change_bps` → `CircuitBreaker`. The first observation of an asset has no breaker (see `docs/LIMITATIONS.md`).
9. Returns `AggregatedPrice { median_e7, min_e7, max_e7, sources_used, observed_at }` where `observed_at` is the newest timestamp among the observations actually used.

### Risk maths

- `value_e7_floor(amount, price_e7, decimals)` and `value_e7_ceil(...)` convert raw token units to USD value in 7-decimal fixed point with explicit rounding directions: collateral is **floored**, debt is **ceiled**, so rounding always favours the protocol.
- `check_borrow`: `existing_debt + new_borrow <= floor(collateral_value * max_ltv_bps / 10_000)` else `InsufficientCollateral`; pool-wide debt after the borrow `<= max_total_debt_e7` else `ExposureExceeded`.
- `check_withdraw`: with debt, `collateral_after * liquidation_threshold_bps >= debt * 10_000` else `InsufficientCollateral`. Zero-debt withdrawals are always allowed.
- `is_liquidatable`: `collateral * liquidation_threshold_bps < debt * 10_000` (strictly below).
- Current firewall payout uses U256 and one division, `floor(repay_raw * debt_price * (10_000 + bonus_bps) * 10^collateral_decimals / (collateral_price * 10_000 * 10^debt_decimals))`. A zero payout is rejected before settlement. The recorded deployment used these legacy helpers. `liquidation_seize_value_e7`: `ceil(repay_value * (10_000 + bonus_bps) / 10_000)`; `seize_collateral_amount`: `ceil(seize_value * 10^decimals / collateral_price)`; the result must not exceed the position's collateral (`SeizeExceedsCollateral`).

All multiplications and additions are checked; overflow maps to `Overflow`.

## `oracle-registry`

- `initialize(admin)`: one-time.
- `register_source(source_id, publisher)`: admin only. Max 16 sources.
- `publish(publisher, source_id, asset, price, decimals, timestamp, liquidity_depth_e7)`: `publisher.require_auth()` and the key must be the one registered for `source_id`. Validates `price > 0`, `decimals <= 14`, `timestamp != 0`, `liquidity_depth_e7 >= 0`. Stores the latest observation per `(asset, source_id)` in persistent storage with TTL extension and emits `("registry","publish")`. It deliberately does **not** enforce monotonic timestamps or freshness; those checks belong to the consumer (`guard-core`), so a stale or future-dated write is rejected at use time.
- `get_snapshot(asset)`: returns all present observations for the registered sources; returns `Maintenance` while the admin maintenance switch is on, `NoObservations` if none exist. Emits nothing.
- `set_maintenance(enabled)`: admin only; emits `("registry","maint")`.
- Views: `admin`, `is_maintenance`, `source_ids`, `publisher(source_id)`, `last_observation(asset, source_id)`.

Trust model: this registry is a **permissioned 3-source registry operated by our admin/publisher keys**. It is the testbed equivalent of a multi-source oracle feed, not a decentralised oracle network, and it does not reproduce Reflector or SDEX ingestion. `min_sources = 3` means every accepted price on testnet had all three publishers' observations.

## `lending-pool`

One position per `user` address: `collateral_asset: Option<Address>`, `collateral: i128`, `borrow_asset: Option<Address>`, `debt: i128`. A user therefore has one collateral asset and one borrow asset at a time; mismatches return `PositionAssetMismatch` (23).

Entry points (errors are `PoolError`, a subset of the firewall's numeric codes):

| Function | Auth | Behaviour |
|---|---|---|
| `initialize(admin, guard)` | `admin` | One-time; stores admin and guard. Emits `("pool","init")`. |
| `set_guard(new_guard)` | `admin` | Rotates guard. Emits `("pool","guard")`. |
| `add_liquidity(provider, asset, amount)` | `provider` | Pulls SAC tokens from provider, credits `provider_deposit` and `liquidity`. No price check. |
| `remove_liquidity(provider, asset, amount)` | `provider` | Returns unencumbered liquidity (`liquidity` only counts funds not lent out or posted as collateral). |
| `deposit_collateral(user, asset, amount)` | `user` | Pulls tokens from user, increases position collateral. Emits `("pool","dep_coll")`. **Not guard-gated**; deposits only make a position safer. |
| `withdraw_collateral(user, asset, amount)` | **guard only** | Transfers collateral from pool to user. Emits `("pool","wd_coll")`. |
| `borrow(user, collateral_asset, borrow_asset, amount)` | **guard only** | Checks position asset match, liquidity and debt overflow; transfers borrow asset to user. Emits `("pool","borrow")`. |
| `repay(user, borrow_asset, amount)` | `user` | Pulls up to outstanding debt; returns `paid`. Emits `("pool","repay")`. |
| `liquidate(liquidator, user, repay_asset, repay_amount, collateral_asset, seize_amount)` | `liquidator` (and **guard only**) | Pulls `repay_amount` from liquidator, reduces user debt, transfers `seize_amount` collateral to liquidator. Emits `("pool","liquidate")`. |

`require_guard` is `guard.require_auth()`: when the guard is the firewall contract, only the firewall's own invocation frame can authorise a borrow, withdrawal or liquidation. On testnet the SDK rejects direct attacker calls to `pool.borrow` / `pool.withdraw_collateral` during simulation (auth error).

The pool trusts its guard completely. It has no oracle, no LTV check and no check that the liquidation bonus is sane; all of that is the firewall's job. This separation is deliberate: it lets us deploy the *same* pool bytecode as the protected pool (guard = firewall) and the baseline pool (guard = operator).

## `oracle-firewall`

Storage (all in instance storage, contract instance TTL bumped on writes): `Admin`, `Oracle`, `Paused` (global), `Policy(asset) -> AssetPolicy`, `Price(asset) -> PriceState`, `Stats -> DecisionStats`.

### Admin / configuration

- `initialize(admin, oracle)`: one-time. Emits `("fw","init")`.
- `set_policy(asset, policy)`: `admin.require_auth()`; the full policy is validated by `guard-core::validate_policy`: `1 <= min_sources <= 16`, `1 <= max_staleness_secs <= 31,536,000`, `max_spread_bps`, `max_deviation_bps`, `max_price_change_bps` ≤ 10,000, `asset_decimals` ≤ 18, `min_liquidity_depth_e7` and `max_total_debt_e7` ≥ 0, `max_ltv_bps <= liquidation_threshold_bps <= 10,000`, `liquidation_bonus_bps` ≤ 5,000 (a borrow-only asset such as USDC uses `max_ltv_bps = liquidation_threshold_bps = liquidation_bonus_bps = 0`). Emits `("fw","policy")` with `(asset, max_ltv_bps)`.
- `set_oracle(oracle)`, `set_paused(paused)`: admin only; emit `("fw","oracle")` / `("fw","paused")`.

### Guarded operations

All guarded entry points check `paused` first (code 107), validate inputs, load policies, and fail closed on any oracle error.

- `sync_price(asset) -> PriceView`: aggregates the asset under its policy, persists `PriceState` via `accept_price`, increments `Stats.price_syncs`, emits `("fw","pricesync")`. Permissionless (anyone may pay to refresh). It does **not** touch `Stats.accepted`.
- `deposit(user, pool, asset, amount)`: `user.require_auth()`; asset must have a policy with `collateral_enabled`; calls `pool.deposit_collateral(user, asset, amount)`. Emits `("fw","deposit")`. Does not need a price and does not increment `accepted`.
- `withdraw(user, pool, collateral_asset, amount) -> Decision`: `user.require_auth()`; reads the position, rejects wrong asset / amount above collateral. If `debt > 0`, aggregates both collateral and borrow prices and runs `check_withdraw` (remaining == 0 with debt fails as `InsufficientCollateral`); on success accepts both prices and calls `pool.withdraw_collateral`. Increments `accepted`, emits `("fw","withdraw")`. With zero debt, no oracle read is needed or performed.
- `borrow(user, pool, collateral_asset, borrow_asset, collateral_amount, borrow_amount) -> Decision`: **strict** entry point. `user.require_auth()`; any policy/oracle/LTV/exposure failure returns `Err(Error)` and the whole transaction reverts. On success: optional inline collateral deposit if `collateral_amount > 0` (via `pool.deposit_collateral`), then `pool.borrow`, then accepts both prices, increments `accepted`, emits `("fw","accepted")`.
- `borrow_checked(...) -> Decision`: **attestable** entry point. Same authorisation and logic, except errors where `Error::is_policy_rejection()` is true (codes ≤ 25 and `Paused`, `OracleUnavailable`, `InvalidOracleResponse`) are caught: the firewall increments `Stats.rejected`, records `last_reject_code`, emits `("fw","rejected", (user, collateral_asset, borrow_asset, code, rejected_count))`, and returns `Decision { accepted: false, code, ...zeros }` from a **successful** transaction. No pool call, balance or price state is touched. Structural errors (auth, initialisation, bad admin config, `PoolRejected`, `InvalidConfig`) still revert.
- `quote_borrow(...) -> Decision`: read-only simulation of the borrow decision (`approve_borrow` only).
- `liquidate(liquidator, pool, user, collateral_asset, borrow_asset, repay_amount) -> Decision`: **strict**. `liquidator.require_auth()`; requires both prices fresh/valid, the position to exist with the given assets and `debt > 0`, `repay_amount <= debt`, the position to be strictly liquidatable (`NotLiquidatable` 17 otherwise), and the computed seize amount to fit inside collateral (`SeizeExceedsCollateral` 18). Calls `pool.liquidate` (which pulls `repay_amount` from the liquidator and sends `seize_amount` collateral), accepts both prices, increments `accepted`, emits `("fw","liq_ok", (liquidator, user, repay_amount, seize_amount))` and returns the `Decision` including `seize_amount`.

### Events (summary)

| Emitter | Topics | Data |
|---|---|---|
| firewall | `("fw","init")` | `(admin, oracle)` |
| firewall | `("fw","policy")` | `(asset, max_ltv_bps)` |
| firewall | `("fw","paused")` | `bool` |
| firewall | `("fw","pricesync")` | `(asset, median_e7, sources_used, observed_at)` |
| firewall | `("fw","deposit")` | `(user, asset, amount)` |
| firewall | `("fw","withdraw")` | `(user, collateral_asset, amount)` |
| firewall | `("fw","accepted")` | `(user, collateral_asset, borrow_asset, collateral_value_e7, debt_value_e7, collateral_price_e7)` |
| firewall | `("fw","rejected")` | `(user, collateral_asset, borrow_asset, code, rejected_count)` |
| firewall | `("fw","liq_ok")` | `(liquidator, user, repay_amount, seize_amount)` |
| pool | `("pool","init"/"guard"/"add_liq"/"rem_liq"/"dep_coll"/"wd_coll"/"borrow"/"repay"/"liquidate")` | see `crates/lending-pool/src/lib.rs` |
| registry | `("registry","publish")` | `(source_id, asset, price, decimals, timestamp, liquidity_depth_e7)` |
| registry | `("registry","maint")` | `bool` |

Because the firewall calls the pool inside the same transaction, a successful protected borrow emits both the pool's event and the firewall's `accepted` event; a rejected `borrow_checked` emits only the firewall's `rejected` event (verifiable on chain, and checked by `tools/verify-evidence.js`).

### Error codes

`guard-core::RiskError` 1–25 (mirrored by `oracle_firewall::Error` and, for the subset the pool can raise, by `lending_pool::PoolError`):

| Code | Name | Code | Name |
|---|---|---|---|
| 1 | ZeroAmount | 14 | InvalidPolicy |
| 2 | NonPositivePrice | 15 | InsufficientCollateral |
| 3 | UnsupportedDecimals | 16 | ExposureExceeded |
| 4 | AssetMismatch | 17 | NotLiquidatable |
| 5 | NoObservations | 18 | SeizeExceedsCollateral |
| 6 | TooManySources | 19 | UnsupportedAsset |
| 7 | InsufficientSources | 20 | CollateralDisabled |
| 8 | StaleObservation | 21 | BorrowDisabled |
| 9 | FutureTimestamp | 22 | PriceTooSmall |
| 10 | InsufficientLiquidity | 23 | PositionAssetMismatch |
| 11 | ConflictingSources | 24 | RepayExceedsDebt |
| 12 | CircuitBreaker | 25 | InvalidTimestamp |
| 13 | Overflow | | |

Firewall-only codes: 100 NotInitialized, 101 AlreadyInitialized, 102 Unauthorized, 103 OracleUnavailable, 104 InvalidOracleResponse, 105 PoolRejected, 106 InvalidConfig, 107 Paused, 108 ReferenceUnavailable (optional review).

Registry errors are translated by the firewall: registry `NoObservations` → 5; registry `Maintenance` and host/contract invocation failures → 103 `OracleUnavailable`; any other registry `Err` variant → 104 `InvalidOracleResponse`.

## Trust boundaries and deployment topology

1. **Admin key** (testnet: `accounts.admin`): registry admin, firewall admin, pool admin and issuer/admin of the three test SACs. It is a single hot key on testnet. In production these roles would be separate multisig/DAO-controlled addresses with delays; the contract code does not enforce that separation.
2. **Publisher keys** (3 on testnet): registered to the registry; each can only write its own source id. The firewall trusts that at most a minority is malicious or that the median plus deviation cap holds; the incident replay shows what happens when *all* sources agree on a bad price (the circuit breaker is the remaining single-step defence).
3. **Firewall contract**: the only address authorised to call guard-only pool functions in the protected deployment.
4. **Users / liquidators**: authorise only their own firewall calls; direct calls to guard-only pool functions fail authorisation.
5. **LP**: can add and remove unencumbered liquidity at will; cannot withdraw lent-out liquidity.

## Data and evaluation tooling

- `crates/oracle-firewall/examples/dataset_eval.rs`: loads `data/observations.json` (real daily XLM closes/volume from Coinbase, Kraken, Binance), runs the real-price legit/boundary cases, real snapshot checks and the stateful daily chain, and runs synthetic unsafe overlays on top of the real prices. Writes JSON to stdout (`evidence/dataset_eval.json`).
- `crates/oracle-firewall/examples/local_bench.rs`: native-host `env.cost_estimate()` benchmarks of baseline vs protected operations and a micro-scenario matrix. Writes JSON to stdout (`evidence/benchmarks/local_bench.json`).
- `crates/oracle-firewall/tests/replay.rs`: two `#[test]` suites — `real_market_data_contract_replay` (721 real days through real contract code) and `seeded_randomized_scenarios_preserve_invariants` (1,200 steps, 5 users, xorshift64* seed `0x0f1ae5d020260222`).
- `scripts/fetch-market-data.js`, `scripts/run-tests-and-collect.js`: data fetching with provenance and test runner/collector.
- `tools/e2e-testnet.js`: real Stellar testnet deployment and E2E scenario. Writes `evidence/testnet_e2e.json`.
- `tools/build-manifest.js`: builds `evidence/manifest.json` from the evidence files and self-checks the balance-flow invariants.
- `tools/verify-evidence.js`: the single verification command. Re-reads live chain state and re-verifies every published claim; writes `evidence/verification_report.json`.
