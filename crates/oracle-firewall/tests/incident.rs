//! Historical incident reconstruction: YieldBlox DAO / Blend V2 pool on
//! Stellar, 2026-02-22 (USTRY thin-market oracle manipulation).
//!
//! The USTRY price observations replayed here are quoted verbatim from the
//! public incident postmortem (Reflector raw 14-decimal values, unix seconds).
//! This test does NOT claim to be the full on-chain state of the victim pool:
//! the victim's full contract state is not reconstructible from current RPC
//! infrastructure. It reconstructs the price path and the attacker's borrow
//! against our own firewall contracts, and contrasts them with an unprotected
//! baseline pool deployed in the same test.

mod common;

use common::*;
use oracle_firewall::Error;
use soroban_sdk::symbol_short;

#[test]
fn trace_fixture_matches_documented_provenance() {
    // 14-decimal raw trace values truncate to the documented e7 prices.
    assert_eq!(TRACE_USTRY_RAW_14[0] / 10_000_000, USTRY_PRICE_E7);
    assert_eq!(TRACE_USTRY_RAW_14[1] / 10_000_000, USTRY_PRICE_E7 - 27);
    for value in TRACE_USTRY_RAW_14.iter().skip(2) {
        assert_eq!(*value / 10_000_000, USTRY_INFLATED_E7);
    }
    // Observations are 300 s apart and the last one is the base timestamp.
    assert_eq!(TRACE_USTRY_TS[1] - TRACE_USTRY_TS[0], 300);
    assert_eq!(TRACE_USTRY_TS[2] - TRACE_USTRY_TS[1], 300);
    assert_eq!(TRACE_USTRY_TS[3] - TRACE_USTRY_TS[2], 300);
    assert_eq!(TRACE_USTRY_TS[3], T0);
    // The manipulated price is ~100.9x the honest one.
    const { assert!(USTRY_INFLATED_E7 > USTRY_PRICE_E7 * 100) };
    // T0 is 2026-02-22 00:20:00 UTC.
    assert_eq!(T0, 1_771_719_600);
    assert_eq!(T0 / 86_400, 20_506); // days since 1970-01-01
    assert_eq!(T0 % 86_400, 1_200); // 00:20:00
}

