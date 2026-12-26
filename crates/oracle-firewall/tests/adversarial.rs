//! Adversarial oracle tests: the firewall must fail closed, map every failure
//! mode to a specific diagnostic code, and never move funds or accept a price
//! when the oracle misbehaves. `MockOracle` and `MalformedOracle` implement the
//! expected `get_snapshot` ABI but return errors, traps or wrong payloads.

mod common;

use common::*;
use oracle_firewall::{Decision, Error};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::{symbol_short, Address, Vec};

type OracleCase = (&'static str, u32, Address, i128, u32, u64, i128, u32, u32);

/// Configures the mock oracle and runs a checked borrow of 100 USDC against the
/// user's 10,000 XLM collateral. Returns the decision and the rejection codes
/// attested by the firewall's events in the same invocation.
#[allow(clippy::too_many_arguments)]
fn borrow_with_mock(
    st: &Setup,
    mock_id: &Address,
    mode: u32,
    other: &Address,
    price: i128,
    decimals: u32,
    ts: u64,
    depth: i128,
    count: u32,
) -> (Decision, Vec<u32>) {
    MockOracleClient::new(&st.env, mock_id)
        .configure(&mode, other, &price, &decimals, &ts, &depth, &count);
    let d = st
        .fw()
        .borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    let codes = rejected_codes(&st.env, &st.firewall);
    (d, codes)
}

#[test]
fn every_oracle_error_mode_maps_to_a_policy_rejection() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    // Collateral is deposited while the honest registry is still wired.
    st.publish_honest_majors();
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    let usdc_before = st.bal(&st.usdc, &user);
    let xlm_before = st.bal(&st.xlm, &user);

    let mock_id = st.env.register(MockOracle, ());
    fw.set_oracle(&mock_id);
    assert_eq!(fw.oracle(), mock_id);
    let xlm = st.xlm.clone();
    let usdc = st.usdc.clone();

    // Each entry: (label, mode, other, price, decimals, ts, depth, count, expected code)
    let cases: std::vec::Vec<OracleCase> = std::vec![
        ("registry NoObservations", 0, usdc.clone(), 0, 0, 0, 0, 0, 5),
        ("registry Maintenance", 1, usdc.clone(), 0, 0, 0, 0, 0, 103),
        (
            "unknown contract error 99",
            2,
            usdc.clone(),
            0,
            0,
            0,
            0,
            0,
            103
        ),
        (
            "snapshot for another asset",
            4,
            usdc.clone(),
            XLM_PRICE_E7,
            7,
            T0,
            DEPTH,
            3,
            4
        ),
        (
            "17 observations",
            5,
            xlm.clone(),
            XLM_PRICE_E7,
            7,
            T0,
            DEPTH,
            17,
            6
        ),
        (
            "15 decimals",
            5,
            xlm.clone(),
            XLM_PRICE_E7,
            15,
            T0,
            DEPTH,
            3,
            3
        ),
        ("zero price", 5, xlm.clone(), 0, 7, T0, DEPTH, 3, 2),
        ("negative price", 5, xlm.clone(), -1, 7, T0, DEPTH, 3, 2),
        (
            "price truncates to zero at 14 decimals",
            5,
            xlm.clone(),
            1,
            14,
            T0,
            DEPTH,
            3,
            22
        ),
        (
            "price overflows normalization",
            5,
            xlm.clone(),
            i128::MAX,
            0,
            T0,
            DEPTH,
            3,
            13
        ),
        ("empty observations list", 8, xlm.clone(), 0, 0, 0, 0, 0, 5),
        (
            "single source (quorum)",
            5,
            xlm.clone(),
            XLM_PRICE_E7,
            7,
            T0,
            DEPTH,
            1,
            7
        ),
        (
            "stale snapshot",
            5,
            xlm.clone(),
            XLM_PRICE_E7,
            7,
            T0 - 61,
            DEPTH,
            3,
            8
        ),
        (
            "future timestamp",
            5,
            xlm.clone(),
            XLM_PRICE_E7,
            7,
            T0 + 1,
            DEPTH,
            3,
            9
        ),
        (
            "thin liquidity",
            5,
            xlm.clone(),
            XLM_PRICE_E7,
            7,
            T0,
            MIN_DEPTH - 1,
            3,
            10
        ),
        (
            "zero timestamp",
            5,
            xlm.clone(),
            XLM_PRICE_E7,
            7,
            0,
            DEPTH,
            3,
            25
        ),
    ];

    let mut rejected_expected: u32 = 0;
    for (label, mode, other, price, decimals, ts, depth, count, expected) in cases.iter() {
        let (d, codes) = borrow_with_mock(
            &st, &mock_id, *mode, other, *price, *decimals, *ts, *depth, *count,
        );
        rejected_expected += 1;
        assert!(!d.accepted, "case '{label}' must be rejected");
        assert_eq!(d.code, *expected, "case '{label}': wrong diagnostic code");
        assert_eq!(
            codes,
            soroban_sdk::vec![&st.env, *expected],
            "case '{label}': event code"
        );
        assert_eq!(d.collateral_value_e7, 0);
        assert_eq!(d.debt_value_e7, 0);
        assert_eq!(d.sources_used, 0);
        assert_eq!(d.collateral_price_e7, 0);
        assert_eq!(d.seize_amount, 0);
        let stats = fw.stats();
        assert_eq!(
            stats.rejected, rejected_expected,
            "case '{label}': rejected counter"
        );
        assert_eq!(
            stats.last_reject_code, *expected,
            "case '{label}': last_reject_code"
        );
        // Strict entry point fails with the same code but reverts (no counter).
        let strict = fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
        match strict {
            Err(Ok(e)) => assert_eq!(e as u32, *expected, "case '{label}': strict borrow code"),
            _ => panic!("case '{label}': strict borrow did not return the expected policy error"),
        }
        assert_eq!(fw.stats().rejected, rejected_expected);
    }

    // No rejected call moved funds, created debt, or initialized price state.
    assert_eq!(st.bal(&st.usdc, &user), usdc_before);
    assert_eq!(st.bal(&st.xlm, &user), xlm_before);
    assert_eq!(st.pool().position(&user).debt, 0);
    assert_eq!(st.pool().position(&user).collateral, e7(10_000));
    assert_eq!(st.pool().total_debt(&st.usdc), 0);
    assert!(!fw.price_state(&st.xlm).initialized);
    assert_eq!(fw.stats().accepted, 0);

    // A syntactically valid snapshot is accepted. 100 USDC is borrowed; the
    // mock prices every asset at 1,609,348 e7, so the debt value is
    // 100 * 0.1609348 = 16.09348 USD = 160,934,800 e7 (well inside the
    // 70% LTV capacity of 11,265,436,000 e7).
    MockOracleClient::new(&st.env, &mock_id).configure(
        &5,
        &xlm,
        &XLM_PRICE_E7,
        &7,
        &T0,
        &DEPTH,
        &3,
    );
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    let codes = rejected_codes(&st.env, &st.firewall);
    let accepted_events = count_topic(
        &st.env,
        &st.firewall,
        symbol_short!("fw"),
        symbol_short!("accepted"),
    );
    assert!(d.accepted);
    assert_eq!(d.code, 0);
    assert_eq!(codes.len(), 0);
    assert_eq!(accepted_events, 1);
    assert_eq!(d.collateral_price_e7, XLM_PRICE_E7);
    assert_eq!(d.collateral_value_e7, 16_093_480_000);
    assert_eq!(d.debt_value_e7, 160_934_800);
    assert_eq!(d.sources_used, 3);
    assert_eq!(st.pool().position(&user).debt, e7(100));
    assert!(fw.price_state(&st.xlm).initialized);
    assert_eq!(fw.stats().accepted, 1);
    assert_eq!(fw.stats().rejected, rejected_expected);
}

