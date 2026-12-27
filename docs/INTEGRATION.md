# Developer Integration Guide

How to put Oracle firewall between a lending pool and its price sources, how to call it, and what a real production integration would still need. This guide describes the contracts in this repository; the tested reference implementation of every call is `tools/e2e-testnet.js`.

## Optional two-signer configuration

The published demo and existing runner use the original single-admin configuration. The following opt-in changes are covered by [local tests](../crates/oracle-firewall/tests/review.rs). The [isolated testnet receipts](../evidence/testnet-review/review.json) cover enrollment on both contracts after the base run, a USDC reference and single-signer rejections. The full two-asset reference check was exercised locally.

1. Before funding a new pool, verify the guard address, registry and policies. Call `enable_review(reviewer)` separately on the firewall and the pool with both signatures. Read back both `reviewer()` values. Enrollment is permanent. Use distinct, independently controlled accounts with recovery arrangements. Losing a signer can halt updates.
2. Both signers must call `set_reference(asset, price_e7, expires)` together for every priced asset. Use an independent price scaled by 10 million and an exclusive expiry in Unix seconds. Choose a short validity period and renew before expiry. The contract cannot prove source independence or enforce a maximum lifetime.
3. Check `reference(asset)` and sync each price. The existing step limit also applies against the fixed reference, including on the first observation. Syncs never move the reference. Out-of-band prices return code 12. Missing or expired references return 108 for otherwise valid data. Expiry can block liquidations. Renewing a reference does not reset accepted history or clear the step limit.
4. The reviewer must also authorize guard rotation on the enrolled pool and policy changes, oracle replacement and unpausing on the enrolled firewall. The admin can still pause alone. Registry administration remains separate.

## 1. Two integration shapes

### A. Guard pattern (implemented and tested here)

The pool keeps its accounting and token transfers; every risk-moving function requires authorisation from a `guard` address. Set `guard = firewall` and the only way to borrow, withdraw collateral or liquidate is through the firewall, which validates prices and policy first.

```
user / liquidator ──signed call──▶ oracle-firewall ──get_snapshot──▶ oracle-registry
                                        │  guard-core policy checks
                                        └──guard-only call──▶ lending-pool ──SAC transfers──▶ Stellar assets
```

- Pool functions that **must** be guard-only: `borrow`, `withdraw_collateral`, `liquidate`.
- Pool functions that stay open: `deposit_collateral` and `repay` (they only make a position safer), plus LP `add_liquidity` / `remove_liquidity`.
- `pool.set_guard(new_guard)` lets the admin rotate the guard (e.g. to pause the pool by pointing it at a cold address).

### B. Blend-compatible adapter (design sketch, not built)

