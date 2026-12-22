//! Deterministic unit and boundary tests for the pure guard logic.

use guard_core::*;

const NOW: u64 = 1_000_000;

fn policy() -> PricePolicy {
    PricePolicy {
        min_sources: 3,
        max_staleness_secs: 300,
        max_spread_bps: 500,
        max_deviation_bps: 500,
        min_liquidity_depth_e7: 1_000_000_000, // $100 at e7
        max_price_change_bps: 2_500,           // 25% per accepted update
        asset_decimals: 7,
        max_ltv_bps: 5_000, // 50%
        liquidation_threshold_bps: 8_000,
        liquidation_bonus_bps: 500,
        max_total_debt_e7: 1_000_000_000_000,
    }
}

fn obs(price: i128, decimals: u32, timestamp: u64, depth: i128) -> RawObservation {
    RawObservation {
        source_id: 1,
        price,
        decimals,
        timestamp,
        liquidity_depth_e7: depth,
        asset_matches: true,
    }
}

fn fresh(price: i128) -> RawObservation {
    obs(price, 7, NOW - 10, 10_000_000_000)
}

fn state(last: i128) -> PriceState {
    PriceState {
        last_price_e7: last,
        last_observed_at: NOW - 1000,
        initialized: true,
    }
}

fn uninit() -> PriceState {
    PriceState {
        last_price_e7: 0,
        last_observed_at: 0,
        initialized: false,
    }
}

fn cluster(p: i128) -> Vec<RawObservation> {
    vec![fresh(p), fresh(p), fresh(p)]
}

// ---------------------------------------------------------------------------
// Decimal normalization
// ---------------------------------------------------------------------------

#[test]
fn normalize_identity_at_7_decimals() {
    assert_eq!(normalize_price(10_574_264, 7), Ok(10_574_264));
}

#[test]
fn normalize_multiplies_low_decimals_up() {
    assert_eq!(normalize_price(1, 0), Ok(10_000_000));
    assert_eq!(normalize_price(105, 2), Ok(10_500_000));
    assert_eq!(normalize_price(10_574_264, 6), Ok(105_742_640));
}

#[test]
fn normalize_truncates_reflector_14_decimal_prices() {
    // Values from the public trace of the 2026-02-22 incident (14 decimals).
    assert_eq!(normalize_price(105_742_642_288_368, 14), Ok(10_574_264));
    assert_eq!(normalize_price(105_742_379_403_813, 14), Ok(10_574_237));
    assert_eq!(
        normalize_price(10_673_728_301_028_137, 14),
        Ok(1_067_372_830)
    );
    assert_eq!(
        normalize_price(10_673_728_301_028_137, 14),
        Ok(1_067_372_830)
    );
}

#[test]
fn normalize_rejects_bad_inputs() {
    assert_eq!(normalize_price(0, 7), Err(RiskError::NonPositivePrice));
    assert_eq!(normalize_price(-5, 7), Err(RiskError::NonPositivePrice));
    assert_eq!(normalize_price(1, 15), Err(RiskError::UnsupportedDecimals));
    // 0.0000001 with 14 decimals is 1/10^7 of a unit, which truncates to zero.
    assert_eq!(normalize_price(1, 14), Err(RiskError::PriceTooSmall));
    assert_eq!(
        normalize_price(9_999_999, 14),
        Err(RiskError::PriceTooSmall)
    );
    assert_eq!(normalize_price(10_000_000, 14), Ok(1));
    // i128::MAX scaled up by 10^7 overflows and is rejected, not wrapped.
    assert_eq!(normalize_price(i128::MAX, 0), Err(RiskError::Overflow));
}

// ---------------------------------------------------------------------------
// Multi-source aggregation
// ---------------------------------------------------------------------------

#[test]
fn aggregate_accepts_three_honest_sources() {
    let obs = vec![
        obs(10_574_264, 7, NOW - 10, 10_000_000_000),
        obs(105_742_642_288_368, 14, NOW - 5, 9_000_000_000),
        obs(10_574, 4, NOW - 1, 8_000_000_000),
    ];
    let got = aggregate_price(&obs, &policy(), &uninit(), NOW).unwrap();
    assert_eq!(got.median_e7, 10_574_264);
    assert_eq!(got.min_e7, 10_574_000);
    assert_eq!(got.max_e7, 10_574_264);
    assert_eq!(got.sources_used, 3);
    assert_eq!(got.observed_at, NOW - 1);
}

