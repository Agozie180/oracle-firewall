//! Integration tests for policy enforcement, oracle-data validation and
//! numeric boundaries. Every case goes through the real firewall + registry +
//! pool contracts.

mod common;

use common::*;
use oracle_firewall::{AssetPolicy, Error};
use oracle_registry::RegistryError;

#[test]
fn ltv_capacity_boundary_is_exact() {
    let st = Setup::new();
    st.publish_honest_majors();
    let fw = st.fw();
    let user = st.user.clone();
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    // Collateral: 10,000 XLM * $0.1609348 = 16,093,480,000 e7.
    // Capacity: floor(16,093,480,000 * 7000 / 10000) = 11,265,436,000 e7.
    let capacity = 11_265_436_000i128;
    assert_eq!(capacity, 16_093_480_000i128 * 7_000 / 10_000);

    // Exactly at capacity: accepted.
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &capacity);
    assert!(d.accepted);
    assert_eq!(d.code, 0);
    assert_eq!(d.collateral_value_e7, 16_093_480_000);
    assert_eq!(d.debt_value_e7, capacity);

    // One raw unit (1e-7 USDC) more: rejected with InsufficientCollateral.
    let before = st.bal(&st.usdc, &user);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &1);
    assert!(!d.accepted);
    assert_eq!(d.code, 15);
    assert_eq!(st.bal(&st.usdc, &user), before);
    assert_eq!(st.pool().position(&user).debt, capacity);

    // Same one-unit overage through the strict entry point reverts.
    assert!(matches!(
        fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &1),
        Err(Ok(Error::InsufficientCollateral))
    ));
    assert_eq!(fw.stats().accepted, 1);
    assert_eq!(fw.stats().rejected, 1);
}

#[test]
fn rounding_floors_collateral_and_ceils_debt() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    // USDC at $1.0000001 (a 1e-7 depeg: +0.00001%, zero bps when rounded).
    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, T0);
    st.publish_all_e7(&st.usdc, 10_000_001, T0);

    // One raw unit above 10,000 XLM: the extra 1e-7 XLM is worth 1.6e-8 USD
    // and is floored away.
    st.mint(&st.xlm, &st.user, 1);
    let deposit = e7(10_000) + 1;
    fw.deposit(&user, &st.pool, &st.xlm, &deposit);
    let d = fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
    assert!(d.accepted);

    // floor(10_000.0000001 XLM * $0.1609348 / 1e7) == floor(16,093,480,000.16)
    assert_eq!(d.collateral_value_e7, 16_093_480_000);
    // ceil(1 USDC * $1.0000001 / 1e7) == 10,000,001 e7 -> debt rounded up
    assert_eq!(d.debt_value_e7, 10_000_001);
    assert_eq!(d.collateral_price_e7, XLM_PRICE_E7);
    assert_eq!(fw.price_state(&st.usdc).last_price_e7, 10_000_001);
}

#[test]
fn staleness_boundary_60_accepted_61_rejected() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();

    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, T0 - 60);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    // Age exactly 60 s: accepted.
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);
    assert_eq!(d.code, 0);

    // One second later the XLM observation is 61 s old: rejected as stale.
    st.set_time(T0 + 1);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0 + 1);
    let debt_before = st.pool().position(&user).debt;
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(!d.accepted);
    assert_eq!(d.code, 8);
    assert_eq!(st.pool().position(&user).debt, debt_before);
    assert_eq!(fw.stats().rejected, 1);
    assert!(matches!(
        fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100)),
        Err(Ok(Error::StaleObservation))
    ));

    // Refresh XLM: accepted again.
    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, T0 + 1);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);
}

