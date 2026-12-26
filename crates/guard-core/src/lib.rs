//! Pure, deterministic risk logic for the Stellar Oracle firewall.
//!
//! This crate intentionally has no Soroban dependency so that every rule can be
//! unit- and property-tested on the host, and so the same code is compiled into
//! the on-chain firewall contract.
//!
//! Conventions:
//! * Prices and USD values use 7 decimal places ("e7"), the Stellar convention
//!   used by Reflector's wrapper feeds and by the test assets in this repo.
//! * Bps values are basis points out of 10,000.
//! * All arithmetic is checked. Any overflow is a rejection, never a wrap.
//! * Rounding: collateral values are floored (conservative for borrowing),
//!   debt values are ceiled. The firewall floors liquidation payouts once
//!   in collateral units using the host's U256 arithmetic.

#![no_std]

pub const BPS_DENOM: i128 = 10_000;
/// Maximum basis points value (100%).
pub const MAX_BPS: u32 = 10_000;
pub const CANONICAL_DECIMALS: u32 = 7;
/// Maximum number of source observations accepted in a single snapshot.
pub const MAX_OBSERVATIONS: usize = 16;
/// Maximum supported decimals for a source-reported price.
pub const MAX_PRICE_DECIMALS: u32 = 14;
/// Maximum supported decimal precision for a token amount.
pub const MAX_ASSET_DECIMALS: u32 = 18;
/// Liquidation bonus is capped at 50% of the repaid value.
pub const MAX_BONUS_BPS: u32 = 5_000;
/// One year, used as the upper bound for an oracle staleness window.
pub const MAX_STALENESS_SECS: u64 = 31_536_000;

/// Rejection reasons. Numeric values are stable and mirrored in the
/// firewall contract's `Error` enum (same numbers for codes 1..=99).
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum RiskError {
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
}

impl RiskError {
    pub const fn code(self) -> u32 {
        self as u32
    }
}

/// Risk parameters for one priced asset (collateral and/or borrow asset).
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub struct PricePolicy {
    /// Minimum number of fresh, liquid sources that must remain after filtering.
    pub min_sources: u32,
    /// Maximum age, in seconds, of a source observation relative to ledger time.
    pub max_staleness_secs: u64,
    /// Maximum spread between the cheapest and dearest fresh source, in bps of median.
    pub max_spread_bps: u32,
    /// Maximum deviation of any single fresh source from the median, in bps.
    pub max_deviation_bps: u32,
    /// A source must report at least this much liquidity depth (USD, e7) to count.
    pub min_liquidity_depth_e7: i128,
    /// Maximum move of the accepted price versus the last accepted price, in bps.
    pub max_price_change_bps: u32,
    /// Decimals of the token amount for this asset.
    pub asset_decimals: u32,
    /// Maximum loan-to-value for this asset when used as collateral.
    pub max_ltv_bps: u32,
    /// Liquidation threshold for this asset when used as collateral.
    pub liquidation_threshold_bps: u32,
    /// Bonus paid to liquidators, in bps of the repaid value.
    pub liquidation_bonus_bps: u32,
    /// Pool-wide cap on outstanding debt (USD, e7) of this asset (borrow assets).
    pub max_total_debt_e7: i128,
}

/// A single source's raw observation, as delivered by the oracle registry.
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub struct RawObservation {
    /// Identifier of the source inside the registry (informational here).
    pub source_id: u32,
    /// Price as reported by the source, in units of 10^-`decimals`.
    pub price: i128,
    /// Number of decimal places in `price` (0..=14).
    pub decimals: u32,
    /// Source-reported observation time (unix seconds).
    pub timestamp: u64,
    /// Reported market depth backing the observation (USD, e7).
    pub liquidity_depth_e7: i128,
    /// Whether the source's asset identity matches the requested asset.
    pub asset_matches: bool,
}

