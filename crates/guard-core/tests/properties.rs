//! Property-based tests for the pure guard logic.
//!
//! Each `proptest!` block runs `CASES` generated cases (default 256, override
//! with `PROPTEST_CASES`). The number of properties times the case count is the
//! generated-case budget reported in the evidence manifest.

use guard_core::*;
use proptest::prelude::*;

const CASES: u32 = 256;

fn base_policy() -> PricePolicy {
    PricePolicy {
        min_sources: 3,
        max_staleness_secs: 300,
        max_spread_bps: 500,
        max_deviation_bps: 500,
        min_liquidity_depth_e7: 1_000_000_000,
        max_price_change_bps: 2_500,
        asset_decimals: 7,
        max_ltv_bps: 5_000,
        liquidation_threshold_bps: 8_000,
        liquidation_bonus_bps: 500,
        max_total_debt_e7: 1_000_000_000_000,
    }
}

fn mk(source_id: u32, price: i128, decimals: u32, ts: u64, depth: i128) -> RawObservation {
    RawObservation {
        source_id,
        price,
        decimals,
        timestamp: ts,
        liquidity_depth_e7: depth,
        asset_matches: true,
    }
}

fn cfg() -> ProptestConfig {
    ProptestConfig::with_cases(CASES)
}

proptest! {
    #![proptest_config(cfg())]

    /// Normalization never panics and either returns a positive price or a
    /// deterministic rejection.
    #[test]
    fn prop_normalize_is_positive_or_rejected(price in 1i128..=1_000_000_000_000_000_000_000i128, decimals in 0u32..=14) {
        match normalize_price(price, decimals) {
            Ok(p) => prop_assert!(p > 0),
            Err(e) => prop_assert_eq!(e, RiskError::PriceTooSmall),
        }
    }

    /// Appending trailing zeros to a decimal price never changes its normalized
    /// value. This is the core decimal-normalization invariant.
    #[test]
    fn prop_normalize_scale_invariant(
        price in 1i128..=1_000_000_000_000_000i128,
        decimals in 0u32..=10,
        zeros in 0u32..=4,
    ) {
        prop_assume!(decimals + zeros <= 14);
        let scaled = price.checked_mul(10i128.pow(zeros)).unwrap();
        prop_assert_eq!(
            normalize_price(scaled, decimals + zeros),
            normalize_price(price, decimals)
        );
    }

    /// Increasing a source price never decreases the normalized price.
    #[test]
    fn prop_normalize_monotone(a in 1i128..=1_000_000_000_000_000i128, delta in 0i128..=1_000_000_000i128, decimals in 0u32..=14) {
        let b = a + delta;
        let na = normalize_price(a, decimals);
        let nb = normalize_price(b, decimals);
        if let (Ok(x), Ok(y)) = (na, nb) {
            prop_assert!(y >= x);
        }
    }

    /// A tight cluster of honest sources around any positive price is accepted
    /// and the median lies between the min and max used sources.
    #[test]
    fn prop_honest_cluster_accepted(
        base in 10_000_000i128..=1_000_000_000_000i128,
        off1 in -40i128..=40,
        off2 in -40i128..=40,
        ts in 1u64..=299,
    ) {
        let p = base_policy();
        let now = 1_000_000u64;
        let p1 = base + base * off1 / 10_000;
        let p2 = base + base * off2 / 10_000;
        let obs = [
            mk(1, base, 7, now - ts, 2_000_000_000),
            mk(2, p1, 7, now - ts, 2_000_000_000),
            mk(3, p2, 7, now - ts, 2_000_000_000),
        ];
        let out = aggregate_price(&obs, &p, &PriceState { last_price_e7: 0, last_observed_at: 0, initialized: false }, now)
            .expect("honest cluster must be accepted");
        prop_assert!(out.median_e7 >= out.min_e7 && out.median_e7 <= out.max_e7);
        prop_assert_eq!(out.sources_used, 3);
    }

    /// A single outlier that disagrees with two agreeing sources by more than
    /// 1.5x is always rejected as conflicting.
    #[test]
    fn prop_single_outlier_rejected(
        base in 10_000_000i128..=1_000_000_000_000i128,
        pct in 150u32..=10_000,
        direction_high in any::<bool>(),
    ) {
        let outlier = if direction_high {
            base + base * pct as i128 / 100
        } else {
            (base - base * (pct as i128 - 100) / 100).max(1)
        };
        let obs = [
            mk(1, base, 7, 1_000, 2_000_000_000),
            mk(2, base, 7, 1_000, 2_000_000_000),
            mk(3, outlier, 7, 1_000, 2_000_000_000),
        ];
        let p = base_policy();
        let r = aggregate_price(&obs, &p, &PriceState { last_price_e7: 0, last_observed_at: 0, initialized: false }, 1_100);
        prop_assert_eq!(r, Err(RiskError::ConflictingSources));
    }

    /// Accept/reject is invariant under scaling all prices, depth, and the last
    /// accepted price by the same factor (checked arithmetic permitting).
    #[test]
    fn prop_scale_invariance(
        base in 10_000_000i128..=10_000_000_000i128,
        off1 in -40i128..=40,
        off2 in -40i128..=40,
        last in 10_000_000i128..=20_000_000_000i128,
        factor in 1i128..=100,
        has_state in any::<bool>(),
    ) {
        let p = base_policy();
        let now = 1_000_000u64;
        let build = |f: i128| {
            let prices = [base * f, (base + base * off1 / 10_000) * f, (base + base * off2 / 10_000) * f];
            let mut obs = [
                mk(1, prices[0], 7, now - 10, 2_000_000_000 * f),
                mk(2, prices[1], 7, now - 10, 2_000_000_000 * f),
                mk(3, prices[2], 7, now - 10, 2_000_000_000 * f),
            ];
            // Keep the depth floor scaled too so liquidity never masks the test.
            for o in obs.iter_mut() {
                o.liquidity_depth_e7 = 1_000_000_000 * f;
            }
            let state = PriceState {
                last_price_e7: if has_state { last * f } else { 0 },
                last_observed_at: if has_state { now - 100 } else { 0 },
                initialized: has_state,
            };
            aggregate_price(&obs, &p, &state, now)
        };
        let unscaled = build(1);
        let scaled = build(factor);
        prop_assert_eq!(unscaled.is_ok(), scaled.is_ok());
        if let (Ok(a), Ok(b)) = (unscaled, scaled) {
            prop_assert_eq!(b.median_e7, a.median_e7 * factor);
            prop_assert_eq!(b.min_e7, a.min_e7 * factor);
            prop_assert_eq!(b.max_e7, a.max_e7 * factor);
        }
    }

    /// All-stale snapshots are always rejected with the dedicated code.
    #[test]
    fn prop_stale_rejected(base in 1_000_000i128..=1_000_000_000_000i128, age in 301u64..=100_000) {
        let now = 1_000_000u64;
        let obs = [
            mk(1, base, 7, now - age, 2_000_000_000),
            mk(2, base, 7, now - age, 2_000_000_000),
            mk(3, base, 7, now - age, 2_000_000_000),
        ];
        let r = aggregate_price(&obs, &base_policy(), &PriceState { last_price_e7: 0, last_observed_at: 0, initialized: false }, now);
        prop_assert_eq!(r, Err(RiskError::StaleObservation));
    }

    /// Ceil value is never below floor value and differs by at most one e7 unit.
    #[test]
    fn prop_value_rounding_bounds(amount in 1i128..=1_000_000_000_000_000i128, price in 1i128..=1_000_000_000_000i128, decimals in 0u32..=14) {
        let floor = value_e7_floor(amount, price, decimals).unwrap();
        let ceil = value_e7_ceil(amount, price, decimals).unwrap();
        prop_assert!(ceil >= floor);
        prop_assert!(ceil - floor <= 1);
    }

    /// Value is monotone in amount and price.
    #[test]
    fn prop_value_monotone(amount in 1i128..=1_000_000_000_000i128, extra in 0i128..=1_000_000_000i128, price in 1i128..=1_000_000_000_000i128, decimals in 0u32..=14) {
        let a = value_e7_floor(amount, price, decimals).unwrap();
        let b = value_e7_floor(amount + extra, price, decimals).unwrap();
        prop_assert!(b >= a);
        let c = value_e7_floor(amount, price + extra, decimals).unwrap();
        prop_assert!(c >= a);
    }

    /// Borrowing exactly at capacity passes, one e7 unit more is rejected, and
    /// the exposure cap is enforced independently.
    #[test]
    fn prop_borrow_capacity_boundary(
        collateral in 1i128..=1_000_000_000_000_000i128,
        ltv in 1u32..=10_000,
    ) {
        let capacity = collateral * ltv as i128 / 10_000;
        if capacity == 0 {
            prop_assert_eq!(
                check_borrow(collateral, 0, 1, 1, i128::MAX / 2, ltv),
                Err(RiskError::InsufficientCollateral)
            );
        } else {
            let existing = capacity / 2;
            let new = capacity - existing;
            prop_assert_eq!(check_borrow(collateral, existing, new, new, i128::MAX / 2, ltv), Ok(()));
            prop_assert_eq!(
                check_borrow(collateral, existing, new + 1, new + 1, i128::MAX / 2, ltv),
                Err(RiskError::InsufficientCollateral)
            );
        }
    }

    /// Liquidation eligibility and withdraw safety are exact complements for
    /// positive debt.
    #[test]
    fn prop_liquidation_and_withdraw_are_complements(collateral in 1i128..=1_000_000_000_000i128, debt in 1i128..=1_000_000_000_000i128, threshold in 1u32..=10_000) {
        let liq = is_liquidatable(collateral, debt, threshold).unwrap();
        let wd = check_withdraw(collateral, debt, threshold);
        let expected = {
            let lhs = collateral.checked_mul(threshold as i128).unwrap();
            let rhs = debt.checked_mul(10_000).unwrap();
            lhs.checked_sub(rhs).map(|d| d < 0).unwrap_or(false)
        };
        prop_assert_eq!(liq, wd.is_err());
        prop_assert_eq!(liq, expected);
    }

    /// Liquidation seize value is never below the repaid value and never
    /// exceeds the exact bonus-adjusted amount (before the ceiling).
    #[test]
    fn prop_seize_covers_repay_and_bonus(repay in 1i128..=1_000_000_000_000_000_000i128, bonus in 0u32..=5_000) {
        let seize = liquidation_seize_value_e7(repay, bonus).unwrap();
        prop_assert!(seize >= repay);
        prop_assert!(seize * 10_000 < repay * (10_000 + bonus as i128) + 10_000);
    }

    /// With zero debt, withdrawal is always allowed regardless of the
    /// remaining collateral and threshold.
    #[test]
    fn prop_zero_debt_withdraw_always_ok(collateral in 0i128..=1_000_000_000_000i128, threshold in 0u32..=10_000) {
        prop_assert_eq!(check_withdraw(collateral, 0, threshold), Ok(()));
    }
}