/// Replays the trace against the protected firewall and against an
/// unprotected baseline pool (guard = operator). The unprotected pool is the
/// "before" counterfactual: the same attacker, same assets, same timeline.
#[test]
fn incident_replay_protected_rejects_while_baseline_pool_is_drained() {
    let st = Setup::new();
    let fw = st.fw();
    let attacker = st.attacker.clone();

    // ---- Positions opened before the manipulation -----------------------
    // Collateral deposit needs no price (the firewall only checks that USTRY
    // is enabled as collateral). The attacker posts 100,000 USTRY.
    // The attacker needs a second 100,000 USTRY position for the baseline
    // counterfactual pool (test fixture convenience; same price exposure).
    st.fund_ustry(&attacker, 100_000);
    fw.deposit(&attacker, &st.pool, &st.ustry, &e7(100_000));
    st.base()
        .deposit_collateral(&attacker, &st.ustry, &e7(100_000));
    assert_eq!(st.pool().position(&attacker).collateral, e7(100_000));
    assert_eq!(st.base().position(&attacker).collateral, e7(100_000));
    let protected_usdc_before = st.bal(&st.usdc, &st.pool);

    // ---- Observation 1: honest pre-attack price --------------------------
    st.set_time(TRACE_USTRY_TS[0]);
    st.publish_all_raw(
        &st.ustry,
        TRACE_USTRY_RAW_14[0],
        14,
        TRACE_USTRY_TS[0],
        THIN_DEPTH,
    );
    let v = fw.sync_price(&st.ustry);
    assert_eq!(v.price_e7, USTRY_PRICE_E7); // 10,574,264 e7
    assert_eq!(v.observed_at, TRACE_USTRY_TS[0]);
    assert_eq!(v.sources_used, 3);
    assert!(fw.price_state(&st.ustry).initialized);

    // ---- Observation 2: second honest price, 300 s later -----------------
    st.set_time(TRACE_USTRY_TS[1]);
    st.publish_all_raw(
        &st.ustry,
        TRACE_USTRY_RAW_14[1],
        14,
        TRACE_USTRY_TS[1],
        THIN_DEPTH,
    );
    let v = fw.sync_price(&st.ustry);
    assert_eq!(v.price_e7, 10_574_237);
    assert_eq!(v.observed_at, TRACE_USTRY_TS[1]);

    // ---- Observation 3: manipulated price, 300 s later -------------------
    // All three sources report the manipulated price (a compromise of the
    // oracle quorum, not just one outlier, which is what makes the incident
    // interesting for a firewall).
    st.set_time(TRACE_USTRY_TS[2]);
    st.publish_all_raw(
        &st.ustry,
        TRACE_USTRY_RAW_14[2],
        14,
        TRACE_USTRY_TS[2],
        THIN_DEPTH,
    );
    // Fresh XLM / USDC observations at the same ledger time.
    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, TRACE_USTRY_TS[2]);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, TRACE_USTRY_TS[2]);

    // sync_price refuses the jump: +1,009,300 bps > 2,500 bps breaker.
    assert!(matches!(
        fw.try_sync_price(&st.ustry),
        Err(Ok(Error::CircuitBreaker))
    ));
    assert_eq!(fw.price_state(&st.ustry).last_price_e7, 10_574_237);
    assert_eq!(
        fw.price_state(&st.ustry).last_observed_at,
        TRACE_USTRY_TS[1]
    );

    // The attacker tries to borrow 150,000 USDC against the inflated USTRY.
    // Under the honest price the position's capacity is:
    //   floor(100,000 * 1.0574264) * 70% = $74,019.848
    // so 150,000 is far over LTV at any honest price; it only passes at the
    // manipulated price ($10.67M collateral value -> $7.47M capacity).
    let d = fw.borrow_checked(&attacker, &st.pool, &st.ustry, &st.usdc, &0, &e7(150_000));
    // The test env exposes the events of the last top-level invocation, so
    // capture them before calling any other contract view.
    let codes = rejected_codes(&st.env, &st.firewall);
    let fw_rejected = count_topic(
        &st.env,
        &st.firewall,
        symbol_short!("fw"),
        symbol_short!("rejected"),
    );
    let fw_accepted = count_topic(
        &st.env,
        &st.firewall,
        symbol_short!("fw"),
        symbol_short!("accepted"),
    );
    let pool_borrows = count_topic(
        &st.env,
        &st.pool,
        symbol_short!("pool"),
        symbol_short!("borrow"),
    );
    assert!(!d.accepted);
    assert_eq!(d.code, Error::CircuitBreaker as u32);
    assert_eq!(d.code, 12);
    assert_eq!(d.collateral_value_e7, 0);
    // No funds moved on the protected pool.
    assert_eq!(st.bal(&st.usdc, &attacker), 0);
    assert_eq!(st.pool().position(&attacker).debt, 0);
    assert_eq!(st.pool().total_debt(&st.usdc), 0);
    assert_eq!(st.bal(&st.usdc, &st.pool), protected_usdc_before);
    assert_eq!(codes, soroban_sdk::vec![&st.env, 12u32]);
    assert_eq!(fw_rejected, 1);
    assert_eq!(fw_accepted, 0);
    assert_eq!(pool_borrows, 0);

    // Baseline pool (no firewall, no oracle): the same borrow succeeds.
    st.base()
        .borrow(&attacker, &st.ustry, &st.usdc, &e7(150_000));
    assert_eq!(st.bal(&st.usdc, &attacker), e7(150_000));
    assert_eq!(st.base().position(&attacker).debt, e7(150_000));
    assert_eq!(st.base().liquidity(&st.usdc), e7(2_000_000) - e7(150_000));

    // ---- Observation 4: manipulated price printed again at T0 ------------
    st.set_time(TRACE_USTRY_TS[3]);
    st.publish_all_raw(
        &st.ustry,
        TRACE_USTRY_RAW_14[3],
        14,
        TRACE_USTRY_TS[3],
        THIN_DEPTH,
    );
    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, TRACE_USTRY_TS[3]);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, TRACE_USTRY_TS[3]);
    assert!(matches!(
        fw.try_sync_price(&st.ustry),
        Err(Ok(Error::CircuitBreaker))
    ));

    // Protected: still rejected, now evidenced on chain again.
    let d = fw.borrow_checked(&attacker, &st.pool, &st.ustry, &st.usdc, &0, &e7(150_000));
    let codes = rejected_codes(&st.env, &st.firewall);
    assert!(!d.accepted);
    assert_eq!(d.code, 12);
    assert_eq!(codes, soroban_sdk::vec![&st.env, 12u32]);
    assert_eq!(st.bal(&st.usdc, &attacker), e7(150_000)); // only the baseline's
    assert_eq!(st.pool().position(&attacker).debt, 0);
    assert_eq!(st.bal(&st.usdc, &st.pool), protected_usdc_before);

    // Baseline: a second borrow drains the remaining 1,850,000 USDC.
    st.base()
        .borrow(&attacker, &st.ustry, &st.usdc, &e7(1_850_000));
    assert_eq!(st.base().liquidity(&st.usdc), 0);
    assert_eq!(st.base().total_debt(&st.usdc), e7(2_000_000));
    assert_eq!(st.base().position(&attacker).debt, e7(2_000_000));
    // (A single pool position only supports one borrow asset, so the baseline
    // drain above is shown in USDC; the pool's 2M XLM liquidity is untouched.)

    // Stats at the firewall after the attack: 0 accepted decisions (deposits
    // are unconditional and not counted as risk decisions), 2 rejected (both
    // 150k borrow attempts), last code 12.
    let stats = fw.stats();
    assert_eq!(stats.accepted, 0);
    assert_eq!(stats.rejected, 2);
    assert_eq!(stats.last_reject_code, 12);
    assert_eq!(stats.price_syncs, 2);

    // ---- Honest market resumes at the same ledger time -------------------
    // Once sources report honest prices again, the circuit breaker is not
    // latched and normal borrowing resumes: the attacker can borrow up to
    // $74,019.848 against 100,000 USTRY.
    st.publish_all_raw(&st.ustry, TRACE_USTRY_RAW_14[1], 14, T0, THIN_DEPTH);
    // Still 150k is over LTV (rejected for collateral, not for stale data).
    let d = fw.borrow_checked(&attacker, &st.pool, &st.ustry, &st.usdc, &0, &e7(150_000));
    assert!(!d.accepted);
    assert_eq!(d.code, Error::InsufficientCollateral as u32);
    assert_eq!(d.code, 15);
    assert_eq!(st.pool().position(&attacker).debt, 0);

    let d = fw.borrow_checked(&attacker, &st.pool, &st.ustry, &st.usdc, &0, &e7(50_000));
    let accepted_events = count_topic(
        &st.env,
        &st.firewall,
        symbol_short!("fw"),
        symbol_short!("accepted"),
    );
    assert_eq!(accepted_events, 1);
    assert!(d.accepted);
    assert_eq!(d.code, 0);
    assert_eq!(d.collateral_price_e7, 10_574_237);
    assert_eq!(d.collateral_value_e7, 1_057_423_700_000); // $105,742.37
    assert_eq!(d.debt_value_e7, 500_000_000_000); // $50,000
    assert_eq!(d.sources_used, 3);
    assert_eq!(st.bal(&st.usdc, &attacker), e7(2_000_000) + e7(50_000));
    assert_eq!(st.pool().position(&attacker).debt, e7(50_000));
    // The protected pool still holds its full USDC liquidity minus the 50k.
    assert_eq!(
        st.bal(&st.usdc, &st.pool),
        protected_usdc_before - e7(50_000)
    );
    let stats = fw.stats();
    assert_eq!(stats.accepted, 1);
    assert_eq!(stats.rejected, 3);
    assert_eq!(stats.last_reject_code, 0);
    assert_eq!(stats.price_syncs, 2);
}