/// Last accepted price for an asset (kept by the firewall contract).
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub struct PriceState {
    pub last_price_e7: i128,
    pub last_observed_at: u64,
    pub initialized: bool,
}

/// Result of a successful multi-source aggregation.
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub struct AggregatedPrice {
    pub median_e7: i128,
    pub min_e7: i128,
    pub max_e7: i128,
    pub sources_used: u32,
    /// Most recent source timestamp among the observations that were used.
    pub observed_at: u64,
}

/// `10^exp` for `exp <= 18`; returns `Overflow` if it does not fit in `i128`.
pub fn pow10(exp: u32) -> Result<i128, RiskError> {
    if exp > MAX_ASSET_DECIMALS {
        return Err(RiskError::UnsupportedDecimals);
    }
    let mut acc: i128 = 1;
    let mut i = 0;
    while i < exp {
        acc = acc.checked_mul(10).ok_or(RiskError::Overflow)?;
        i += 1;
    }
    Ok(acc)
}

fn abs_diff(a: i128, b: i128) -> Result<i128, RiskError> {
    if a >= b {
        a.checked_sub(b).ok_or(RiskError::Overflow)
    } else {
        b.checked_sub(a).ok_or(RiskError::Overflow)
    }
}

fn div_ceil(a: i128, b: i128) -> Result<i128, RiskError> {
    if b <= 0 {
        return Err(RiskError::InvalidPolicy);
    }
    let q = a / b;
    let r = a % b;
    if r != 0 {
        q.checked_add(1).ok_or(RiskError::Overflow)
    } else {
        Ok(q)
    }
}

/// Normalizes a positive source price to canonical 7-decimal fixed point.
///
/// * `decimals < 7` multiplies up (checked).
/// * `decimals > 7` truncates toward zero (Reflector reports 14 decimals, so
///   truncation is required; a value that truncates to zero is rejected).
pub fn normalize_price(price: i128, decimals: u32) -> Result<i128, RiskError> {
    if price <= 0 {
        return Err(RiskError::NonPositivePrice);
    }
    if decimals > MAX_PRICE_DECIMALS {
        return Err(RiskError::UnsupportedDecimals);
    }
    if decimals == CANONICAL_DECIMALS {
        return Ok(price);
    }
    if decimals < CANONICAL_DECIMALS {
        let factor = pow10(CANONICAL_DECIMALS - decimals)?;
        price.checked_mul(factor).ok_or(RiskError::Overflow)
    } else {
        let factor = pow10(decimals - CANONICAL_DECIMALS)?;
        let normalized = price / factor;
        if normalized <= 0 {
            return Err(RiskError::PriceTooSmall);
        }
        Ok(normalized)
    }
}

/// Validates a policy. Everything the firewall accepts at configuration time
/// must pass this function, so misconfiguration is rejected rather than
/// silently disabling a check.
pub fn validate_policy(p: &PricePolicy) -> Result<(), RiskError> {
    if p.min_sources == 0 || p.min_sources as usize > MAX_OBSERVATIONS {
        return Err(RiskError::InvalidPolicy);
    }
    if p.max_staleness_secs == 0 || p.max_staleness_secs > MAX_STALENESS_SECS {
        return Err(RiskError::InvalidPolicy);
    }
    if p.max_spread_bps > MAX_BPS
        || p.max_deviation_bps > MAX_BPS
        || p.max_price_change_bps > MAX_BPS
    {
        return Err(RiskError::InvalidPolicy);
    }
    if p.asset_decimals > MAX_ASSET_DECIMALS {
        return Err(RiskError::InvalidPolicy);
    }
    if p.min_liquidity_depth_e7 < 0 || p.max_total_debt_e7 < 0 {
        return Err(RiskError::InvalidPolicy);
    }
    if p.max_ltv_bps > MAX_BPS
        || p.liquidation_threshold_bps > MAX_BPS
        || p.liquidation_bonus_bps > MAX_BONUS_BPS
    {
        return Err(RiskError::InvalidPolicy);
    }
    if p.max_ltv_bps > p.liquidation_threshold_bps {
        return Err(RiskError::InvalidPolicy);
    }
    Ok(())
}