#[test]
fn liquidity_floor_and_quorum_diagnostics() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    // All three sources one unit below the depth floor.
    st.publish_quotes(&st.xlm, [XLM_PRICE_E7; 3], T0, MIN_DEPTH - 1);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert_eq!(d.code, 10, "InsufficientLiquidity");

    // Only two fresh + one thin: quorum would be reached with the thin one,
    // so the failure is attributed to liquidity, not generic quorum loss.
    st.publish(1, &st.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    st.publish(2, &st.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    st.publish(3, &st.xlm, XLM_PRICE_E7, 7, T0, MIN_DEPTH - 1);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert_eq!(d.code, 10, "InsufficientLiquidity");

    // One fresh + one thin (third never published): 1 + 1 < 3 -> plain
    // insufficient sources, not enough evidence to say liquidity was the cause.
    let st2 = Setup::new();
    st2.publish_all_e7(&st2.usdc, USDC_PRICE_E7, T0);
    st2.fw()
        .deposit(&st2.user, &st2.pool, &st2.xlm, &e7(10_000));
    st2.publish(1, &st2.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    st2.publish(2, &st2.xlm, XLM_PRICE_E7, 7, T0, MIN_DEPTH - 1);
    let d = st2
        .fw()
        .borrow_checked(&st2.user, &st2.pool, &st2.xlm, &st2.usdc, &0, &e7(100));
    assert_eq!(d.code, 7, "InsufficientSources");

    // Depth exactly at the floor counts.
    st.publish_all_raw(&st.xlm, XLM_PRICE_E7, 7, T0, MIN_DEPTH);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);
    assert_eq!(d.sources_used, 3);
}

#[test]
fn quorum_diagnostics_fresh_stale_missing() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    // s1 fresh, s2 stale, s3 missing: 1 fresh + 1 stale < 3 -> insufficient.
    st.publish(1, &st.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    st.publish(2, &st.xlm, XLM_PRICE_E7, 7, T0 - 61, DEPTH);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert_eq!(d.code, 7, "InsufficientSources");

    // s3 fresh: 2 fresh + 1 stale = 3 >= min_sources -> staleness diagnosed.
    st.publish(3, &st.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert_eq!(d.code, 8, "StaleObservation");

    // Refresh s2: accepted.
    st.publish(2, &st.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);

    // Only two sources ever published, both fresh -> insufficient sources.
    let st2 = Setup::new();
    st2.publish_all_e7(&st2.usdc, USDC_PRICE_E7, T0);
    st2.fw()
        .deposit(&st2.user, &st2.pool, &st2.xlm, &e7(10_000));
    st2.publish(1, &st2.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    st2.publish(2, &st2.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    let d = st2
        .fw()
        .borrow_checked(&st2.user, &st2.pool, &st2.xlm, &st2.usdc, &0, &e7(100));
    assert_eq!(d.code, 7, "InsufficientSources");
    assert_eq!(d.collateral_value_e7, 0);
}

#[test]
fn conflicting_sources_spread_and_deviation_rules() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    // One outlier +5.6% (> 500 bps deviation): rejected as conflicting.
    st.publish_quotes(&st.xlm, [1_609_348, 1_609_348, 1_700_000], T0, DEPTH);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert_eq!(d.code, 11);

    // One manipulated source quoting the incident's inflated USTRY-style
    // price against two honest sources: rejected as conflicting.
    st.publish_quotes(&st.xlm, [1_067_372_830, 10_574_264, 10_574_264], T0, DEPTH);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert_eq!(d.code, 11);
    assert!(!fw.price_state(&st.xlm).initialized);

    // Honest dispersion within tolerance is accepted; median is used.
    // spread = (1,620,000-1,600,000)/1,609,348 = 124 bps; max deviation 58 bps.
    st.publish_quotes(&st.xlm, [1_600_000, 1_609_348, 1_620_000], T0, DEPTH);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);
    assert_eq!(d.collateral_price_e7, 1_609_348);
    assert_eq!(d.sources_used, 3);
    assert_eq!(d.collateral_value_e7, 16_093_480_000);

    // Both endpoints 500 bps from the median, so spread is 1000 bps > 500.
    st.publish_quotes(&st.xlm, [1_520_000, 1_600_000, 1_680_000], T0, DEPTH);
    assert!(matches!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::ConflictingSources))
    ));

    // Widen the spread cap to 1000 bps: the same snapshot is accepted because
    // deviation is exactly 500 bps. State moves 1,609,348 -> 1,600,000
    // (-58 bps, inside the circuit breaker).
    let mut p = collateral_policy();
    p.max_spread_bps = 1_000;
    p.max_deviation_bps = 500;
    fw.set_policy(&st.xlm, &p);
    let v = fw.sync_price(&st.xlm);
    assert_eq!(v.price_e7, 1_600_000);
    assert_eq!(v.min_e7, 1_520_000);
    assert_eq!(v.max_e7, 1_680_000);

    // Now push one source 625 bps below the median while spread stays <= 1000.
    st.publish_quotes(&st.xlm, [1_500_000, 1_600_000, 1_600_000], T0, DEPTH);
    assert!(matches!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::ConflictingSources))
    ));
    // At exactly 500 bps deviation it passes.
    st.publish_quotes(&st.xlm, [1_520_000, 1_600_000, 1_600_000], T0, DEPTH);
    let v = fw.sync_price(&st.xlm);
    assert_eq!(v.price_e7, 1_600_000);
}