/// Documentation-as-test: a single compromised source cannot move the price,
/// because the median of three is still honest and the outlier breaches the
/// 500 bps deviation cap.
#[test]
fn single_compromised_source_is_rejected_by_median_deviation_and_spread() {
    let st = Setup::new();
    let fw = st.fw();
    let attacker = st.attacker.clone();
    fw.deposit(&attacker, &st.pool, &st.ustry, &e7(100_000));

    // Honest seed so a breaker state exists.
    st.publish_all_e7(&st.ustry, 10_574_237, T0);
    let v = fw.sync_price(&st.ustry);
    assert_eq!(v.price_e7, 10_574_237);

    // Source 1 reports the manipulated price; sources 2 and 3 stay honest.
    st.publish(1, &st.ustry, 1_067_372_830, 7, T0, DEPTH);
    st.publish(2, &st.ustry, 10_574_237, 7, T0, DEPTH);
    st.publish(3, &st.ustry, 10_574_237, 7, T0, DEPTH);
    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, T0);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);

    assert!(matches!(
        fw.try_sync_price(&st.ustry),
        Err(Ok(Error::ConflictingSources))
    ));
    let d = fw.borrow_checked(&attacker, &st.pool, &st.ustry, &st.usdc, &0, &e7(150_000));
    assert!(!d.accepted);
    assert_eq!(d.code, 11);
    assert_eq!(fw.price_state(&st.ustry).last_price_e7, 10_574_237);
    assert_eq!(st.bal(&st.usdc, &attacker), 0);
}