/// Aggregates a snapshot of source observations into one accepted price.
///
/// Steps:
/// 1. Reject the whole snapshot on asset-identity mismatch, unsupported
///    decimals, non-positive prices, future or zero timestamps.
/// 2. Drop observations below the liquidity floor and observations older than
///    `max_staleness_secs` (relative to `now`).
/// 3. Require at least `min_sources` remaining observations.
/// 4. Take the median (floor of the mean of the two middle values for even
///    counts).
/// 5. Reject if `(max - min) / median` exceeds `max_spread_bps` or if any used
///    source deviates from the median by more than `max_deviation_bps`.
/// 6. If a previous price exists, reject moves larger than
///    `max_price_change_bps` relative to `last_price_e7`.
pub fn aggregate_price(
    observations: &[RawObservation],
    policy: &PricePolicy,
    state: &PriceState,
    now: u64,
) -> Result<AggregatedPrice, RiskError> {
    validate_policy(policy)?;
    if observations.is_empty() {
        return Err(RiskError::NoObservations);
    }
    if observations.len() > MAX_OBSERVATIONS {
        return Err(RiskError::TooManySources);
    }

    let mut prices = [0i128; MAX_OBSERVATIONS];
    let mut count: usize = 0;
    let mut stale: usize = 0;
    let mut illiquid: usize = 0;
    let mut latest_ts: u64 = 0;

    for obs in observations {
        if !obs.asset_matches {
            return Err(RiskError::AssetMismatch);
        }
        if obs.timestamp == 0 {
            return Err(RiskError::InvalidTimestamp);
        }
        if obs.timestamp > now {
            return Err(RiskError::FutureTimestamp);
        }
        let normalized = normalize_price(obs.price, obs.decimals)?;
        if obs.liquidity_depth_e7 < policy.min_liquidity_depth_e7 {
            illiquid += 1;
            continue;
        }
        if now - obs.timestamp > policy.max_staleness_secs {
            stale += 1;
            continue;
        }
        prices[count] = normalized;
        count += 1;
        if obs.timestamp > latest_ts {
            latest_ts = obs.timestamp;
        }
    }

    if count == 0 {
        if stale > 0 {
            return Err(RiskError::StaleObservation);
        }
        if illiquid > 0 {
            return Err(RiskError::InsufficientLiquidity);
        }
        return Err(RiskError::NoObservations);
    }
    if (count as u32) < policy.min_sources {
        if stale > 0 && (count + stale) as u32 >= policy.min_sources {
            return Err(RiskError::StaleObservation);
        }
        if illiquid > 0 && (count + illiquid) as u32 >= policy.min_sources {
            return Err(RiskError::InsufficientLiquidity);
        }
        return Err(RiskError::InsufficientSources);
    }

    // Insertion sort, ascending. Count is at most 16.
    let mut i = 1;
    while i < count {
        let key = prices[i];
        let mut j = i;
        while j > 0 && prices[j - 1] > key {
            prices[j] = prices[j - 1];
            j -= 1;
        }
        prices[j] = key;
        i += 1;
    }

    let min = prices[0];
    let max = prices[count - 1];
    let median = if count % 2 == 1 {
        prices[count / 2]
    } else {
        let sum = prices[count / 2 - 1]
            .checked_add(prices[count / 2])
            .ok_or(RiskError::Overflow)?;
        sum / 2
    };
    if median <= 0 {
        return Err(RiskError::NonPositivePrice);
    }

    let spread_scaled = max
        .checked_sub(min)
        .and_then(|d| d.checked_mul(BPS_DENOM))
        .ok_or(RiskError::Overflow)?;
    let spread_cap = median
        .checked_mul(policy.max_spread_bps as i128)
        .ok_or(RiskError::Overflow)?;
    if spread_scaled > spread_cap {
        return Err(RiskError::ConflictingSources);
    }

    let mut k = 0;
    while k < count {
        let dev_scaled = abs_diff(prices[k], median)?
            .checked_mul(BPS_DENOM)
            .ok_or(RiskError::Overflow)?;
        let dev_cap = median
            .checked_mul(policy.max_deviation_bps as i128)
            .ok_or(RiskError::Overflow)?;
        if dev_scaled > dev_cap {
            return Err(RiskError::ConflictingSources);
        }
        k += 1;
    }

    if state.initialized {
        if state.last_price_e7 <= 0 {
            return Err(RiskError::InvalidPolicy);
        }
        let move_scaled = abs_diff(median, state.last_price_e7)?
            .checked_mul(BPS_DENOM)
            .ok_or(RiskError::Overflow)?;
        let move_cap = state
            .last_price_e7
            .checked_mul(policy.max_price_change_bps as i128)
            .ok_or(RiskError::Overflow)?;
        if move_scaled > move_cap {
            return Err(RiskError::CircuitBreaker);
        }
    }

    Ok(AggregatedPrice {
        median_e7: median,
        min_e7: min,
        max_e7: max,
        sources_used: count as u32,
        observed_at: latest_ts,
    })
}