#[test]
fn oracle_returning_wrong_type_is_invalid_response() {
    let st = Setup::new();
    let fw = st.fw();
    st.publish_honest_majors();
    fw.deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));

    let bad = st.env.register(MalformedOracle, ());
    fw.set_oracle(&bad);
    assert_eq!(fw.oracle(), bad);

    let d = fw.borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    let codes = rejected_codes(&st.env, &st.firewall);
    assert!(!d.accepted);
    assert_eq!(d.code, 104, "InvalidOracleResponse");
    assert_eq!(d.code, Error::InvalidOracleResponse as u32);
    assert_eq!(codes, soroban_sdk::vec![&st.env, 104u32]);
    assert_eq!(fw.stats().rejected, 1);
    assert_eq!(st.bal(&st.usdc, &st.user), e7(10_000));
    assert_eq!(st.pool().position(&st.user).debt, 0);
    assert!(!fw.price_state(&st.xlm).initialized);

    // Strict borrow also fails closed.
    assert!(matches!(
        fw.try_borrow(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100)),
        Err(Ok(Error::InvalidOracleResponse))
    ));
    // sync_price fails closed too.
    assert!(matches!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::InvalidOracleResponse))
    ));
    assert_eq!(fw.stats().rejected, 1);
}

#[test]
fn oracle_pointing_at_a_non_contract_address_fails_closed() {
    let st = Setup::new();
    let fw = st.fw();
    st.publish_honest_majors();
    fw.deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));

    let not_a_contract = Address::generate(&st.env);
    fw.set_oracle(&not_a_contract);
    let d = fw.borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(!d.accepted);
    assert_eq!(d.code, 103, "OracleUnavailable");
    assert_eq!(st.bal(&st.usdc, &st.user), e7(10_000));

    // Restoring the working registry recovers without any state repair.
    fw.set_oracle(&st.registry);
    let d = fw.borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);
    assert_eq!(fw.stats().accepted, 1);
    assert_eq!(fw.stats().rejected, 1);
    assert_eq!(fw.stats().last_reject_code, 0);
}