#[test]
fn even_median_floors_the_mean_of_two_sources() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    let mut p = collateral_policy();
    p.min_sources = 2;
    fw.set_policy(&st.xlm, &p);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    // 2 fresh sources with an odd sum: (1,600,001 + 1,620,000) / 2 = 1,610,000.5
    // -> floored to 1,610,000. Spread 124 bps, deviation 62 bps.
    st.publish(1, &st.xlm, 1_600_001, 7, T0, DEPTH);
    st.publish(2, &st.xlm, 1_620_000, 7, T0, DEPTH);
    let v = fw.sync_price(&st.xlm);
    assert_eq!(v.price_e7, 1_610_000);
    assert_eq!(v.min_e7, 1_600_001);
    assert_eq!(v.max_e7, 1_620_000);
    assert_eq!(v.sources_used, 2);

    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);
    assert_eq!(d.collateral_price_e7, 1_610_000);
    assert_eq!(d.sources_used, 2);
    assert_eq!(d.collateral_value_e7, 16_100_000_000);
}

#[test]
fn decimals_normalization_mixed_scales_and_wrong_scale_source() {
    // Same economic price expressed at 7, 14 and 8 decimals normalizes to the
    // same e7 value.
    let st = Setup::new();
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    // s1: 7 decimals -> 1,609,348
    st.publish(1, &st.xlm, 1_609_348, 7, T0, DEPTH);
    // s2: 14 decimals -> 16,093,480,000,000 raw (1,609,348 * 1e7)
    st.publish(2, &st.xlm, 16_093_480_000_000, 14, T0, DEPTH);
    // s3: 8 decimals -> 16,093,480 raw (1,609,348 * 10)
    st.publish(3, &st.xlm, 16_093_480, 8, T0, DEPTH);
    st.fw().deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));
    let d = st
        .fw()
        .borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);
    assert_eq!(d.collateral_price_e7, 1_609_348);
    assert_eq!(d.sources_used, 3);

    // Trace-exact 14-decimal USTRY raw prices truncate to e7 as expected.
    let st = Setup::new();
    st.publish_all_raw(&st.ustry, TRACE_USTRY_RAW_14[0], 14, T0, THIN_DEPTH);
    let v = st.fw().sync_price(&st.ustry);
    assert_eq!(v.price_e7, 10_574_264);
    assert_eq!(v.min_e7, 10_574_264);
    assert_eq!(v.max_e7, 10_574_264);
    assert_eq!(v.sources_used, 3);

    // The next trace quote is 26 units (e7) lower: still accepted.
    st.publish_all_raw(&st.ustry, TRACE_USTRY_RAW_14[1], 14, T0, THIN_DEPTH);
    let v = st.fw().sync_price(&st.ustry);
    assert_eq!(v.price_e7, 10_574_237);

    // The manipulated trace quote truncates to 1,067,372,830 e7 and trips the
    // circuit breaker against the last accepted 10,574,237.
    st.publish_all_raw(&st.ustry, TRACE_USTRY_RAW_14[2], 14, T0, THIN_DEPTH);
    assert!(matches!(
        st.fw().try_sync_price(&st.ustry),
        Err(Ok(Error::CircuitBreaker))
    ));
    assert_eq!(st.fw().price_state(&st.ustry).last_price_e7, 10_574_237);

    // A tiny price that truncates to zero is rejected, not rounded up.
    let st = Setup::new();
    st.publish_all_raw(&st.xlm, 1, 14, T0, DEPTH);
    assert!(matches!(
        st.fw().try_sync_price(&st.xlm),
        Err(Ok(Error::PriceTooSmall))
    ));

    // A source that reports a 14-decimal-scaled number but claims 7 decimals
    // is wildly out of line with the honest sources and is rejected.
    let st = Setup::new();
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    st.publish(1, &st.xlm, 105_742_642_288_368, 7, T0, DEPTH);
    st.publish(2, &st.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    st.publish(3, &st.xlm, XLM_PRICE_E7, 7, T0, DEPTH);
    st.fw().deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));
    let d = st
        .fw()
        .borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert_eq!(d.code, 11, "ConflictingSources");
}