fn amount_times_price(
    amount: i128,
    price_e7: i128,
    asset_decimals: u32,
) -> Result<(i128, i128), RiskError> {
    if amount <= 0 {
        return Err(RiskError::ZeroAmount);
    }
    if price_e7 <= 0 {
        return Err(RiskError::NonPositivePrice);
    }
    if asset_decimals > MAX_ASSET_DECIMALS {
        return Err(RiskError::UnsupportedDecimals);
    }
    let product = amount.checked_mul(price_e7).ok_or(RiskError::Overflow)?;
    let denom = pow10(asset_decimals)?;
    Ok((product, denom))
}

/// USD value (e7) of `amount` base units, rounded down.
pub fn value_e7_floor(
    amount: i128,
    price_e7: i128,
    asset_decimals: u32,
) -> Result<i128, RiskError> {
    let (product, denom) = amount_times_price(amount, price_e7, asset_decimals)?;
    Ok(product / denom)
}

/// USD value (e7) of `amount` base units, rounded up.
pub fn value_e7_ceil(amount: i128, price_e7: i128, asset_decimals: u32) -> Result<i128, RiskError> {
    let (product, denom) = amount_times_price(amount, price_e7, asset_decimals)?;
    div_ceil(product, denom)
}

/// Checks a borrow request against LTV and the borrow asset's pool-wide debt cap.
///
/// * `collateral_value_e7` - floored USD value of collateral after the operation.
/// * `existing_debt_value_e7` - ceiled USD value of the user's existing debt.
/// * `new_borrow_value_e7` - ceiled USD value of the new borrow.
/// * `global_debt_after_e7` - ceiled USD value of the borrow asset's pool-wide debt after.
/// * `max_total_debt_e7` - policy cap for the borrow asset's pool-wide debt.
pub fn check_borrow(
    collateral_value_e7: i128,
    existing_debt_value_e7: i128,
    new_borrow_value_e7: i128,
    global_debt_after_e7: i128,
    max_total_debt_e7: i128,
    max_ltv_bps: u32,
) -> Result<(), RiskError> {
    if max_ltv_bps > MAX_BPS || max_total_debt_e7 < 0 {
        return Err(RiskError::InvalidPolicy);
    }
    if collateral_value_e7 < 0
        || existing_debt_value_e7 < 0
        || new_borrow_value_e7 <= 0
        || global_debt_after_e7 < 0
    {
        return Err(RiskError::ZeroAmount);
    }
    let total_user_debt = existing_debt_value_e7
        .checked_add(new_borrow_value_e7)
        .ok_or(RiskError::Overflow)?;
    let capacity = collateral_value_e7
        .checked_mul(max_ltv_bps as i128)
        .ok_or(RiskError::Overflow)?
        / BPS_DENOM;
    if total_user_debt > capacity {
        return Err(RiskError::InsufficientCollateral);
    }
    if global_debt_after_e7 > max_total_debt_e7 {
        return Err(RiskError::ExposureExceeded);
    }
    Ok(())
}

