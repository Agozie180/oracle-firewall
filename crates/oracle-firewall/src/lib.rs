//! Oracle firewall: the guarded risk layer between users and a lending pool.
//!
//! The pool only accepts `borrow`, `withdraw_collateral` and `liquidate` when
//! they come from its configured `guard`, which in a protected deployment is
//! this contract. The firewall:
//!
//! 1. pulls a multi-source snapshot from the oracle registry,
//! 2. validates quorum, freshness, liquidity depth, source agreement and a
//!    circuit breaker against the last accepted price (`guard-core`),
//! 3. values collateral (floored) and debt (ceiled) at 7 decimals,
//! 4. enforces LTV, pool-wide exposure caps and liquidation safety, and
//! 5. only then calls the pool. On any policy failure no pool call is made and
//!    no price state is updated.
//!
//! Two borrow entry points exist:
//! * `borrow` is strict: a rejected request returns a contract error and the
//!   whole transaction reverts.
//! * `borrow_checked` is attestable: a policy rejection is recorded on chain
//!   (counter + event, no asset movement, no price update) and returned as
//!   `Decision { accepted: false, code, .. }`. This is what the testnet
//!   evidence uses so that blocked attacks have real transaction hashes.
//!
//! Neither entry point skips a check; they share the same `approve_borrow`.

#![no_std]
#![allow(deprecated)] // env.events().publish: the SDK 30 #[contractevent] migration is noted in docs/LIMITATIONS.md

mod clients;

use clients::{LendingPoolClient, OracleRegistryClient, PoolClientError, RegistryClientError};
use guard_core::{
    self as guard, AggregatedPrice, PricePolicy as CorePolicy, PriceState as CorePriceState,
    RawObservation, RiskError,
};
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, Address,
    ConversionError, Env, InvokeError,
};

const TTL_THRESHOLD: u32 = 17_280 * 7;
const TTL_EXTEND_TO: u32 = 17_280 * 60;

/// Contract-level error codes. Risk codes 1..=25 mirror `guard_core::RiskError`.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    ZeroAmount = 1,
    NonPositivePrice = 2,
    UnsupportedDecimals = 3,
    AssetMismatch = 4,
    NoObservations = 5,
    TooManySources = 6,
    InsufficientSources = 7,
    StaleObservation = 8,
    FutureTimestamp = 9,
    InsufficientLiquidity = 10,
    ConflictingSources = 11,
    CircuitBreaker = 12,
    Overflow = 13,
    InvalidPolicy = 14,
    InsufficientCollateral = 15,
    ExposureExceeded = 16,
    NotLiquidatable = 17,
    SeizeExceedsCollateral = 18,
    UnsupportedAsset = 19,
    CollateralDisabled = 20,
    BorrowDisabled = 21,
    PriceTooSmall = 22,
    PositionAssetMismatch = 23,
    RepayExceedsDebt = 24,
    InvalidTimestamp = 25,

    NotInitialized = 100,
    AlreadyInitialized = 101,
    Unauthorized = 102,
    OracleUnavailable = 103,
    InvalidOracleResponse = 104,
    PoolRejected = 105,
    InvalidConfig = 106,
    Paused = 107,
    ReferenceUnavailable = 108,
}

impl From<RiskError> for Error {
    fn from(e: RiskError) -> Self {
        match e {
            RiskError::ZeroAmount => Error::ZeroAmount,
            RiskError::NonPositivePrice => Error::NonPositivePrice,
            RiskError::UnsupportedDecimals => Error::UnsupportedDecimals,
            RiskError::AssetMismatch => Error::AssetMismatch,
            RiskError::NoObservations => Error::NoObservations,
            RiskError::TooManySources => Error::TooManySources,
            RiskError::InsufficientSources => Error::InsufficientSources,
            RiskError::StaleObservation => Error::StaleObservation,
            RiskError::FutureTimestamp => Error::FutureTimestamp,
            RiskError::InsufficientLiquidity => Error::InsufficientLiquidity,
            RiskError::ConflictingSources => Error::ConflictingSources,
            RiskError::CircuitBreaker => Error::CircuitBreaker,
            RiskError::Overflow => Error::Overflow,
            RiskError::InvalidPolicy => Error::InvalidPolicy,
            RiskError::InsufficientCollateral => Error::InsufficientCollateral,
            RiskError::ExposureExceeded => Error::ExposureExceeded,
            RiskError::NotLiquidatable => Error::NotLiquidatable,
            RiskError::SeizeExceedsCollateral => Error::SeizeExceedsCollateral,
            RiskError::UnsupportedAsset => Error::UnsupportedAsset,
            RiskError::CollateralDisabled => Error::CollateralDisabled,
            RiskError::BorrowDisabled => Error::BorrowDisabled,
            RiskError::PriceTooSmall => Error::PriceTooSmall,
            RiskError::PositionAssetMismatch => Error::PositionAssetMismatch,
            RiskError::RepayExceedsDebt => Error::RepayExceedsDebt,
            RiskError::InvalidTimestamp => Error::InvalidTimestamp,
        }
    }
}