#[test]
fn registry_validates_publish_inputs() {
    let st = Setup::new();
    let reg = st.reg();
    let p1 = &st.publisher[0];
    // Timestamp zero.
    assert!(matches!(
        reg.try_publish(p1, &1, &st.xlm, &XLM_PRICE_E7, &7, &0, &DEPTH),
        Err(Ok(RegistryError::InvalidTimestamp))
    ));
    // Non-positive price.
    assert!(matches!(
        reg.try_publish(p1, &1, &st.xlm, &0, &7, &T0, &DEPTH),
        Err(Ok(RegistryError::InvalidPrice))
    ));
    assert!(matches!(
        reg.try_publish(p1, &1, &st.xlm, &-5, &7, &T0, &DEPTH),
        Err(Ok(RegistryError::InvalidPrice))
    ));
    // Decimals above 14.
    assert!(matches!(
        reg.try_publish(p1, &1, &st.xlm, &XLM_PRICE_E7, &15, &T0, &DEPTH),
        Err(Ok(RegistryError::InvalidDecimals))
    ));
    // Negative liquidity.
    assert!(matches!(
        reg.try_publish(p1, &1, &st.xlm, &XLM_PRICE_E7, &7, &T0, &-1),
        Err(Ok(RegistryError::InvalidLiquidity))
    ));
    // Unregistered source id.
    assert!(matches!(
        reg.try_publish(p1, &9, &st.xlm, &XLM_PRICE_E7, &7, &T0, &DEPTH),
        Err(Ok(RegistryError::SourceNotRegistered))
    ));
    // Source 0 is not registrable; existing ids cannot be re-registered.
    assert!(matches!(
        reg.try_register_source(&0, p1),
        Err(Ok(RegistryError::InvalidSourceId))
    ));
    assert!(matches!(
        reg.try_register_source(&1, p1),
        Err(Ok(RegistryError::SourceAlreadyRegistered))
    ));
    // One publisher cannot be registered as multiple independent sources.
    assert!(matches!(
        reg.try_register_source(&4, p1),
        Err(Ok(RegistryError::PublisherAlreadyRegistered))
    ));
    // Nothing was stored by the failed publishes.
    assert_eq!(reg.last_observation(&st.xlm, &1), None);
    assert_eq!(reg.source_ids().len(), 3);
    // Unknown asset has no observations.
    let unknown = st
        .env
        .register_stellar_asset_contract_v2(st.admin.clone())
        .address();
    assert!(matches!(
        reg.try_get_snapshot(&unknown),
        Err(Ok(RegistryError::NoObservations))
    ));
}

#[test]
fn future_and_zero_timestamps_are_rejected() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    // Source timestamp one second in the future of ledger time T0.
    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, T0 + 1);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert_eq!(d.code, 9, "FutureTimestamp");
    assert!(matches!(
        fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100)),
        Err(Ok(Error::FutureTimestamp))
    ));
    // Ledger advances to the observation's timestamp: now it is valid.
    st.set_time(T0 + 1);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0 + 1);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);
}