#[test]
fn aggregate_uses_even_median_floor() {
    let obs = vec![fresh(100), fresh(100), fresh(300), fresh(300)];
    let mut p = policy();
    p.max_spread_bps = 10_000;
    p.max_deviation_bps = 10_000;
    let got = aggregate_price(&obs, &p, &uninit(), NOW).unwrap();
    assert_eq!(got.median_e7, 200);
    assert_eq!(got.min_e7, 100);
    assert_eq!(got.max_e7, 300);
}

#[test]
fn aggregate_rejects_empty_and_too_many() {
    assert_eq!(
        aggregate_price(&[], &policy(), &uninit(), NOW),
        Err(RiskError::NoObservations)
    );
    let obs = vec![fresh(100); MAX_OBSERVATIONS + 1];
    assert_eq!(
        aggregate_price(&obs, &policy(), &uninit(), NOW),
        Err(RiskError::TooManySources)
    );
}

#[test]
fn aggregate_rejects_insufficient_sources() {
    let obs = vec![fresh(10_000_000), fresh(10_000_000)];
    assert_eq!(
        aggregate_price(&obs, &policy(), &uninit(), NOW),
        Err(RiskError::InsufficientSources)
    );
}

#[test]
fn aggregate_accepts_at_quorum_when_exactly_min_sources_present() {
    let mut p = policy();
    p.min_sources = 2;
    let obs = vec![fresh(10_000_000), fresh(10_000_000)];
    assert!(aggregate_price(&obs, &p, &uninit(), NOW).is_ok());
}

#[test]
fn aggregate_staleness_boundary() {
    let mut p = policy();
    p.max_staleness_secs = 300;
    // Exactly at the limit: age == 300 -> accepted.
    let at_limit = vec![
        obs(10_000_000, 7, NOW - 300, 10_000_000_000),
        obs(10_000_000, 7, NOW - 300, 10_000_000_000),
        obs(10_000_000, 7, NOW - 300, 10_000_000_000),
    ];
    assert!(aggregate_price(&at_limit, &p, &uninit(), NOW).is_ok());
    // One second past the limit on all sources -> stale.
    let stale = vec![
        obs(10_000_000, 7, NOW - 301, 10_000_000_000),
        obs(10_000_000, 7, NOW - 301, 10_000_000_000),
        obs(10_000_000, 7, NOW - 301, 10_000_000_000),
    ];
    assert_eq!(
        aggregate_price(&stale, &p, &uninit(), NOW),
        Err(RiskError::StaleObservation)
    );
}

#[test]
fn aggregate_drops_one_stale_source_when_quorum_survives() {
    let obs = vec![
        fresh(10_000_000),
        fresh(10_000_000),
        obs(10_000_000, 7, NOW - 301, 10_000_000_000),
    ];
    let mut p = policy();
    p.min_sources = 2;
    let got = aggregate_price(&obs, &p, &uninit(), NOW).unwrap();
    assert_eq!(got.sources_used, 2);
}

#[test]
fn aggregate_reports_stale_when_staleness_breaks_quorum() {
    let mut obs = vec![
        obs(10_000_000, 7, NOW - 301, 10_000_000_000),
        obs(10_000_000, 7, NOW - 400, 10_000_000_000),
    ];
    let mut p = policy();
    p.min_sources = 3;
    obs.push(fresh(10_000_000));
    assert_eq!(
        aggregate_price(&obs, &p, &uninit(), NOW),
        Err(RiskError::StaleObservation)
    );
}

#[test]
fn aggregate_rejects_future_and_zero_timestamps() {
    let future = vec![
        obs(10_000_000, 7, NOW + 1, 10_000_000_000),
        fresh(10_000_000),
        fresh(10_000_000),
    ];
    assert_eq!(
        aggregate_price(&future, &policy(), &uninit(), NOW),
        Err(RiskError::FutureTimestamp)
    );
    let zero = vec![
        obs(10_000_000, 7, 0, 10_000_000_000),
        fresh(10_000_000),
        fresh(10_000_000),
    ];
    assert_eq!(
        aggregate_price(&zero, &policy(), &uninit(), NOW),
        Err(RiskError::InvalidTimestamp)
    );
}