/// A panicking/trapping oracle must never produce an accepted decision. In
/// the native test host a contract panic either surfaces as a host error
/// (mapped to OracleUnavailable) or unwinds the invocation; both are
/// fail-closed and leave balances untouched.
#[test]
fn trapping_oracle_fails_closed() {
    let st = Setup::new();
    let fw = st.fw();
    st.publish_honest_majors();
    fw.deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));
    let usdc_before = st.bal(&st.usdc, &st.user);
    let xlm_before = st.bal(&st.xlm, &st.user);

    let mock_id = st.env.register(MockOracle, ());
    fw.set_oracle(&mock_id);
    MockOracleClient::new(&st.env, &mock_id).configure(&3, &st.usdc, &0, &0, &T0, &0, &0);

    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        fw.borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100))
    }));
    match outcome {
        Ok(d) => {
            assert!(!d.accepted);
            assert_eq!(d.code, 103, "OracleUnavailable");
        }
        Err(_) => { /* trapped invocation: the whole transaction aborts */ }
    }

    // Nothing moved on the protected pool.
    assert_eq!(st.bal(&st.usdc, &st.user), usdc_before);
    assert_eq!(st.bal(&st.xlm, &st.user), xlm_before);
    assert_eq!(st.pool().position(&st.user).debt, 0);
    assert_eq!(st.pool().position(&st.user).collateral, e7(10_000));
    assert!(!fw.price_state(&st.xlm).initialized);

    // The firewall is still operable afterwards: restore the honest registry,
    // then a borrow within capacity succeeds.
    fw.set_oracle(&st.registry);
    let d = fw.borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    assert!(d.accepted);
    assert_eq!(st.bal(&st.usdc, &st.user), usdc_before + e7(100));
}

#[test]
fn repeated_source_does_not_make_quorum() {
    check_source_identity(9, "duplicate");
}

#[test]
fn zero_source_is_rejected() {
    check_source_identity(10, "zero");
}

fn check_source_identity(mode: u32, label: &str) {
    let st = Setup::new();
    let mock = st.env.register(MockOracle, ());
    st.fw().set_oracle(&mock);
    MockOracleClient::new(&st.env, &mock).configure(&mode, &st.usdc, &ONE, &7, &T0, &DEPTH, &3);
    let result = st.fw().try_sync_price(&st.xlm);
    assert_eq!(result, Err(Ok(Error::InvalidOracleResponse)));
    assert!(!st.fw().price_state(&st.xlm).initialized);
    println!(
        "REVIEW_RECORD {}",
        serde_json::json!({
            "case": label, "result": format!("{result:?}"),
            "initialized": st.fw().price_state(&st.xlm).initialized
        })
    );
}