impl Error {
    /// True for rejections that are caused by risk policy / oracle data /
    /// pause state and should be recorded as a blocked operation by
    /// `borrow_checked`. Structural errors (auth, init, pool accounting) and
    /// bad admin configuration are not recorded as policy rejections.
    pub fn is_policy_rejection(self) -> bool {
        let code = self as u32;
        code <= 25
            || matches!(
                self,
                Error::Paused
                    | Error::ReferenceUnavailable
                    | Error::OracleUnavailable
                    | Error::InvalidOracleResponse
            )
    }
}

/// Risk configuration for one priced asset. One record can enable the asset as
/// collateral, as a borrow asset, or both.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetPolicy {
    pub collateral_enabled: bool,
    pub borrow_enabled: bool,
    pub min_sources: u32,
    pub max_staleness_secs: u64,
    pub max_spread_bps: u32,
    pub max_deviation_bps: u32,
    pub min_liquidity_depth_e7: i128,
    pub max_price_change_bps: u32,
    pub asset_decimals: u32,
    pub max_ltv_bps: u32,
    pub liquidation_threshold_bps: u32,
    pub liquidation_bonus_bps: u32,
    pub max_total_debt_e7: i128,
}

impl AssetPolicy {
    pub fn core_policy(&self) -> CorePolicy {
        CorePolicy {
            min_sources: self.min_sources,
            max_staleness_secs: self.max_staleness_secs,
            max_spread_bps: self.max_spread_bps,
            max_deviation_bps: self.max_deviation_bps,
            min_liquidity_depth_e7: self.min_liquidity_depth_e7,
            max_price_change_bps: self.max_price_change_bps,
            asset_decimals: self.asset_decimals,
            max_ltv_bps: self.max_ltv_bps,
            liquidation_threshold_bps: self.liquidation_threshold_bps,
            liquidation_bonus_bps: self.liquidation_bonus_bps,
            max_total_debt_e7: self.max_total_debt_e7,
        }
    }
}

/// Firewall's record of the last accepted price for an asset.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceState {
    pub last_price_e7: i128,
    pub last_observed_at: u64,
    pub initialized: bool,
}

/// Result of a guarded operation. `accepted == false` only occurs from
/// `borrow_checked`; strict entry points return `Err` instead.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Decision {
    pub accepted: bool,
    pub code: u32,
    pub collateral_value_e7: i128,
    pub debt_value_e7: i128,
    pub collateral_price_e7: i128,
    pub sources_used: u32,
    pub seize_amount: i128,
}