#[test]
fn aggregate_liquidity_floor_boundary() {
    let floor = policy().min_liquidity_depth_e7;
    let at = vec![
        obs(10_000_000, 7, NOW - 1, floor),
        obs(10_000_000, 7, NOW - 1, floor),
        obs(10_000_000, 7, NOW - 1, floor),
    ];
    assert!(aggregate_price(&at, &policy(), &uninit(), NOW).is_ok());

    let below = vec![
        obs(10_000_000, 7, NOW - 1, floor - 1),
        obs(10_000_000, 7, NOW - 1, floor - 1),
        obs(10_000_000, 7, NOW - 1, floor - 1),
    ];
    assert_eq!(
        aggregate_price(&below, &policy(), &uninit(), NOW),
        Err(RiskError::InsufficientLiquidity)
    );
}

#[test]
fn aggregate_rejects_thin_manipulated_source() {
    // One deep, honest source; two sources reporting the "manipulated" 100x
    // price with near-zero depth. They are filtered out -> quorum fails.
    let obs = vec![
        obs(10_574_264, 7, NOW - 1, 10_000_000_000),
        obs(1_067_372_830, 7, NOW - 1, 10),
        obs(1_067_372_830, 7, NOW - 1, 10),
    ];
    assert_eq!(
        aggregate_price(&obs, &policy(), &uninit(), NOW),
        Err(RiskError::InsufficientLiquidity)
    );
}

#[test]
fn aggregate_spread_boundary() {
    let mut p = policy();
    p.max_deviation_bps = 10_000;
    // median 10_000, spread exactly 500 bps -> accepted.
    let at = vec![fresh(10_000), fresh(10_000), fresh(10_500)];
    assert!(aggregate_price(&at, &p, &uninit(), NOW).is_ok());
    // one unit more -> rejected.
    let over = vec![fresh(10_000), fresh(10_000), fresh(10_501)];
    assert_eq!(
        aggregate_price(&over, &p, &uninit(), NOW),
        Err(RiskError::ConflictingSources)
    );
}

#[test]
fn aggregate_deviation_boundary() {
    let mut p = policy();
    p.max_spread_bps = 10_000;
    // median 10_000, deviation exactly 500 bps -> accepted.
    let at = vec![fresh(10_000), fresh(10_000), fresh(10_500)];
    assert!(aggregate_price(&at, &p, &uninit(), NOW).is_ok());
    let over = vec![fresh(10_000), fresh(10_000), fresh(10_501)];
    assert_eq!(
        aggregate_price(&over, &p, &uninit(), NOW),
        Err(RiskError::ConflictingSources)
    );
}

#[test]
fn aggregate_rejects_conflicting_sources() {
    let obs = vec![fresh(10_574_264), fresh(10_574_264), fresh(11_500_000)];
    assert_eq!(
        aggregate_price(&obs, &policy(), &uninit(), NOW),
        Err(RiskError::ConflictingSources)
    );
}

#[test]
fn aggregate_rejects_large_outlier_even_with_generous_spread() {
    let mut p = policy();
    p.max_spread_bps = 10_000;
    p.max_deviation_bps = 500;
    let obs = vec![
        fresh(10_000),
        fresh(10_000),
        fresh(10_000),
        fresh(10_000),
        fresh(10_000),
        fresh(10_600),
    ];
    // Median is 10_000; spread is 600 bps (<= 10000) but deviation is > 500 bps.
    assert_eq!(
        aggregate_price(&obs, &p, &uninit(), NOW),
        Err(RiskError::ConflictingSources)
    );
}

#[test]
fn aggregate_rejects_asset_mismatch_anywhere() {
    let mut bad = fresh(10_000_000);
    bad.asset_matches = false;
    let obs = vec![fresh(10_000_000), fresh(10_000_000), bad];
    assert_eq!(
        aggregate_price(&obs, &policy(), &uninit(), NOW),
        Err(RiskError::AssetMismatch)
    );
}