Blend pools call a single, immutable SEP-40 oracle for every asset; the oracle contract address is fixed when the pool is created ([Blend docs](https://docs.blend.capital/pool-creators/selecting-an-oracle.md)). A Blend integration would therefore wrap the firewall logic in an adapter that the pool calls as its oracle, or create the pool with an adapter that routes risk checks through the firewall. SEP-40 explicitly recommends a proxy oracle contract for non-upgradeable consumers. The [separate testnet vault](../crates/blend-vault/src/lib.rs) calls Blend for its own position. It does not implement a pool-wide adapter or modify Blend. See `COMPETITIVE_ANALYSIS.md` and `IMPLEMENTATION_PLAN.md` §4.

## 2. Prerequisites

| Component | Requirement |
|---|---|
| Pool | A pool whose `borrow`, `withdraw_collateral` and `liquidate` call `require_guard` (the reference `lending-pool` does). |
| Oracle | A contract exposing `get_snapshot(asset: Address) -> Result<Snapshot, _>` where `Snapshot { asset, observations: Vec<SourceObservation> }` and `SourceObservation { source: u32, price: i128, decimals: u32, timestamp: u64, liquidity_depth_e7: i128 }`. The reference `oracle-registry` implements this; an adapter over SEP-40 / Chainlink / Pyth would produce the same shape. |
| Publishers | One key per `source_id` registered in the registry; each publishes `(asset, price, decimals, timestamp, liquidity_depth_e7)`. |
| Assets | Stellar Asset Contracts (or any token implementing the SAC interface) with the decimals declared in policy (`asset_decimals`). |

## 3. Deploy and configure

The full automated sequence is `node tools/e2e-testnet.js` (fresh keys, fresh contracts, full scenario). The order is:

1. **Build WASM** (already in `artifacts/wasm/`, hashes checked by the verifier):
   ```bash
   # soroban-sdk 30.x refuses a wasm build without a stellar-cli version in the environment
   export STELLAR_CLI_VERSION=30.1.0
   cargo rustc -p oracle-registry  --target wasm32v1-none --release --crate-type cdylib
   cargo rustc -p lending-pool     --target wasm32v1-none --release --crate-type cdylib
   cargo rustc -p oracle-firewall  --target wasm32v1-none --release --crate-type cdylib
   # outputs in target/wasm32v1-none/release/*.wasm; on 2026-12-21 these reproduced the
   # SHA-256 hashes pinned in evidence/manifest.json
   ```
2. **Deploy** the three WASM blobs; deploy (or reuse) the asset SACs.
3. **Initialise**:
   - `registry.initialize(admin)`
   - `firewall.initialize(admin, registry)`
   - `pool.initialize(admin, guard = firewall)`
4. **Register sources** (admin): `registry.register_source(source_id, publisher)` for each source, e.g. ids 1, 2, 3.
5. **Set policies** (firewall admin): `firewall.set_policy(asset, policy)` for every collateral and borrow asset. Example collateral policy and borrow policy from the testnet run (7-decimal test assets):

   ```json
   // collateral asset (e.g. XLM, USTRY)
   {
     "collateral_enabled": true, "borrow_enabled": false,
     "min_sources": 3, "max_staleness_secs": 300,
     "max_spread_bps": 500, "max_deviation_bps": 500,
     "min_liquidity_depth_e7": "100000000000",
     "max_price_change_bps": 2500, "asset_decimals": 7,
     "max_ltv_bps": 7000, "liquidation_threshold_bps": 8000, "liquidation_bonus_bps": 500,
     "max_total_debt_e7": 0
   }
   // borrow asset (e.g. USDC)
   {
     "collateral_enabled": false, "borrow_enabled": true,
     "min_sources": 3, "max_staleness_secs": 300,
     "max_spread_bps": 500, "max_deviation_bps": 500,
     "min_liquidity_depth_e7": "100000000000",
     "max_price_change_bps": 2500, "asset_decimals": 7,
     "max_ltv_bps": 0, "liquidation_threshold_bps": 0, "liquidation_bonus_bps": 0,
     "max_total_debt_e7": "10000000000000000"
   }
   ```

   Notes:
   - The default policy in the contracts and unit/replay tests is `max_staleness_secs = 60`. The testnet run uses **300 s** so three sequential publisher transactions do not expire mid-scenario. Pick a value that matches your publisher cadence and block time; 60 s is stricter.
   - `min_sources` must be <= the number of publishers that actually publish for that asset. With `min_sources = 3` every accepted price used all three publishers.
   - `max_price_change_bps = 2500` is the 25% single-step circuit breaker. `10_000` disables the breaker (tested as a boundary, not recommended).
   - `max_ltv_bps` must be `> 0` for an enabled collateral asset and `<= liquidation_threshold_bps`.
   - `max_total_debt_e7` is the pool-wide debt cap for a borrow asset, in USD e7 (must be `> 0` when `borrow_enabled`; the testnet run uses `10000000000000000`, a $1,000,000,000 cap).
   - `asset_decimals` is the token's decimal precision (7 for the test SACs), not the oracle price decimals. Oracle prices are normalised from up to 14 decimals to 7.
6. **Seed liquidity**: LP calls `pool.add_liquidity(provider, asset, amount)` (requires provider auth).
7. **Publish observations**: each publisher calls `registry.publish(publisher, source_id, asset, price, decimals, timestamp, liquidity_depth_e7)`. The timestamp must not be in the future relative to ledger time and must be within `max_staleness_secs`.
8. **Bootstrap the accepted price**: the first accepted price has no breaker baseline. Call `firewall.sync_price(asset)` (permissionless) or let the first borrow set it. Bootstrap carefully for thin assets (see `LIMITATIONS.md` §1.1).
9. **Users**:
   - deposit collateral: `firewall.deposit(user, pool, asset, amount)`
   - borrow: `firewall.borrow(user, pool, collateral_asset, borrow_asset, collateral_amount, borrow_amount)` (strict) or `firewall.borrow_checked(...)` (attestable)
   - withdraw: `firewall.withdraw(user, pool, collateral_asset, amount)`
   - repay: `pool.repay(user, borrow_asset, amount)` directly (no guard, no oracle read)
   - liquidate: `firewall.liquidate(liquidator, pool, user, collateral_asset, borrow_asset, repay_amount)`
   - read-only: `firewall.quote_borrow(...)`, `firewall.health(user, pool)`

## 4. Calling from Rust

Add the crate as a path dependency and use the generated client:

```rust
use oracle_firewall::{OracleFirewallClient};
use soroban_sdk::{Address, Env};

pub fn try_borrow(
    env: &Env,
    firewall: &Address,
    user: &Address,
    pool: &Address,
    collateral: &Address,
    borrow_asset: &Address,
    borrow_amount: i128,
) -> Result<oracle_firewall::Decision, oracle_firewall::Error> {
    let client = OracleFirewallClient::new(env, firewall);
    // `try_` returns Result<Result<Decision, Error>, InvokeError> for cross-contract calls.
    client.try_borrow_checked(user, pool, collateral, borrow_asset, &0, &borrow_amount)
        .map_err(|_| oracle_firewall::Error::PoolRejected)?
}
```

For a strict borrow inside another contract, call `try_borrow(...)`; any `Err` means the whole transaction reverts. For an attestable call, `borrow_checked` returns `Ok(Decision { accepted: false, code, .. })` on policy rejections - always check `decision.accepted`, and check the outer `Result` for structural errors. (The generated client method signatures follow the contract entry points in `crates/oracle-firewall/src/lib.rs`; the snippet is illustrative - the in-repo integration tests in `crates/oracle-firewall/tests/` are the compiled reference.)

## 5. Calling from JavaScript / TypeScript

The tested pattern is in `tools/e2e-testnet.js` (uses `@stellar/stellar-sdk` 17.5.0, pinned in `tools/package-lock.json`):

```js
const { contract, Keypair, Address, nativeToScVal, scValToNative } = require('@stellar/stellar-sdk');
const fs = require('node:fs');

// Build a typed client from the local WASM spec (the same wasm that was deployed).
const firewall = await contract.Client.fromWasm(
  fs.readFileSync('artifacts/wasm/oracle_firewall.wasm'),
  { rpcUrl, networkPassphrase, publicKey: user.publicKey(), contractId: firewallId },
);

// Attestable borrow: policy rejections return a Decision with accepted=false and a tx hash.
const sent = await firewall.borrow_checked({
  user: user.publicKey(),
  pool: protectedPoolId,
  collateral_asset: ustrySac,
  borrow_asset: usdcSac,
  collateral_amount: 0n,
  borrow_amount: 150_000n * 10_000_000n,
});
const decision = scValToNative(sent.getTransactionResponse.returnValue);
// decision.accepted === false, decision.code === 12n (CircuitBreaker)
```

- The caller (`user`) must be the transaction source and must sign; nested auth (`user.require_auth()` inside the firewall, `guard.require_auth()` inside the pool) is handled by Soroban.
- For a **strict** call use `firewall.borrow(...)`; the transaction fails with the contract error code and reverts.
- `tools/e2e-testnet.js` wraps submission, polling and outcome recording in an `execute(...)` helper; reuse it rather than copying polling logic.

## 6. Handling decisions and errors

| Result | Meaning | What an integrator should do |
|---|---|---|
| `Decision.accepted == true, code == 0` | Borrow accepted; funds moved; `("fw","accepted")` and pool `borrow` events emitted | Proceed / index the events |
| `Decision.accepted == false, code == c` (from `borrow_checked`) | Policy rejection attested on-chain: `Stats.rejected++`, `("fw","rejected", (user, coll, borrow, c, count))`, no pool call, no funds moved, no price state change | Surface the reason to the user; optionally alert on spikes of `code 12`/`code 11`/`code 103` |
| Transaction `Err(Error)` from strict `borrow` / `withdraw` / `liquidate` | Reverted entirely; no state change, no receipt | Decode the contract error code (table below) |
| Transaction `Err(PoolRejected 105)` from `borrow_checked` | Structural/pool failure (e.g. insufficient pool liquidity, wrong position asset) - **not** attested; reverts | Treat as a hard failure; check pool liquidity/position |
| Transaction abort / host trap from oracle | Fail-closed; no state change | Retry after oracle is healthy; alert |

Error codes (full table in `ARCHITECTURE.md`): 1-25 `RiskError` (2 NonPositivePrice, 3 UnsupportedDecimals, 4 AssetMismatch, 5 NoObservations, 6 TooManySources, 7 InsufficientSources, 8 StaleObservation, 9 FutureTimestamp, 10 InsufficientLiquidity, 11 ConflictingSources, 12 CircuitBreaker, 13 Overflow, 14 InvalidPolicy, 15 InsufficientCollateral, 16 ExposureExceeded, 17 NotLiquidatable, 18 SeizeExceedsCollateral, 19 UnsupportedAsset, 20 CollateralDisabled, 21 BorrowDisabled, 22 PriceTooSmall, 23 PositionAssetMismatch, 24 RepayExceedsDebt, 25 InvalidTimestamp); 100 NotInitialized, 101 AlreadyInitialized, 102 Unauthorized, 103 OracleUnavailable, 104 InvalidOracleResponse, 105 PoolRejected, 106 InvalidConfig, 107 Paused, 108 ReferenceUnavailable (optional review).

Events to index:

| Emitter | Topics | Data |
|---|---|---|
| firewall | `("fw","accepted")` | `(user, collateral_asset, borrow_asset, collateral_value_e7, debt_value_e7, collateral_price_e7)` |
| firewall | `("fw","rejected")` | `(user, collateral_asset, borrow_asset, code, rejected_count)` |
| firewall | `("fw","liq_ok")` | `(liquidator, user, repay_amount, seize_amount)` |
| firewall | `("fw","withdraw")`, `("fw","deposit")`, `("fw","pricesync")`, `("fw","policy")`, `("fw","paused")`, `("fw","oracle")` | see `ARCHITECTURE.md` |
| pool | `("pool","borrow")`, `("pool","wd_coll")`, `("pool","liquidate")`, `("pool","repay")`, `("pool","dep_coll")`, ... | see `crates/lending-pool/src/lib.rs` |

## 7. Operating the firewall

- **Monitoring signals**: `Stats.rejected`, `Stats.last_reject_code`, `Stats.price_syncs`, and the `fw,rejected` event stream. A burst of `code 12` (CircuitBreaker) or `code 11` (ConflictingSources) on an asset is a signal to investigate, not something to suppress.
- **Heartbeat**: anyone can call `sync_price(asset)` (pays their own fee) to advance the accepted price within the breaker; it also updates `Stats.price_syncs` and resets `last_reject_code`.
- **Pause**: admin calls `firewall.set_paused(true)`. Risk operations reject with `Paused` (107); `repay` at the pool still works. Unpause with `set_paused(false)`.
- **Oracle outage**: registry `set_maintenance(true)` makes the firewall reject with `OracleUnavailable` (103) and recover automatically when maintenance is turned off and fresh observations exist.
- **Changing policy**: `set_policy` replaces the whole policy record and is immediate (no timelock). Review changes carefully; production should add a timelock (see below).
- **Storage TTL**: state-changing entry points bump instance TTL and persistent writes bump their entries (threshold ~7 days, extend to ~60 days). Keep the contracts alive with periodic transactions or TTL extension; the verifier's `tools/extend-evidence-ttl.js` shows how to extend arbitrary live entries permissionlessly.

## 8. Production checklist (not satisfied by this prototype)

- [ ] External security audit and formal verification of `guard-core` arithmetic and firewall state transitions.
- [ ] Separate admin roles (registry admin, policy admin, pool admin) behind multisig + timelock; `set_policy`, `set_oracle`, `set_guard`, `set_paused` delayed.
- [ ] Bootstrap/listing policy for new assets (initial LTV ramp, minimum history, independent reference price).
- [ ] TWAP and cumulative-drift limits alongside the single-step breaker.
- [ ] Independent liquidity/depth source instead of self-reported `liquidity_depth_e7`.
- [ ] Production oracle adapter (SEP-40, Chainlink `data_id`, Pyth) feeding the snapshot shape; multiple independent publishers or providers.
- [ ] Monitoring/alerting on `fw,rejected`/`fw,accepted`, incident runbook, disclosure policy and bug bounty.
- [ ] Pool-level controls: supply caps, isolation mode for thin collateral, withdrawal queues if appropriate.
- [ ] Reproducible deployment scripts for mainnet with hardware-wallet/multisig signing; this repository only has testnet tooling.
- [ ] Mainnet dry run with small caps before raising exposure.

## 9. Non-goals and honest boundaries

- The firewall is **not** an oracle and does not fetch market data itself.
- With review disabled, it does **not** prevent a colluding quorum, a manipulated first observation, or gradual inflation in steps under the breaker from passing (subject to the exposure cap and manual pause).
- It does **not** make the reference pool production-ready: the pool has no interest model, no bTokens, no flash loans and one collateral/one debt asset per position.
- The separate [Blend vault](../crates/blend-vault/src/lib.rs) calls a testnet pool without modifying it. Its checks apply only to the vault position.