#[test]
fn disabled_asset_flags_are_enforced() {
    // Collateral disabled.
    let st = Setup::new();
    let fw = st.fw();
    st.publish_honest_majors();
    let mut p = collateral_policy();
    p.collateral_enabled = false;
    p.borrow_enabled = true;
    p.max_ltv_bps = 0;
    p.liquidation_threshold_bps = 0;
    p.liquidation_bonus_bps = 0;
    p.max_total_debt_e7 = DEBT_CAP_E7;
    fw.set_policy(&st.xlm, &p);

    assert!(matches!(
        fw.try_deposit(&st.user, &st.pool, &st.xlm, &e7(1)),
        Err(Ok(Error::CollateralDisabled))
    ));
    assert!(matches!(
        fw.try_borrow(&st.user, &st.pool, &st.xlm, &st.usdc, &e7(10_000), &e7(100)),
        Err(Ok(Error::CollateralDisabled))
    ));
    let d = fw.borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &e7(10_000), &e7(100));
    assert!(!d.accepted);
    assert_eq!(d.code, 20);
    assert_eq!(fw.stats().rejected, 1);
    assert_eq!(st.bal(&st.xlm, &st.user), e7(10_000));

    // Borrow disabled.
    let st = Setup::new();
    let fw = st.fw();
    st.publish_honest_majors();
    let mut p = borrow_policy(0);
    p.borrow_enabled = false;
    p.collateral_enabled = true;
    p.max_ltv_bps = 7_000;
    p.liquidation_threshold_bps = 8_000;
    p.liquidation_bonus_bps = 500;
    fw.set_policy(&st.usdc, &p);
    fw.deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));

    assert!(matches!(
        fw.try_borrow(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100)),
        Err(Ok(Error::BorrowDisabled))
    ));
    let d = fw.borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(!d.accepted);
    assert_eq!(d.code, 21);
    assert_eq!(st.pool().position(&st.user).debt, 0);
}

#[test]
fn exposure_cap_boundary_and_admin_raise() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    // Pool-wide USDC debt cap of $1,000 = 10,000,000,000 e7.
    let mut p = borrow_policy(10_000_000_000);
    fw.set_policy(&st.usdc, &p);
    st.publish_honest_majors();
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    // Exactly at the cap: accepted.
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &10_000_000_000);
    assert!(d.accepted);
    assert_eq!(st.pool().total_debt(&st.usdc), 10_000_000_000);

    // One raw unit more breaches the global debt cap (LTV still has room).
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &1);
    assert!(!d.accepted);
    assert_eq!(d.code, 16, "ExposureExceeded");
    assert!(matches!(
        fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &1),
        Err(Ok(Error::ExposureExceeded))
    ));
    assert_eq!(st.pool().total_debt(&st.usdc), 10_000_000_000);
    assert_eq!(fw.stats().rejected, 1);

    // Admin raises the cap: the same one-unit borrow now succeeds.
    p.max_total_debt_e7 = 20_000_000_000;
    fw.set_policy(&st.usdc, &p);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &1);
    assert!(d.accepted);
    assert_eq!(st.pool().total_debt(&st.usdc), 10_000_000_001);
    assert_eq!(fw.stats().accepted, 2);
}

#[test]
fn pool_liquidity_shortfall_fails_closed_without_state_change() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    st.publish_honest_majors();
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    // Leave only 500 USDC of borrowable liquidity in the pool.
    let remove = e7(2_000_000) - e7(500);
    st.pool().remove_liquidity(&st.lp, &st.usdc, &remove);
    assert_eq!(st.pool().liquidity(&st.usdc), e7(500));
    let usdc_before = st.bal(&st.usdc, &user);

    // 1,000 USDC passes every firewall check but the pool cannot fund it.
    assert!(matches!(
        fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000)),
        Err(Ok(Error::PoolRejected))
    ));
    assert!(matches!(
        fw.try_borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000)),
        Err(Ok(Error::PoolRejected))
    ));
    // Nothing happened: no debt, no balances, no price state, no counters.
    assert_eq!(st.pool().position(&user).debt, 0);
    assert_eq!(st.bal(&st.usdc, &user), usdc_before);
    assert_eq!(st.pool().liquidity(&st.usdc), e7(500));
    assert!(!fw.price_state(&st.xlm).initialized);
    let stats = fw.stats();
    assert_eq!((stats.accepted, stats.rejected), (0, 0));

    // Up to the available liquidity it succeeds.
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(500));
    assert!(d.accepted);
    assert_eq!(st.pool().liquidity(&st.usdc), 0);
    assert_eq!(st.pool().total_debt(&st.usdc), e7(500));
}