#[test]
fn aggregate_rejects_bad_prices_and_decimals() {
    for bad in [
        obs(0, 7, NOW - 1, 10_000_000_000),
        obs(-1, 7, NOW - 1, 10_000_000_000),
    ] {
        let obs = vec![fresh(10_000_000), fresh(10_000_000), bad];
        assert_eq!(
            aggregate_price(&obs, &policy(), &uninit(), NOW),
            Err(RiskError::NonPositivePrice)
        );
    }
    let obs = vec![
        fresh(10_000_000),
        fresh(10_000_000),
        obs(10_000_000, 15, NOW - 1, 10_000_000_000),
    ];
    assert_eq!(
        aggregate_price(&obs, &policy(), &uninit(), NOW),
        Err(RiskError::UnsupportedDecimals)
    );
}

#[test]
fn circuit_breaker_up_boundary() {
    let last = 10_574_264i128;
    // 25% up exactly: 10_574_264 * 1.25 = 13_217_830.
    let at = cluster(13_217_830);
    let got = aggregate_price(&at, &policy(), &state(last), NOW).unwrap();
    assert_eq!(got.median_e7, 13_217_830);
    // One e7 unit higher breaches the breaker.
    let over = cluster(13_217_831);
    assert_eq!(
        aggregate_price(&over, &policy(), &state(last), NOW),
        Err(RiskError::CircuitBreaker)
    );
}

#[test]
fn circuit_breaker_down_boundary() {
    let last = 10_574_264i128;
    // 25% down exactly: 10_574_264 * 0.75 = 7_930_698.
    let at = cluster(7_930_698);
    assert!(aggregate_price(&at, &policy(), &state(last), NOW).is_ok());
    let over = cluster(7_930_697);
    assert_eq!(
        aggregate_price(&over, &policy(), &state(last), NOW),
        Err(RiskError::CircuitBreaker)
    );
}

#[test]
fn circuit_breaker_rejects_incident_inflation() {
    let last = 10_574_264i128;
    let inflated = 1_067_372_830i128;
    assert_eq!(
        aggregate_price(&cluster(inflated), &policy(), &state(last), NOW),
        Err(RiskError::CircuitBreaker)
    );
}

#[test]
fn circuit_breaker_can_be_disabled_with_full_bps() {
    let mut p = policy();
    p.max_price_change_bps = 10_000;
    // 100x move from 10.57 to 1057.42 is 9900% -> rejected even with 10000 bps.
    assert_eq!(
        aggregate_price(&cluster(1_057_426_400), &p, &state(10_574_264), NOW),
        Err(RiskError::CircuitBreaker)
    );
    // A 2x move is exactly at the 10000 bps cap -> accepted.
    assert!(aggregate_price(&cluster(21_148_528), &p, &state(10_574_264), NOW).is_ok());
}

#[test]
fn first_observation_has_no_circuit_breaker() {
    // Honest limitation, pinned as a test: with no previous accepted price,
    // the breaker cannot fire. Quorum, spread, and liquidity checks still apply.
    let got = aggregate_price(&cluster(1_067_372_830), &policy(), &uninit(), NOW).unwrap();
    assert_eq!(got.median_e7, 1_067_372_830);
}

#[test]
fn invalid_policy_is_rejected_by_every_entrypoint() {
    let bad_policies = [
        PricePolicy {
            min_sources: 0,
            ..policy()
        },
        PricePolicy {
            min_sources: (MAX_OBSERVATIONS + 1) as u32,
            ..policy()
        },
        PricePolicy {
            max_staleness_secs: 0,
            ..policy()
        },
        PricePolicy {
            max_staleness_secs: MAX_STALENESS_SECS + 1,
            ..policy()
        },
        PricePolicy {
            max_spread_bps: 10_001,
            ..policy()
        },
        PricePolicy {
            max_deviation_bps: 10_001,
            ..policy()
        },
        PricePolicy {
            max_price_change_bps: 10_001,
            ..policy()
        },
        PricePolicy {
            asset_decimals: 19,
            ..policy()
        },
        PricePolicy {
            min_liquidity_depth_e7: -1,
            ..policy()
        },
        PricePolicy {
            max_total_debt_e7: -1,
            ..policy()
        },
        PricePolicy {
            max_ltv_bps: 10_001,
            ..policy()
        },
        PricePolicy {
            liquidation_threshold_bps: 10_001,
            ..policy()
        },
        PricePolicy {
            liquidation_bonus_bps: 5_001,
            ..policy()
        },
        PricePolicy {
            max_ltv_bps: 8_001,
            liquidation_threshold_bps: 8_000,
            ..policy()
        },
    ];
    for p in bad_policies {
        assert_eq!(validate_policy(&p), Err(RiskError::InvalidPolicy), "{p:?}");
        assert_eq!(
            aggregate_price(&cluster(10_000_000), &p, &uninit(), NOW),
            Err(RiskError::InvalidPolicy),
            "{p:?}"
        );
    }
    assert_eq!(validate_policy(&policy()), Ok(()));
}