/// Checks that a withdrawal leaves the position at or above the liquidation
/// threshold (i.e. not immediately liquidatable). A zero-debt position is
/// always allowed.
pub fn check_withdraw(
    collateral_after_value_e7: i128,
    debt_value_e7: i128,
    liquidation_threshold_bps: u32,
) -> Result<(), RiskError> {
    if liquidation_threshold_bps > MAX_BPS {
        return Err(RiskError::InvalidPolicy);
    }
    if collateral_after_value_e7 < 0 || debt_value_e7 < 0 {
        return Err(RiskError::ZeroAmount);
    }
    if debt_value_e7 == 0 {
        return Ok(());
    }
    let lhs = collateral_after_value_e7
        .checked_mul(liquidation_threshold_bps as i128)
        .ok_or(RiskError::Overflow)?;
    let rhs = debt_value_e7
        .checked_mul(BPS_DENOM)
        .ok_or(RiskError::Overflow)?;
    if lhs < rhs {
        return Err(RiskError::InsufficientCollateral);
    }
    Ok(())
}

/// A position is liquidatable iff
/// `collateral_value * liquidation_threshold_bps < debt_value * 10_000`.
pub fn is_liquidatable(
    collateral_value_e7: i128,
    debt_value_e7: i128,
    liquidation_threshold_bps: u32,
) -> Result<bool, RiskError> {
    if liquidation_threshold_bps > MAX_BPS {
        return Err(RiskError::InvalidPolicy);
    }
    if collateral_value_e7 < 0 || debt_value_e7 < 0 {
        return Err(RiskError::ZeroAmount);
    }
    if debt_value_e7 == 0 {
        return Ok(false);
    }
    let lhs = collateral_value_e7
        .checked_mul(liquidation_threshold_bps as i128)
        .ok_or(RiskError::Overflow)?;
    let rhs = debt_value_e7
        .checked_mul(BPS_DENOM)
        .ok_or(RiskError::Overflow)?;
    Ok(lhs < rhs)
}

/// Legacy ceiling estimate for reproducing historical receipts. Chaining
/// ceiling estimates can overpay a liquidator. Do not use for settlement.
pub fn liquidation_seize_value_e7(repay_value_e7: i128, bonus_bps: u32) -> Result<i128, RiskError> {
    if bonus_bps > MAX_BONUS_BPS {
        return Err(RiskError::InvalidPolicy);
    }
    if repay_value_e7 <= 0 {
        return Err(RiskError::ZeroAmount);
    }
    let numerator = repay_value_e7
        .checked_mul(BPS_DENOM + bonus_bps as i128)
        .ok_or(RiskError::Overflow)?;
    div_ceil(numerator, BPS_DENOM)
}

/// Legacy ceiling estimate in collateral units for historical receipts only.
pub fn seize_collateral_amount(
    seize_value_e7: i128,
    collateral_price_e7: i128,
    collateral_decimals: u32,
) -> Result<i128, RiskError> {
    if seize_value_e7 <= 0 {
        return Err(RiskError::ZeroAmount);
    }
    if collateral_price_e7 <= 0 {
        return Err(RiskError::NonPositivePrice);
    }
    if collateral_decimals > MAX_ASSET_DECIMALS {
        return Err(RiskError::UnsupportedDecimals);
    }
    let denom = pow10(collateral_decimals)?;
    let numerator = seize_value_e7
        .checked_mul(denom)
        .ok_or(RiskError::Overflow)?;
    div_ceil(numerator, collateral_price_e7)
}