#[test]
fn invalid_policy_configuration_is_rejected() {
    let st = Setup::new();
    let fw = st.fw();
    let asset = st.xlm.clone();
    let good = collateral_policy();

    let mut cases: std::vec::Vec<AssetPolicy> = std::vec::Vec::new();
    let mut p = good.clone();
    p.min_sources = 0;
    cases.push(p);
    let mut p = good.clone();
    p.min_sources = 17;
    cases.push(p);
    let mut p = good.clone();
    p.max_staleness_secs = 0;
    cases.push(p);
    let mut p = good.clone();
    p.max_staleness_secs = 31_536_001;
    cases.push(p);
    let mut p = good.clone();
    p.max_spread_bps = 10_001;
    cases.push(p);
    let mut p = good.clone();
    p.max_deviation_bps = 10_001;
    cases.push(p);
    let mut p = good.clone();
    p.max_price_change_bps = 10_001;
    cases.push(p);
    let mut p = good.clone();
    p.asset_decimals = 19;
    cases.push(p);
    let mut p = good.clone();
    p.liquidation_bonus_bps = 5_001;
    cases.push(p);
    let mut p = good.clone();
    p.max_ltv_bps = 8_001;
    cases.push(p);
    let mut p = good.clone();
    p.min_liquidity_depth_e7 = -1;
    cases.push(p);
    // collateral_enabled with zero LTV
    let mut p = good.clone();
    p.max_ltv_bps = 0;
    cases.push(p);
    // liquidation threshold below max LTV
    let mut p = good.clone();
    p.liquidation_threshold_bps = 6_000;
    cases.push(p);
    // neither collateral nor borrow
    let mut p = good.clone();
    p.collateral_enabled = false;
    p.borrow_enabled = false;
    cases.push(p);
    // borrow enabled with zero debt cap
    let mut p = borrow_policy(0);
    p.max_total_debt_e7 = 0;
    cases.push(p);

    for (i, bad) in cases.iter().enumerate() {
        let res = fw.try_set_policy(&asset, bad);
        assert!(
            matches!(res, Err(Ok(Error::InvalidPolicy))),
            "case {i} should be rejected as InvalidPolicy, got {res:?}"
        );
        assert_eq!(
            fw.policy(&asset),
            Some(good.clone()),
            "case {i} mutated policy"
        );
    }

    // Edge-valid policy is accepted and stored verbatim.
    let edge = AssetPolicy {
        collateral_enabled: true,
        borrow_enabled: true,
        min_sources: 16,
        max_staleness_secs: 31_536_000,
        max_spread_bps: 10_000,
        max_deviation_bps: 10_000,
        min_liquidity_depth_e7: 0,
        max_price_change_bps: 10_000,
        asset_decimals: 18,
        max_ltv_bps: 10_000,
        liquidation_threshold_bps: 10_000,
        liquidation_bonus_bps: 5_000,
        max_total_debt_e7: i128::MAX,
    };
    let fresh = st
        .env
        .register_stellar_asset_contract_v2(st.admin.clone())
        .address();
    fw.set_policy(&fresh, &edge);
    assert_eq!(fw.policy(&fresh), Some(edge));
}

#[test]
fn unsupported_assets_and_zero_amounts() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    let unknown = st
        .env
        .register_stellar_asset_contract_v2(st.admin.clone())
        .address();
    st.publish_honest_majors();

    // Unsupported asset.
    assert!(matches!(
        fw.try_deposit(&user, &st.pool, &unknown, &1),
        Err(Ok(Error::UnsupportedAsset))
    ));
    let d = fw.borrow_checked(&user, &st.pool, &unknown, &st.usdc, &100, &e7(100));
    assert!(!d.accepted);
    assert_eq!(d.code, 19);
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &unknown, &100, &e7(100));
    assert!(!d.accepted);
    assert_eq!(d.code, 19);

    // Zero / negative amounts through all entry points.
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    let xlm_after_deposit = st.bal(&st.xlm, &user);
    assert!(matches!(
        fw.try_deposit(&user, &st.pool, &st.xlm, &0),
        Err(Ok(Error::ZeroAmount))
    ));
    assert!(matches!(
        fw.try_deposit(&user, &st.pool, &st.xlm, &-1),
        Err(Ok(Error::ZeroAmount))
    ));
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &0),
        Err(Ok(Error::ZeroAmount))
    ));
    assert!(matches!(
        fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &0),
        Err(Ok(Error::ZeroAmount))
    ));
    assert!(matches!(
        fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &-1, &e7(100)),
        Err(Ok(Error::ZeroAmount))
    ));

    // borrow_checked attests zero-amount rejections as accepted=false, code 1,
    // and never calls the pool (no inline collateral is moved).
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &e7(1_000), &0);
    assert!(!d.accepted);
    assert_eq!(d.code, 1);
    assert_eq!(st.bal(&st.xlm, &user), xlm_after_deposit);
    assert_eq!(st.pool().position(&user).collateral, e7(10_000));
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &-1);
    assert_eq!(d.code, 1);
    // Zero collateral and zero borrow when no position exists.
    let st2 = Setup::new();
    st2.publish_honest_majors();
    let d = st2
        .fw()
        .borrow_checked(&st2.user, &st2.pool, &st2.xlm, &st2.usdc, &0, &e7(100));
    assert!(!d.accepted);
    assert_eq!(d.code, 1);
    assert_eq!(st2.fw().stats().rejected, 1);
}