#[test]
fn valid_edge_policies_pass() {
    let mut p = policy();
    p.min_sources = 1;
    p.max_staleness_secs = MAX_STALENESS_SECS;
    p.max_spread_bps = 10_000;
    p.max_deviation_bps = 10_000;
    p.max_price_change_bps = 10_000;
    p.asset_decimals = 18;
    p.min_liquidity_depth_e7 = 0;
    p.max_total_debt_e7 = 0;
    p.max_ltv_bps = 10_000;
    p.liquidation_threshold_bps = 10_000;
    p.liquidation_bonus_bps = MAX_BONUS_BPS;
    assert_eq!(validate_policy(&p), Ok(()));
}

#[test]
fn pow10_boundaries() {
    assert_eq!(pow10(0), Ok(1));
    assert_eq!(pow10(18), Ok(1_000_000_000_000_000_000));
    assert_eq!(pow10(19), Err(RiskError::UnsupportedDecimals));
}

// ---------------------------------------------------------------------------
// Valuation and borrow checks
// ---------------------------------------------------------------------------

#[test]
fn value_floor_and_ceil_rounding() {
    // 1 base unit of a 7-decimal token at $1.5 -> floor 1 e7? price 15_000_000:
    // 1 * 15_000_000 / 10^7 = 1.5 -> floor 1, ceil 2.
    assert_eq!(value_e7_floor(1, 15_000_000, 7), Ok(1));
    assert_eq!(value_e7_ceil(1, 15_000_000, 7), Ok(2));
    // Exact values do not round.
    assert_eq!(value_e7_floor(10_000_000, 10_574_264, 7), Ok(10_574_264));
    assert_eq!(value_e7_ceil(10_000_000, 10_574_264, 7), Ok(10_574_264));
    // Zero decimals: 3 units at $2 -> $6.
    assert_eq!(value_e7_floor(3, 20_000_000, 0), Ok(60_000_000));
    // 18 decimals.
    assert_eq!(
        value_e7_floor(1_000_000_000_000_000_000, 10_000_000, 18),
        Ok(10_000_000)
    );
    // Dust below one e7 unit.
    assert_eq!(value_e7_floor(1, 1, 18), Ok(0));
    assert_eq!(value_e7_ceil(1, 1, 18), Ok(1));
}

#[test]
fn value_rejects_bad_inputs_and_overflow() {
    assert_eq!(value_e7_floor(0, 10_000_000, 7), Err(RiskError::ZeroAmount));
    assert_eq!(value_e7_ceil(-1, 10_000_000, 7), Err(RiskError::ZeroAmount));
    assert_eq!(value_e7_floor(1, 0, 7), Err(RiskError::NonPositivePrice));
    assert_eq!(
        value_e7_floor(1, 10_000_000, 19),
        Err(RiskError::UnsupportedDecimals)
    );
    assert_eq!(value_e7_floor(i128::MAX, 2, 0), Err(RiskError::Overflow));
    assert_eq!(value_e7_ceil(i128::MAX, 2, 0), Err(RiskError::Overflow));
    // Ceiling addition overflow: product = i128::MAX-ish with decimals 0.
    let big = i128::MAX / 10 * 9;
    assert_eq!(value_e7_ceil(big, 11, 0), Err(RiskError::Overflow));
}

#[test]
fn value_accepts_maximum_supported_amounts() {
    // 1e30 base units at 1e18 e7 with 18 decimals = 1e30 e7.
    let amount = 1_000_000_000_000_000_000_000_000_000_000i128; // 1e30 base units
    assert_eq!(
        value_e7_floor(amount, 10_000_000, 18),
        Ok(10_000_000_000_000_000_000)
    ); // $1e12 in e7
}