impl Decision {
    fn rejected(code: u32) -> Self {
        Decision {
            accepted: false,
            code,
            collateral_value_e7: 0,
            debt_value_e7: 0,
            collateral_price_e7: 0,
            sources_used: 0,
            seize_amount: 0,
        }
    }
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DecisionStats {
    pub accepted: u32,
    pub rejected: u32,
    pub last_reject_code: u32,
    pub price_syncs: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceView {
    pub asset: Address,
    pub price_e7: i128,
    pub min_e7: i128,
    pub max_e7: i128,
    pub sources_used: u32,
    pub observed_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Health {
    pub liquidatable: bool,
    pub collateral_value_e7: i128,
    pub debt_value_e7: i128,
    pub health_factor_bps: u32,
    pub collateral_price_e7: i128,
}

#[contracttype]
enum DataKey {
    Reviewer,
    Reference(Address),
    Admin,
    Oracle,
    Paused,
    Policy(Address),
    Price(Address),
    Stats,
}

#[contract]
pub struct OracleFirewall;

#[contractimpl]
impl OracleFirewall {
    /// One-way opt-in. Verify both keys before enabling, as losing either
    /// signer prevents subsequent configuration changes.
    pub fn enable_review(env: Env, reviewer: Address) -> Result<(), Error> {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        if admin == reviewer || Self::reviewer(env.clone()).is_some() {
            return Err(Error::InvalidConfig);
        }
        reviewer.require_auth();
        env.storage().instance().set(&DataKey::Reviewer, &reviewer);
        Self::bump_instance(&env);
        env.events().publish((symbol_short!("review"),), reviewer);
        Ok(())
    }

    pub fn reviewer(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Reviewer)
    }

    pub fn initialize(env: Env, admin: Address, oracle: Address) -> Result<(), Error> {
        admin.require_auth();
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::AlreadyInitialized);
        }
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Oracle, &oracle);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(
            &DataKey::Stats,
            &DecisionStats {
                accepted: 0,
                rejected: 0,
                last_reject_code: 0,
                price_syncs: 0,
            },
        );
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("fw"), symbol_short!("init")),
            (admin, oracle),
        );
        Ok(())
    }

    // ------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------

    /// A separately sourced price in e7, with an exclusive expiry.
    /// Syncs and settlements never move this reference.
    pub fn set_reference(
        env: Env,
        asset: Address,
        price_e7: i128,
        expires: u64,
    ) -> Result<(), Error> {
        Self::admin(env.clone()).require_auth();
        Self::reviewer(env.clone())
            .ok_or(Error::InvalidConfig)?
            .require_auth();
        Self::load_policy(&env, &asset)?;
        if price_e7 <= 0 || expires <= env.ledger().timestamp() {
            return Err(Error::InvalidConfig);
        }
        env.storage()
            .instance()
            .set(&DataKey::Reference(asset.clone()), &(price_e7, expires));
        Self::bump_instance(&env);
        env.events()
            .publish((symbol_short!("reference"), asset), (price_e7, expires));
        Ok(())
    }

    pub fn reference(env: Env, asset: Address) -> Option<(i128, u64)> {
        env.storage().instance().get(&DataKey::Reference(asset))
    }

    pub fn set_policy(env: Env, asset: Address, policy: AssetPolicy) -> Result<(), Error> {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        if let Some(reviewer) = Self::reviewer(env.clone()) {
            reviewer.require_auth();
        }
        let core_policy = policy.core_policy();
        guard::validate_policy(&core_policy).map_err(Error::from)?;
        if policy.collateral_enabled
            && (policy.max_ltv_bps == 0 || policy.liquidation_threshold_bps < policy.max_ltv_bps)
        {
            return Err(Error::InvalidPolicy);
        }
        if !policy.collateral_enabled && !policy.borrow_enabled {
            return Err(Error::InvalidPolicy);
        }
        if policy.borrow_enabled && policy.max_total_debt_e7 == 0 {
            return Err(Error::InvalidPolicy);
        }
        env.storage()
            .instance()
            .set(&DataKey::Policy(asset.clone()), &policy);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("fw"), symbol_short!("policy")),
            (asset, policy.max_ltv_bps),
        );
        Ok(())
    }

    pub fn set_oracle(env: Env, oracle: Address) -> Result<(), Error> {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        if let Some(reviewer) = Self::reviewer(env.clone()) {
            reviewer.require_auth();
        }
        env.storage().instance().set(&DataKey::Oracle, &oracle);
        Self::bump_instance(&env);
        env.events()
            .publish((symbol_short!("fw"), symbol_short!("oracle")), oracle);
        Ok(())
    }

    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        let admin = Self::admin(env.clone());
        admin.require_auth();
        if !paused {
            if let Some(reviewer) = Self::reviewer(env.clone()) {
                reviewer.require_auth();
            }
        }
        env.storage().instance().set(&DataKey::Paused, &paused);
        Self::bump_instance(&env);
        env.events()
            .publish((symbol_short!("fw"), symbol_short!("paused")), paused);
        Ok(())
    }

    // ------------------------------------------------------------------
    // Price sync (permissionless heartbeat)
    // ------------------------------------------------------------------

    /// Re-evaluates the oracle snapshot for `asset` against the last accepted
    /// price and, if every check passes, stores the new accepted price.
    ///
    /// This lets a legitimate price drift in steps no larger than the circuit
    /// breaker, without requiring a borrow/liquidation at every step. It cannot
    /// jump the breaker in one call and never accepts an invalid snapshot.
    pub fn sync_price(env: Env, asset: Address) -> Result<PriceView, Error> {
        if Self::paused(env.clone()) {
            return Err(Error::Paused);
        }
        let policy = Self::load_policy(&env, &asset)?;
        let agg = Self::aggregate_for(&env, &asset, &policy)?;
        Self::accept_price(&env, &asset, &agg);
        let mut stats = Self::stats(env.clone());
        stats.price_syncs = stats.price_syncs.saturating_add(1);
        stats.last_reject_code = 0;
        env.storage().instance().set(&DataKey::Stats, &stats);
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("fw"), symbol_short!("pricesync")),
            (
                asset.clone(),
                agg.median_e7,
                agg.sources_used,
                agg.observed_at,
            ),
        );
        Ok(PriceView {
            asset,
            price_e7: agg.median_e7,
            min_e7: agg.min_e7,
            max_e7: agg.max_e7,
            sources_used: agg.sources_used,
            observed_at: agg.observed_at,
        })
    }

    // ------------------------------------------------------------------
    // Collateral deposit / withdraw
    // ------------------------------------------------------------------

    /// Deposits collateral into the pool after checking the asset is enabled
    /// as collateral and the firewall is not paused.
    pub fn deposit(
        env: Env,
        user: Address,
        pool: Address,
        asset: Address,
        amount: i128,
    ) -> Result<(), Error> {
        user.require_auth();
        if Self::paused(env.clone()) {
            return Err(Error::Paused);
        }
        if amount <= 0 {
            return Err(Error::ZeroAmount);
        }
        let policy = Self::load_policy(&env, &asset)?;
        if !policy.collateral_enabled {
            return Err(Error::CollateralDisabled);
        }
        let client = LendingPoolClient::new(&env, &pool);
        map_pool(client.try_deposit_collateral(&user, &asset, &amount))?;
        Self::bump_instance(&env);
        env.events().publish(
            (symbol_short!("fw"), symbol_short!("deposit")),
            (user, asset, amount),
        );
        Ok(())
    }

    /// Withdraws collateral. With no debt, no price is needed. With debt, both
    /// the collateral and debt prices must be valid and the remaining position
    /// must stay at or above the liquidation threshold.
    pub fn withdraw(
        env: Env,
        user: Address,
        pool: Address,
        collateral_asset: Address,
        amount: i128,
    ) -> Result<Decision, Error> {
        user.require_auth();
        if Self::paused(env.clone()) {
            return Err(Error::Paused);
        }
        if amount <= 0 {
            return Err(Error::ZeroAmount);
        }
        let client = LendingPoolClient::new(&env, &pool);
        let pos = client.position(&user);
        // Direct deposits can include unlisted assets. With no debt the
        // authenticated owner needs no valuation or listing to exit.
        let debt_policy = if pos.debt > 0 {
            let policy = Self::load_policy(&env, &collateral_asset)?;
            if !policy.collateral_enabled {
                return Err(Error::CollateralDisabled);
            }
            Some(policy)
        } else {
            None
        };
        match &pos.collateral_asset {
            Some(a) if *a == collateral_asset => {}
            _ => return Err(Error::PositionAssetMismatch),
        }
        if amount > pos.collateral {
            return Err(Error::InsufficientCollateral);
        }
        let remaining = pos.collateral - amount;

        let mut decision = Decision {
            accepted: true,
            code: 0,
            collateral_value_e7: 0,
            debt_value_e7: 0,
            collateral_price_e7: 0,
            sources_used: 0,
            seize_amount: 0,
        };

        if let Some(coll_policy) = debt_policy {
            let borrow_asset = pos
                .borrow_asset
                .clone()
                .ok_or(Error::PositionAssetMismatch)?;
            let borrow_policy = Self::load_policy(&env, &borrow_asset)?;
            let coll_price = Self::aggregate_for(&env, &collateral_asset, &coll_policy)?;
            let borrow_price = Self::aggregate_for(&env, &borrow_asset, &borrow_policy)?;
            // A full withdrawal while debt exists leaves zero collateral. That
            // is not a "zero amount" input error: it is an under-collateralized
            // position and is reported as InsufficientCollateral below.
            let coll_after_value = if remaining == 0 {
                0
            } else {
                guard::value_e7_floor(remaining, coll_price.median_e7, coll_policy.asset_decimals)
                    .map_err(Error::from)?
            };
            let debt_value = guard::value_e7_ceil(
                pos.debt,
                borrow_price.median_e7,
                borrow_policy.asset_decimals,
            )
            .map_err(Error::from)?;
            guard::check_withdraw(
                coll_after_value,
                debt_value,
                coll_policy.liquidation_threshold_bps,
            )
            .map_err(Error::from)?;
            Self::accept_price(&env, &collateral_asset, &coll_price);
            Self::accept_price(&env, &borrow_asset, &borrow_price);
            decision.collateral_value_e7 = coll_after_value;
            decision.debt_value_e7 = debt_value;
            decision.collateral_price_e7 = coll_price.median_e7;
            decision.sources_used = coll_price.sources_used;
        }

        map_pool(client.try_withdraw_collateral(&user, &collateral_asset, &amount))?;
        Self::record_accepted(&env);
        env.events().publish(
            (symbol_short!("fw"), symbol_short!("withdraw")),
            (user, collateral_asset, amount),
        );
        Ok(decision)
    }

    // ------------------------------------------------------------------
    // Borrow
    // ------------------------------------------------------------------

    /// Strict guarded borrow. Any policy failure returns `Err` and reverts.
    pub fn borrow(
        env: Env,
        user: Address,
        pool: Address,
        collateral_asset: Address,
        borrow_asset: Address,
        collateral_amount: i128,
        borrow_amount: i128,
    ) -> Result<Decision, Error> {
        user.require_auth();
        let (decision, coll_price, borrow_price) = Self::approve_borrow(
            &env,
            &user,
            &pool,
            &collateral_asset,
            &borrow_asset,
            collateral_amount,
            borrow_amount,
        )?;
        Self::execute_borrow(
            &env,
            &user,
            &pool,
            &collateral_asset,
            &borrow_asset,
            collateral_amount,
            borrow_amount,
        )?;
        Self::accept_price(&env, &collateral_asset, &coll_price);
        Self::accept_price(&env, &borrow_asset, &borrow_price);
        Self::record_accepted(&env);
        Self::emit_accepted(&env, &user, &collateral_asset, &borrow_asset, &decision);
        Ok(decision)
    }

    /// Attestable guarded borrow. Policy rejections (including oracle outage,
    /// stale/thin/conflicting data, circuit breaker, LTV/exposure breaches) are
    /// recorded on chain as a rejection event and counter, return
    /// `Decision { accepted: false, code }`, and move no assets.
    /// Authorization failures still fail the transaction.
    pub fn borrow_checked(
        env: Env,
        user: Address,
        pool: Address,
        collateral_asset: Address,
        borrow_asset: Address,
        collateral_amount: i128,
        borrow_amount: i128,
    ) -> Result<Decision, Error> {
        user.require_auth();
        let approved = Self::approve_borrow(
            &env,
            &user,
            &pool,
            &collateral_asset,
            &borrow_asset,
            collateral_amount,
            borrow_amount,
        );
        let (decision, coll_price, borrow_price) = match approved {
            Ok(v) => v,
            Err(e) if e.is_policy_rejection() => {
                let stats = Self::record_rejected(&env, e);
                env.events().publish(
                    (symbol_short!("fw"), symbol_short!("rejected")),
                    (
                        user,
                        collateral_asset,
                        borrow_asset,
                        e as u32,
                        stats.rejected,
                    ),
                );
                return Ok(Decision::rejected(e as u32));
            }
            Err(e) => return Err(e),
        };
        Self::execute_borrow(
            &env,
            &user,
            &pool,
            &collateral_asset,
            &borrow_asset,
            collateral_amount,
            borrow_amount,
        )?;
        Self::accept_price(&env, &collateral_asset, &coll_price);
        Self::accept_price(&env, &borrow_asset, &borrow_price);
        Self::record_accepted(&env);
        Self::emit_accepted(&env, &user, &collateral_asset, &borrow_asset, &decision);
        Ok(decision)
    }

    /// Read-only quote of the borrow decision under current chain state.
    pub fn quote_borrow(
        env: Env,
        user: Address,
        pool: Address,
        collateral_asset: Address,
        borrow_asset: Address,
        collateral_amount: i128,
        borrow_amount: i128,
    ) -> Result<Decision, Error> {
        let (decision, _, _) = Self::approve_borrow(
            &env,
            &user,
            &pool,
            &collateral_asset,
            &borrow_asset,
            collateral_amount,
            borrow_amount,
        )?;
        Ok(decision)
    }

    // ------------------------------------------------------------------
    // Liquidation
    // ------------------------------------------------------------------

    /// Guarded liquidation. Requires healthy oracle data for both assets, the
    /// position to be strictly below its liquidation threshold, and the seize
    /// amount to fit inside the collateral.
    pub fn liquidate(
        env: Env,
        liquidator: Address,
        pool: Address,
        user: Address,
        collateral_asset: Address,
        borrow_asset: Address,
        repay_amount: i128,
    ) -> Result<Decision, Error> {
        liquidator.require_auth();
        if Self::paused(env.clone()) {
            return Err(Error::Paused);
        }
        if repay_amount <= 0 {
            return Err(Error::ZeroAmount);
        }
        let coll_policy = Self::load_policy(&env, &collateral_asset)?;
        let borrow_policy = Self::load_policy(&env, &borrow_asset)?;

        let coll_price = Self::aggregate_for(&env, &collateral_asset, &coll_policy)?;
        let borrow_price = Self::aggregate_for(&env, &borrow_asset, &borrow_policy)?;

        let client = LendingPoolClient::new(&env, &pool);
        let pos = client.position(&user);
        match &pos.collateral_asset {
            Some(a) if *a == collateral_asset && pos.collateral > 0 => {}
            _ => return Err(Error::PositionAssetMismatch),
        }
        match &pos.borrow_asset {
            Some(a) if *a == borrow_asset && pos.debt > 0 => {}
            _ => return Err(Error::PositionAssetMismatch),
        }
        if repay_amount > pos.debt {
            return Err(Error::RepayExceedsDebt);
        }

        let coll_value = guard::value_e7_floor(
            pos.collateral,
            coll_price.median_e7,
            coll_policy.asset_decimals,
        )
        .map_err(Error::from)?;
        let debt_value = guard::value_e7_ceil(
            pos.debt,
            borrow_price.median_e7,
            borrow_policy.asset_decimals,
        )
        .map_err(Error::from)?;
        if !guard::is_liquidatable(
            coll_value,
            debt_value,
            coll_policy.liquidation_threshold_bps,
        )
        .map_err(Error::from)?
        {
            return Err(Error::NotLiquidatable);
        }

        // Floor once in collateral units. Rounding each USD conversion up
        // can pay more than the configured bonus on small repayments.
        // Debt valuation above checked debt * price fits i128 and repay <= debt.
        // With <=18 decimals and <=15,000 bps both products fit in 202 bits.
        let wide = |n: i128| soroban_sdk::U256::from_u128(&env, n as u128);
        let numerator = wide(repay_amount)
            .mul(&wide(borrow_price.median_e7))
            .mul(&wide(
                guard::BPS_DENOM + coll_policy.liquidation_bonus_bps as i128,
            ))
            .mul(&wide(guard::pow10(coll_policy.asset_decimals)?));
        let denominator = wide(coll_price.median_e7)
            .mul(&wide(guard::BPS_DENOM))
            .mul(&wide(guard::pow10(borrow_policy.asset_decimals)?));
        let seize_amount = numerator
            .div(&denominator)
            .to_u128()
            .and_then(|v| i128::try_from(v).ok())
            .ok_or(Error::Overflow)?;
        if seize_amount == 0 {
            return Err(Error::ZeroAmount);
        }
        if seize_amount > pos.collateral {
            return Err(Error::SeizeExceedsCollateral);
        }

        map_pool(client.try_liquidate(
            &liquidator,
            &user,
            &borrow_asset,
            &repay_amount,
            &collateral_asset,
            &seize_amount,
        ))?;
        Self::accept_price(&env, &collateral_asset, &coll_price);
        Self::accept_price(&env, &borrow_asset, &borrow_price);
        Self::record_accepted(&env);
        env.events().publish(
            (symbol_short!("fw"), symbol_short!("liq_ok")),
            (liquidator, user, repay_amount, seize_amount),
        );
        Ok(Decision {
            accepted: true,
            code: 0,
            collateral_value_e7: coll_value,
            debt_value_e7: debt_value,
            collateral_price_e7: coll_price.median_e7,
            sources_used: coll_price.sources_used,
            seize_amount,
        })
    }

    // ------------------------------------------------------------------
    // Views
    // ------------------------------------------------------------------

    /// Current health of a user's position under validated oracle prices.
    pub fn health(env: Env, user: Address, pool: Address) -> Result<Health, Error> {
        let client = LendingPoolClient::new(&env, &pool);
        let pos = client.position(&user);
        let coll_asset = pos
            .collateral_asset
            .clone()
            .ok_or(Error::PositionAssetMismatch)?;
        let coll_policy = Self::load_policy(&env, &coll_asset)?;
        let coll_price = Self::aggregate_for(&env, &coll_asset, &coll_policy)?;
        let coll_value = guard::value_e7_floor(
            pos.collateral,
            coll_price.median_e7,
            coll_policy.asset_decimals,
        )
        .map_err(Error::from)?;
        if pos.debt == 0 {
            return Ok(Health {
                liquidatable: false,
                collateral_value_e7: coll_value,
                debt_value_e7: 0,
                health_factor_bps: u32::MAX,
                collateral_price_e7: coll_price.median_e7,
            });
        }
        let borrow_asset = pos
            .borrow_asset
            .clone()
            .ok_or(Error::PositionAssetMismatch)?;
        let borrow_policy = Self::load_policy(&env, &borrow_asset)?;
        let borrow_price = Self::aggregate_for(&env, &borrow_asset, &borrow_policy)?;
        let debt_value = guard::value_e7_ceil(
            pos.debt,
            borrow_price.median_e7,
            borrow_policy.asset_decimals,
        )
        .map_err(Error::from)?;
        let liquidatable = guard::is_liquidatable(
            coll_value,
            debt_value,
            coll_policy.liquidation_threshold_bps,
        )
        .map_err(Error::from)?;
        let numerator = coll_value
            .checked_mul(coll_policy.liquidation_threshold_bps as i128)
            .ok_or(Error::Overflow)?;
        let hf = numerator / debt_value;
        let health_factor_bps = if hf > u32::MAX as i128 {
            u32::MAX
        } else if hf < 0 {
            0
        } else {
            hf as u32
        };
        Ok(Health {
            liquidatable,
            collateral_value_e7: coll_value,
            debt_value_e7: debt_value,
            health_factor_bps,
            collateral_price_e7: coll_price.median_e7,
        })
    }

    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized))
    }

    pub fn oracle(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Oracle)
            .unwrap_or_else(|| panic_with_error!(&env, Error::NotInitialized))
    }

    pub fn paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(true)
    }

    pub fn policy(env: Env, asset: Address) -> Option<AssetPolicy> {
        env.storage().instance().get(&DataKey::Policy(asset))
    }

    pub fn price_state(env: Env, asset: Address) -> PriceState {
        env.storage()
            .instance()
            .get(&DataKey::Price(asset))
            .unwrap_or(PriceState {
                last_price_e7: 0,
                last_observed_at: 0,
                initialized: false,
            })
    }

    pub fn stats(env: Env) -> DecisionStats {
        env.storage()
            .instance()
            .get(&DataKey::Stats)
            .unwrap_or(DecisionStats {
                accepted: 0,
                rejected: 0,
                last_reject_code: 0,
                price_syncs: 0,
            })
    }

    // ------------------------------------------------------------------
    // Internal helpers
    // ------------------------------------------------------------------

    fn load_policy(env: &Env, asset: &Address) -> Result<AssetPolicy, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Policy(asset.clone()))
            .ok_or(Error::UnsupportedAsset)
    }

    /// Fetches the snapshot for `asset` and runs the full aggregation. Fails
    /// closed on any oracle error, asset mismatch, or risk check failure.
    fn aggregate_for(
        env: &Env,
        asset: &Address,
        policy: &AssetPolicy,
    ) -> Result<AggregatedPrice, Error> {
        let oracle_addr = Self::oracle(env.clone());
        let client = OracleRegistryClient::new(env, &oracle_addr);
        let snapshot = match client.try_get_snapshot(asset) {
            Ok(Ok(s)) => s,
            Ok(Err(_)) => return Err(Error::InvalidOracleResponse),
            Err(Ok(RegistryClientError::NoObservations)) => return Err(Error::NoObservations),
            Err(Ok(_)) => return Err(Error::OracleUnavailable),
            Err(Err(_)) => return Err(Error::OracleUnavailable),
        };
        if snapshot.asset != *asset {
            return Err(Error::AssetMismatch);
        }
        let observations = snapshot.observations;
        if observations.len() as usize > guard::MAX_OBSERVATIONS {
            return Err(Error::TooManySources);
        }
        let mut buf = [RawObservation {
            source_id: 0,
            price: 0,
            decimals: 0,
            timestamp: 0,
            liquidity_depth_e7: 0,
            asset_matches: false,
        }; guard::MAX_OBSERVATIONS];
        let mut n: usize = 0;
        for o in observations.iter() {
            // An adapter may not enforce the registry's unique source keys.
            if o.source == 0 || buf[..n].iter().any(|obs| obs.source_id == o.source) {
                return Err(Error::InvalidOracleResponse);
            }
            buf[n] = RawObservation {
                source_id: o.source,
                price: o.price,
                decimals: o.decimals,
                timestamp: o.timestamp,
                liquidity_depth_e7: o.liquidity_depth_e7,
                // Identity is carried by snapshot.asset, checked above.
                asset_matches: true,
            };
            n += 1;
        }
        let state = Self::price_state(env.clone(), asset.clone());
        let core_state = CorePriceState {
            last_price_e7: state.last_price_e7,
            last_observed_at: state.last_observed_at,
            initialized: state.initialized,
        };
        let now = env.ledger().timestamp();
        let agg = guard::aggregate_price(&buf[..n], &policy.core_policy(), &core_state, now)?;
        if Self::reviewer(env.clone()).is_some() {
            let (reference, expires) =
                Self::reference(env.clone(), asset.clone()).ok_or(Error::ReferenceUnavailable)?;
            if now >= expires {
                return Err(Error::ReferenceUnavailable);
            }
            let movement = (agg.median_e7 - reference)
                .abs()
                .checked_mul(guard::BPS_DENOM)
                .ok_or(Error::Overflow)?;
            let limit = reference
                .checked_mul(policy.max_price_change_bps as i128)
                .ok_or(Error::Overflow)?;
            if movement > limit {
                return Err(Error::CircuitBreaker);
            }
        }
        Ok(agg)
    }

    fn accept_price(env: &Env, asset: &Address, agg: &AggregatedPrice) {
        let state = PriceState {
            last_price_e7: agg.median_e7,
            last_observed_at: agg.observed_at,
            initialized: true,
        };
        env.storage()
            .instance()
            .set(&DataKey::Price(asset.clone()), &state);
    }

    fn record_accepted(env: &Env) {
        let mut stats = Self::stats(env.clone());
        stats.accepted = stats.accepted.saturating_add(1);
        stats.last_reject_code = 0;
        env.storage().instance().set(&DataKey::Stats, &stats);
        Self::bump_instance(env);
    }

    fn record_rejected(env: &Env, e: Error) -> DecisionStats {
        let mut stats = Self::stats(env.clone());
        stats.rejected = stats.rejected.saturating_add(1);
        stats.last_reject_code = e as u32;
        env.storage().instance().set(&DataKey::Stats, &stats);
        Self::bump_instance(env);
        stats
    }

    fn emit_accepted(
        env: &Env,
        user: &Address,
        collateral_asset: &Address,
        borrow_asset: &Address,
        decision: &Decision,
    ) {
        env.events().publish(
            (symbol_short!("fw"), symbol_short!("accepted")),
            (
                user.clone(),
                collateral_asset.clone(),
                borrow_asset.clone(),
                decision.collateral_value_e7,
                decision.debt_value_e7,
                decision.collateral_price_e7,
            ),
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn approve_borrow(
        env: &Env,
        user: &Address,
        pool: &Address,
        collateral_asset: &Address,
        borrow_asset: &Address,
        collateral_amount: i128,
        borrow_amount: i128,
    ) -> Result<(Decision, AggregatedPrice, AggregatedPrice), Error> {
        if Self::paused(env.clone()) {
            return Err(Error::Paused);
        }
        if collateral_amount < 0 || borrow_amount <= 0 {
            return Err(Error::ZeroAmount);
        }
        let coll_policy = Self::load_policy(env, collateral_asset)?;
        if !coll_policy.collateral_enabled {
            return Err(Error::CollateralDisabled);
        }
        let borrow_policy = Self::load_policy(env, borrow_asset)?;
        if !borrow_policy.borrow_enabled {
            return Err(Error::BorrowDisabled);
        }

        // Validate both prices before reading pool state or moving any asset.
        let coll_price = Self::aggregate_for(env, collateral_asset, &coll_policy)?;
        let borrow_price = Self::aggregate_for(env, borrow_asset, &borrow_policy)?;

        let client = LendingPoolClient::new(env, pool);
        let pos = client.position(user);

        let existing_collateral = match &pos.collateral_asset {
            Some(a) if a == collateral_asset => pos.collateral,
            Some(_) => return Err(Error::PositionAssetMismatch),
            None => 0,
        };
        let total_collateral_after = existing_collateral
            .checked_add(collateral_amount)
            .ok_or(Error::Overflow)?;
        if total_collateral_after <= 0 {
            return Err(Error::ZeroAmount);
        }
        let existing_debt = match &pos.borrow_asset {
            Some(a) if a == borrow_asset => pos.debt,
            Some(_) => return Err(Error::PositionAssetMismatch),
            None => 0,
        };

        let global_debt_after = client
            .total_debt(borrow_asset)
            .checked_add(borrow_amount)
            .ok_or(Error::Overflow)?;

        let collateral_value = guard::value_e7_floor(
            total_collateral_after,
            coll_price.median_e7,
            coll_policy.asset_decimals,
        )?;
        let existing_debt_value = if existing_debt > 0 {
            guard::value_e7_ceil(
                existing_debt,
                borrow_price.median_e7,
                borrow_policy.asset_decimals,
            )?
        } else {
            0
        };
        let new_debt_value = guard::value_e7_ceil(
            borrow_amount,
            borrow_price.median_e7,
            borrow_policy.asset_decimals,
        )?;
        if new_debt_value <= 0 {
            return Err(Error::ZeroAmount);
        }
        let global_debt_value = guard::value_e7_ceil(
            global_debt_after,
            borrow_price.median_e7,
            borrow_policy.asset_decimals,
        )?;
        let total_debt_value = existing_debt_value
            .checked_add(new_debt_value)
            .ok_or(Error::Overflow)?;

        guard::check_borrow(
            collateral_value,
            existing_debt_value,
            new_debt_value,
            global_debt_value,
            borrow_policy.max_total_debt_e7,
            coll_policy.max_ltv_bps,
        )?;

        let decision = Decision {
            accepted: true,
            code: 0,
            collateral_value_e7: collateral_value,
            debt_value_e7: total_debt_value,
            collateral_price_e7: coll_price.median_e7,
            sources_used: coll_price.sources_used,
            seize_amount: 0,
        };
        Ok((decision, coll_price, borrow_price))
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_borrow(
        env: &Env,
        user: &Address,
        pool: &Address,
        collateral_asset: &Address,
        borrow_asset: &Address,
        collateral_amount: i128,
        borrow_amount: i128,
    ) -> Result<(), Error> {
        let client = LendingPoolClient::new(env, pool);
        if collateral_amount > 0 {
            map_pool(client.try_deposit_collateral(user, collateral_asset, &collateral_amount))?;
        }
        map_pool(client.try_borrow(user, collateral_asset, borrow_asset, &borrow_amount))?;
        Ok(())
    }

    fn bump_instance(env: &Env) {
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }
}

fn map_pool<T>(
    r: Result<Result<T, ConversionError>, Result<PoolClientError, InvokeError>>,
) -> Result<T, Error> {
    match r {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(_)) => Err(Error::PoolRejected),
        Err(Ok(_)) => Err(Error::PoolRejected),
        Err(Err(_)) => Err(Error::PoolRejected),
    }
}