#[test]
fn overflow_and_absurd_values_fail_closed() {
    // Normalizing an enormous raw price overflows when scaled to e7.
    let st = Setup::new();
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    st.publish_all_raw(&st.xlm, i128::MAX, 0, T0, DEPTH);
    st.fw().deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));
    let d = st
        .fw()
        .borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(!d.accepted);
    assert_eq!(d.code, 13, "Overflow");
    assert_eq!(st.pool().position(&st.user).debt, 0);

    // A huge price that normalizes fine overflows when valued against amount.
    let st = Setup::new();
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    st.publish_all_e7(&st.xlm, 10i128.pow(32), T0);
    st.fw().deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));
    let d = st
        .fw()
        .borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert_eq!(d.code, 13, "Overflow");

    // Huge borrow amount overflows debt valuation.
    let st = Setup::new();
    st.publish_honest_majors();
    st.fw().deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));
    let d = st
        .fw()
        .borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &i128::MAX);
    assert_eq!(d.code, 13, "Overflow");
    assert_eq!(st.pool().total_debt(&st.usdc), 0);

    // Huge inline collateral amount overflows the position total.
    let d = st
        .fw()
        .borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &i128::MAX, &e7(100));
    assert_eq!(d.code, 13, "Overflow");
    assert_eq!(st.pool().position(&st.user).collateral, e7(10_000));

    // A tiny (but non-zero) price makes the collateral nearly worthless:
    // rejected for insufficient collateral, not crash.
    let st = Setup::new();
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    st.publish_all_e7(&st.xlm, 5, T0); // $0.0000005
    st.fw().deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));
    let d = st
        .fw()
        .borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
    assert!(!d.accepted);
    assert_eq!(d.code, 15, "InsufficientCollateral");
    // Collateral value of 10,000 XLM at $0.0000005 = $0.005 = 50,000 e7.
    let q = st
        .fw()
        .quote_borrow(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &1);
    assert_eq!(q.collateral_value_e7, 50_000);
}

#[test]
fn repay_is_direct_unconditional_and_capped_at_debt() {
    let st = Setup::new();
    st.publish_honest_majors();
    let fw = st.fw();
    let user = st.user.clone();
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000));

    // Repay while the oracle is down: still allowed, repayment is risk-reducing.
    st.reg().set_maintenance(&true);
    let paid = st.pool().repay(&user, &st.usdc, &e7(400));
    assert_eq!(paid, e7(400));
    assert_eq!(st.pool().position(&user).debt, e7(600));
    // Overpaying is capped at the outstanding debt.
    let paid = st.pool().repay(&user, &st.usdc, &i128::MAX);
    assert_eq!(paid, e7(600));
    assert_eq!(st.pool().position(&user).debt, 0);
    assert_eq!(st.pool().position(&user).borrow_asset, None);
    assert_eq!(st.pool().total_debt(&st.usdc), 0);
    // Nothing left to repay.
    assert!(matches!(
        st.pool().try_repay(&user, &st.usdc, &1),
        Err(Ok(lending_pool::PoolError::InsufficientDebt))
    ));
    assert!(matches!(
        st.pool().try_repay(&user, &st.usdc, &0),
        Err(Ok(lending_pool::PoolError::InvalidAmount))
    ));
    st.reg().set_maintenance(&false);
}