#[test]
fn check_borrow_exact_capacity_is_allowed() {
    let coll = 1_000_000_000i128; // $100
    let capacity = coll * 5_000 / 10_000; // $50
    assert_eq!(
        check_borrow(coll, 0, capacity, capacity, 1_000_000_000_000, 5_000),
        Ok(())
    );
    assert_eq!(
        check_borrow(
            coll,
            0,
            capacity + 1,
            capacity + 1,
            1_000_000_000_000,
            5_000
        ),
        Err(RiskError::InsufficientCollateral)
    );
}

#[test]
fn check_borrow_existing_debt_counts() {
    let coll = 1_000_000_000i128;
    assert!(check_borrow(
        coll,
        200_000_000,
        300_000_000,
        300_000_000,
        1_000_000_000_000,
        5_000
    )
    .is_ok());
    assert_eq!(
        check_borrow(
            coll,
            200_000_000,
            300_000_001,
            300_000_001,
            1_000_000_000_000,
            5_000
        ),
        Err(RiskError::InsufficientCollateral)
    );
}

#[test]
fn check_borrow_exposure_cap_boundary() {
    let coll = 10_000_000_000i128; // huge collateral so LTV passes
    let cap = 500_000_000i128;
    assert!(check_borrow(coll, 0, 100_000_000, cap, cap, 5_000).is_ok());
    assert_eq!(
        check_borrow(coll, 0, 100_000_000, cap + 1, cap, 5_000),
        Err(RiskError::ExposureExceeded)
    );
}

#[test]
fn check_borrow_bad_inputs() {
    assert_eq!(
        check_borrow(100, 0, 0, 0, 100, 5000),
        Err(RiskError::ZeroAmount)
    );
    assert_eq!(
        check_borrow(100, 0, 1, 1, 100, 10_001),
        Err(RiskError::InvalidPolicy)
    );
    assert_eq!(
        check_borrow(100, 0, 1, 1, -1, 5000),
        Err(RiskError::InvalidPolicy)
    );
    assert_eq!(
        check_borrow(100, 0, 1, -1, 100, 5000),
        Err(RiskError::ZeroAmount)
    );
    assert_eq!(
        check_borrow(-1, 0, 1, 1, 100, 5000),
        Err(RiskError::ZeroAmount)
    );
    // Overflow: collateral * ltv overflows i128.
    assert_eq!(
        check_borrow(i128::MAX, 0, 1, 1, i128::MAX, 10_000),
        Err(RiskError::Overflow)
    );
    assert_eq!(
        check_borrow(100, i128::MAX, 1, 1, i128::MAX, 10_000),
        Err(RiskError::Overflow)
    );
}

// ---------------------------------------------------------------------------
// Withdraw / liquidation checks
// ---------------------------------------------------------------------------

#[test]
fn check_withdraw_boundaries() {
    // debt 800, 80% threshold -> needs collateral 1000.
    assert_eq!(check_withdraw(1_000, 800, 8_000), Ok(()));
    assert_eq!(
        check_withdraw(999, 800, 8_000),
        Err(RiskError::InsufficientCollateral)
    );
    // No debt: any collateral is fine, including zero.
    assert_eq!(check_withdraw(0, 0, 8_000), Ok(()));
    assert_eq!(
        check_withdraw(0, 1, 8_000),
        Err(RiskError::InsufficientCollateral)
    );
    assert_eq!(check_withdraw(1, 1, 10_001), Err(RiskError::InvalidPolicy));
    assert_eq!(check_withdraw(-1, 0, 8_000), Err(RiskError::ZeroAmount));
}

#[test]
fn is_liquidatable_boundaries() {
    // collateral 1000 * 80% = 800 vs debt 800 -> healthy (not liquidatable).
    assert_eq!(is_liquidatable(1_000, 800, 8_000), Ok(false));
    // debt 801 -> unsafe.
    assert_eq!(is_liquidatable(1_000, 801, 8_000), Ok(true));
    // No debt -> never liquidatable.
    assert_eq!(is_liquidatable(0, 0, 8_000), Ok(false));
    assert_eq!(
        is_liquidatable(1_000, 1, 10_001),
        Err(RiskError::InvalidPolicy)
    );
    assert_eq!(is_liquidatable(-1, 1, 8_000), Err(RiskError::ZeroAmount));
}