/// LIMITATION (documented, not a bug): the circuit breaker compares against
/// the last *accepted* price and is disabled for the first observation of an
/// asset. A firewall that has never synced USTRY accepts a first snapshot
/// even if all sources report the manipulated price. Operators must seed
/// price state at deployment time (or bootstrap from a trusted source); see
/// README "Limitations".
#[test]
fn limitation_first_observation_has_no_circuit_breaker() {
    let st = Setup::new();
    let fw = st.fw();
    let attacker = st.attacker.clone();
    fw.deposit(&attacker, &st.pool, &st.ustry, &e7(100_000));
    assert!(!fw.price_state(&st.ustry).initialized);

    // Fresh, all-source manipulated snapshot is the first USTRY observation.
    st.publish_all_raw(&st.ustry, TRACE_USTRY_RAW_14[2], 14, T0, THIN_DEPTH);
    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, T0);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);

    let d = fw.borrow_checked(&attacker, &st.pool, &st.ustry, &st.usdc, &0, &e7(150_000));
    assert!(
        d.accepted,
        "documented limitation: first observation initialises the breaker state"
    );
    assert_eq!(d.collateral_price_e7, USTRY_INFLATED_E7);
    assert_eq!(d.collateral_value_e7, 106_737_283_000_000); // $10,673,728.30
    assert_eq!(d.debt_value_e7, 1_500_000_000_000); // $150,000
    assert_eq!(st.bal(&st.usdc, &attacker), e7(150_000));
    assert!(fw.price_state(&st.ustry).initialized);
    assert_eq!(fw.price_state(&st.ustry).last_price_e7, USTRY_INFLATED_E7);
}