#[test]
fn liquidation_seize_value_rounds_up() {
    assert_eq!(liquidation_seize_value_e7(1_000_000, 500), Ok(1_050_000));
    assert_eq!(liquidation_seize_value_e7(1_000_000, 0), Ok(1_000_000));
    assert_eq!(liquidation_seize_value_e7(1, 500), Ok(2));
    assert_eq!(liquidation_seize_value_e7(2, 500), Ok(3));
    assert_eq!(
        liquidation_seize_value_e7(0, 500),
        Err(RiskError::ZeroAmount)
    );
    assert_eq!(
        liquidation_seize_value_e7(1, 5_001),
        Err(RiskError::InvalidPolicy)
    );
    assert_eq!(
        liquidation_seize_value_e7(i128::MAX, 500),
        Err(RiskError::Overflow)
    );
}

#[test]
fn seize_collateral_amount_ceils() {
    // Seize $1.0574264 of collateral priced $1.0574264 -> exactly 1 token (1e7 units).
    assert_eq!(
        seize_collateral_amount(10_574_264, 10_574_264, 7),
        Ok(10_000_000)
    );
    // 1 e7 unit of value at $0.30/token -> ceil(0.333..) = 1 base unit (0 decimals).
    assert_eq!(seize_collateral_amount(1, 30_000_000, 0), Ok(1));
    // Zero decimals, exact division.
    assert_eq!(seize_collateral_amount(30_000_000, 30_000_000, 0), Ok(1));
    assert_eq!(seize_collateral_amount(0, 1, 7), Err(RiskError::ZeroAmount));
    assert_eq!(
        seize_collateral_amount(1, 0, 7),
        Err(RiskError::NonPositivePrice)
    );
    assert_eq!(
        seize_collateral_amount(1, 1, 19),
        Err(RiskError::UnsupportedDecimals)
    );
    assert_eq!(
        seize_collateral_amount(i128::MAX, 1, 7),
        Err(RiskError::Overflow)
    );
}

#[test]
fn incident_price_path_normalizes_and_trips_checks() {
    // The four Reflector observations quoted in the public incident trace
    // (14 decimals). Values in the trace, newest first, with timestamps.
    let raw = [
        (10_673_728_301_028_137i128, 1_771_719_600u64),
        (10_673_728_301_028_137, 1_771_719_300),
        (105_742_379_403_813, 1_771_719_000),
        (105_742_642_288_368, 1_771_718_700),
    ];
    let normalized: Vec<i128> = raw
        .iter()
        .map(|(p, _)| normalize_price(*p, 14).unwrap())
        .collect();
    assert_eq!(
        normalized,
        vec![1_067_372_830, 1_067_372_830, 10_574_237, 10_574_264]
    );
    // At the first inflated print the previous accepted price was ~10.574264.
    // Three agreeing inflated sources cannot pass the 25% breaker.
    let now = 1_771_719_700;
    let mut incident_policy = policy();
    incident_policy.max_staleness_secs = 1_200;
    let inflated = vec![
        obs(10_673_728_301_028_137, 14, 1_771_719_600, 10_000_000_000),
        obs(10_673_728_301_028_137, 14, 1_771_719_300, 10_000_000_000),
        obs(10_673_728_301_028_137, 14, 1_771_719_000, 10_000_000_000),
    ];
    assert_eq!(
        aggregate_price(&inflated, &incident_policy, &state(10_574_264), now),
        Err(RiskError::CircuitBreaker)
    );
    // An honest source plus two inflated sources conflicts on spread/deviation.
    let conflict = vec![
        obs(105_742_642_288_368, 14, 1_771_719_600, 10_000_000_000),
        obs(10_673_728_301_028_137, 14, 1_771_719_600, 10_000_000_000),
        obs(10_673_728_301_028_137, 14, 1_771_719_600, 10_000_000_000),
    ];
    assert_eq!(
        aggregate_price(&conflict, &incident_policy, &state(10_574_264), now),
        Err(RiskError::ConflictingSources)
    );
}