/// LIMITATION (documented, not a bug): the circuit breaker bounds a single
/// accepted step to 25%, not cumulative drift. An attacker who can keep all
/// sources printing +20% per accepted sync reaches the incident's manipulated
/// price in 26 permissionless `sync_price` calls, after which the 150k borrow
/// is accepted. Real markets moving through genuine +20% steps within the
/// staleness window are exactly the case the breaker must not block, so the
/// firewall relies on the admin pause/`max_total_debt_e7` cap as the
/// secondary control (not automated here).
#[test]
fn limitation_sustained_gradual_inflation_passes_step_circuit_breaker() {
    let st = Setup::new();
    let fw = st.fw();
    let attacker = st.attacker.clone();
    fw.deposit(&attacker, &st.pool, &st.ustry, &e7(100_000));

    // Seed the observed pre-attack price.
    st.publish_all_raw(&st.ustry, TRACE_USTRY_RAW_14[1], 14, T0, THIN_DEPTH);
    let v = fw.sync_price(&st.ustry);
    assert_eq!(v.price_e7, 10_574_237);

    // Walk the price up in +20% steps (each step is inside the 25% breaker).
    let target = USTRY_INFLATED_E7;
    let mut price = 10_574_237i128;
    let mut steps = 0u32;
    while price < target {
        price += price * 2 / 10;
        steps += 1;
        st.publish_all_e7(&st.ustry, price, T0);
        let v = fw.sync_price(&st.ustry);
        assert_eq!(v.price_e7, price);
    }
    assert_eq!(steps, 26);
    assert_eq!(price, 1_210_490_409); // >= 1,067,372,830
    assert_eq!(fw.stats().price_syncs, 27);

    // Now the manipulated-price borrow passes every check.
    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, T0);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0);
    let d = fw.borrow_checked(&attacker, &st.pool, &st.ustry, &st.usdc, &0, &e7(150_000));
    assert!(
        d.accepted,
        "documented limitation: gradual inflation bypasses step breaker"
    );
    assert_eq!(d.collateral_price_e7, 1_210_490_409);
    assert_eq!(st.bal(&st.usdc, &attacker), e7(150_000));
    assert_eq!(fw.stats().accepted, 1);
    assert_eq!(fw.stats().rejected, 0);

    // The pool-wide debt cap is an independent, admin-controlled backstop:
    // lowering it below the attack size blocks the same borrow even though
    // the price checks pass.
    let mut p = borrow_policy(e7(100_000));
    p.max_total_debt_e7 = e7(100_000);
    fw.set_policy(&st.usdc, &p);
    let d = fw.borrow_checked(&attacker, &st.pool, &st.ustry, &st.usdc, &0, &e7(1));
    assert!(!d.accepted);
    assert_eq!(d.code, Error::ExposureExceeded as u32);
}

/// Matched control. Both arms see the same registry updates and evaluate LTV.
/// Only the protected arm records an accepted pre-jump price.
#[test]
fn matched_price_history_control() {
    for anchored in [false, true] {
        let st = Setup::new();
        let fw = st.fw();
        let user = &st.attacker;
        fw.deposit(user, &st.pool, &st.ustry, &e7(100_000));
        let pool_before = st.bal(&st.usdc, &st.pool);
        assert_eq!(pool_before, e7(2_000_000));
        assert_eq!(st.bal(&st.usdc, user), 0);
        assert_eq!(st.pool().position(user).debt, 0);
        let attempt = || fw.borrow_checked(user, &st.pool, &st.ustry, &st.usdc, &0, &e7(150_000));
        for i in 0..3 {
            let now = TRACE_USTRY_TS[i];
            st.set_time(now);
            st.publish_all_raw(&st.ustry, TRACE_USTRY_RAW_14[i], 14, now, THIN_DEPTH);
            st.publish_all_e7(&st.usdc, ONE, now);
            if i < 2 && anchored {
                fw.sync_price(&st.ustry);
            }
            if i == 1 {
                assert_eq!(attempt().code, Error::InsufficientCollateral as u32);
                assert_eq!(fw.price_state(&st.ustry).initialized, anchored);
            }
        }
        let d = attempt();
        assert_eq!(d.accepted, !anchored);
        assert_eq!(d.code, if anchored { 12 } else { 0 });
        let paid = if anchored { 0 } else { e7(150_000) };
        assert_eq!(st.bal(&st.usdc, user), paid);
        assert_eq!(st.bal(&st.usdc, &st.pool), pool_before - paid);
        assert_eq!(st.pool().position(user).debt, paid);
        assert_eq!(st.pool().total_debt(&st.usdc), paid);
        assert_eq!(st.pool().position(user).collateral, e7(100_000));
        println!(
            "REVIEW_RECORD {}",
            serde_json::json!({
                "case": "price_history", "anchored": anchored, "code": d.code,
                "accepted": d.accepted, "pool_before_e7": pool_before,
                "pool_after_e7": st.bal(&st.usdc, &st.pool),
                "borrower_after_e7": st.bal(&st.usdc, user),
                "debt_after_e7": st.pool().position(user).debt
            })
        );
    }
}
