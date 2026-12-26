//! Integration tests for liquidation, guarded withdrawals and the health view.

mod common;

use common::*;
use oracle_firewall::{Error, Health};
use soroban_sdk::symbol_short;

fn ceil_div(a: i128, b: i128) -> i128 {
    (a + b - 1) / b
}

#[test]
fn liquidation_never_transfers_more_than_the_bonus_allows() {
    let st = Setup::new();
    let fw = st.fw();
    st.publish_honest_majors();
    fw.borrow(
        &st.user,
        &st.pool,
        &st.xlm,
        &st.usdc,
        &e7(10_000),
        &e7(1_000),
    );
    st.publish_all_e7(&st.xlm, 1_287_478, T0);
    fw.sync_price(&st.xlm);
    st.publish_all_e7(&st.xlm, 1_029_982, T0);
    let before = st.bal(&st.xlm, &st.liquidator);
    let d = fw.liquidate(&st.liquidator, &st.pool, &st.user, &st.xlm, &st.usdc, &1);
    assert_eq!(st.bal(&st.xlm, &st.liquidator) - before, d.seize_amount);
    assert_eq!(
        d.seize_amount,
        USDC_PRICE_E7 * 10_500 / (1_029_982 * 10_000)
    );
}

#[test]
fn liquidation_flow_bonus_math_and_pool_accounting() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    let liq = st.liquidator.clone();
    st.publish_honest_majors();

    // Position: 10,000 XLM collateral, 1,000 USDC debt.
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000));

    let pool_xlm_seed = st.pool().liquidity(&st.xlm);
    let liq_usdc_before = st.bal(&st.usdc, &liq);
    let liq_xlm_before = st.bal(&st.xlm, &liq);

    // Honest -20% step: price 1,609,348 -> 1,287,478. Still healthy.
    st.publish_all_e7(&st.xlm, 1_287_478, T0);
    let v = fw.sync_price(&st.xlm);
    assert_eq!(v.price_e7, 1_287_478);
    let h = fw.health(&user, &st.pool);
    assert!(!h.liquidatable);
    assert_eq!(h.collateral_value_e7, 12_874_780_000);
    assert_eq!(h.debt_value_e7, 10_000_000_000);
    assert_eq!(h.health_factor_bps, 10_299);
    assert_eq!(h.collateral_price_e7, 1_287_478);

    // Healthy: liquidation is refused.
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &e7(100)),
        Err(Ok(Error::NotLiquidatable))
    ));

    // Second honest -20% step: price 1,287,478 -> 1,029,982. Now below the
    // 80% liquidation threshold (collateral $1,029.982 * 80% < $1,000 debt? no:
    // $823.9856 < $1,000 -> liquidatable).
    st.publish_all_e7(&st.xlm, 1_029_982, T0);
    let v = fw.sync_price(&st.xlm);
    assert_eq!(v.price_e7, 1_029_982);
    let h = fw.health(&user, &st.pool);
    assert!(h.liquidatable);
    assert_eq!(h.collateral_value_e7, 10_299_820_000);
    assert_eq!(h.debt_value_e7, 10_000_000_000);
    assert_eq!(h.health_factor_bps, 8_239);

    // Liquidator repays 500 USDC.
    let repay = e7(500);
    let repay_value = ceil_div(repay * USDC_PRICE_E7, ONE); // 5,000,000,000
    let seize_value = ceil_div(repay_value * 10_500, 10_000); // +5% bonus
    let exp_seize = seize_value * ONE / 1_029_982;
    assert_eq!(repay_value, 5_000_000_000);
    assert_eq!(seize_value, 5_250_000_000);

    let d = fw.liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &repay);
    // Events of this invocation.
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("liq_ok")
        ),
        1
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.pool,
            symbol_short!("pool"),
            symbol_short!("liquidate")
        ),
        1
    );
    assert!(d.accepted);
    assert_eq!(d.code, 0);
    assert_eq!(d.seize_amount, exp_seize);
    assert_eq!(d.collateral_value_e7, 10_299_820_000);
    assert_eq!(d.debt_value_e7, 10_000_000_000);
    assert_eq!(d.collateral_price_e7, 1_029_982);
    assert_eq!(d.sources_used, 3);

    // Balances and position.
    assert_eq!(st.bal(&st.usdc, &liq), liq_usdc_before - repay);
    assert_eq!(st.bal(&st.xlm, &liq), liq_xlm_before + exp_seize);
    let pos = st.pool().position(&user);
    assert_eq!(pos.debt, e7(500));
    assert_eq!(pos.collateral, e7(10_000) - exp_seize);
    assert_eq!(st.pool().total_debt(&st.usdc), e7(500));
    assert_eq!(st.pool().liquidity(&st.usdc), e7(2_000_000) - e7(500));
    // Pool solvency accounting: token balance == tracked liquidity + collateral.
    assert_eq!(st.bal(&st.xlm, &st.pool), pool_xlm_seed + pos.collateral);
    assert_eq!(st.bal(&st.usdc, &st.pool), st.pool().liquidity(&st.usdc));
    assert_eq!(fw.stats().accepted, 2); // borrow + liquidation

    // A second full-size liquidation would need more collateral than the
    // position still has (bonus makes seize > remaining collateral).
    let remaining = pos.collateral;
    assert!(exp_seize > remaining);
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &repay),
        Err(Ok(Error::SeizeExceedsCollateral))
    ));
    assert_eq!(st.pool().position(&user).debt, e7(500));
    assert_eq!(st.pool().position(&user).collateral, remaining);

    // A smaller repayment fits inside the remaining collateral.
    let repay2 = e7(250);
    let repay_value2 = ceil_div(repay2 * USDC_PRICE_E7, ONE); // 2,500,000,000
    let seize_value2 = ceil_div(repay_value2 * 10_500, 10_000); // 2,625,000,000
    let exp_seize2 = seize_value2 * ONE / 1_029_982;
    assert!(exp_seize2 <= remaining);
    let d = fw.liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &repay2);
    assert!(d.accepted);
    assert_eq!(d.seize_amount, exp_seize2);
    assert_eq!(
        st.bal(&st.xlm, &liq),
        liq_xlm_before + exp_seize + exp_seize2
    );
    let pos = st.pool().position(&user);
    assert_eq!(pos.debt, e7(250));
    assert_eq!(pos.collateral, remaining - exp_seize2);
    assert_eq!(st.pool().total_debt(&st.usdc), e7(250));
    assert_eq!(st.pool().liquidity(&st.usdc), e7(2_000_000) - e7(250));
    assert_eq!(st.bal(&st.xlm, &st.pool), pool_xlm_seed + pos.collateral);
    assert_eq!(st.bal(&st.usdc, &st.pool), st.pool().liquidity(&st.usdc));
    assert_eq!(st.bal(&st.usdc, &liq), liq_usdc_before - repay - repay2);
}

/// Brings `st` to the point where `user` holds 10,000 XLM collateral and
/// 1,000 USDC debt at the honest prices, with XLM last accepted at 1,609,348.
fn open_position(st: &Setup) {
    st.publish_honest_majors();
    st.fw().deposit(&st.user, &st.pool, &st.xlm, &e7(10_000));
    st.fw()
        .borrow(&st.user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000));
}

#[test]
fn liquidation_rejections_are_specific_and_side_effect_free() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    let liq = st.liquidator.clone();
    open_position(&st);

    let liq_usdc = st.bal(&st.usdc, &liq);
    let liq_xlm = st.bal(&st.xlm, &liq);
    let stats_before = fw.stats();

    // Zero repay amount.
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &0),
        Err(Ok(Error::ZeroAmount))
    ));
    // Repaying more than the debt.
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &(e7(1_000) + 1)),
        Err(Ok(Error::RepayExceedsDebt))
    ));
    // Wrong collateral asset.
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.usdc, &st.usdc, &e7(100)),
        Err(Ok(Error::PositionAssetMismatch))
    ));
    // Wrong borrow asset.
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.xlm, &st.xlm, &e7(100)),
        Err(Ok(Error::PositionAssetMismatch))
    ));
    // User with no position at all.
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &st.lp, &st.xlm, &st.usdc, &e7(100)),
        Err(Ok(Error::PositionAssetMismatch))
    ));
    // Healthy position.
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &e7(100)),
        Err(Ok(Error::NotLiquidatable))
    ));

    // Nothing moved and nothing was counted for the failed strict calls.
    assert_eq!(st.bal(&st.usdc, &liq), liq_usdc);
    assert_eq!(st.bal(&st.xlm, &liq), liq_xlm);
    assert_eq!(st.pool().position(&user).debt, e7(1_000));
    assert_eq!(st.pool().position(&user).collateral, e7(10_000));
    assert_eq!(fw.stats().accepted, stats_before.accepted);
    assert_eq!(fw.stats().rejected, stats_before.rejected);

    // Crash the price in two legal -20% steps.
    st.publish_all_e7(&st.xlm, 1_287_478, T0);
    fw.sync_price(&st.xlm);
    st.publish_all_e7(&st.xlm, 1_029_982, T0);
    fw.sync_price(&st.xlm);
    assert!(fw.health(&user, &st.pool).liquidatable);

    // Oracle outage: liquidation cannot proceed on unverifiable prices.
    st.reg().set_maintenance(&true);
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &e7(100)),
        Err(Ok(Error::OracleUnavailable))
    ));
    st.reg().set_maintenance(&false);

    // Stale prices also block liquidation.
    st.publish_all_e7(&st.xlm, 1_029_982, T0 - 61);
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &e7(100)),
        Err(Ok(Error::StaleObservation))
    ));
    st.publish_all_e7(&st.xlm, 1_029_982, T0);

    // A 50% liquidation bonus on the full $1,000 debt would require seizing
    // more collateral than the position owns: rejected, nothing moves.
    let mut p = collateral_policy();
    p.liquidation_bonus_bps = 5_000;
    fw.set_policy(&st.xlm, &p);
    assert!(matches!(
        fw.try_liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &e7(1_000)),
        Err(Ok(Error::SeizeExceedsCollateral))
    ));
    assert_eq!(st.bal(&st.usdc, &liq), liq_usdc);
    assert_eq!(st.bal(&st.xlm, &liq), liq_xlm);
    assert_eq!(st.pool().position(&user).debt, e7(1_000));
    assert_eq!(st.pool().position(&user).collateral, e7(10_000));

    // With a sane 5% bonus the same liquidation works.
    let mut p = collateral_policy();
    p.liquidation_bonus_bps = 500;
    fw.set_policy(&st.xlm, &p);
    let d = fw.liquidate(&liq, &st.pool, &user, &st.xlm, &st.usdc, &e7(100));
    assert!(d.accepted);
    let exp_seize = e7(100) * USDC_PRICE_E7 * 10_500 / (10_000 * 1_029_982);
    assert_eq!(d.seize_amount, exp_seize);
    assert_eq!(st.pool().position(&user).debt, e7(900));
    assert_eq!(fw.stats().accepted, stats_before.accepted + 1);
    assert_eq!(fw.stats().rejected, 0);
}

#[test]
fn withdraw_with_debt_keeps_position_above_liquidation_threshold() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    open_position(&st);
    let xlm_in_pool_before = st.bal(&st.xlm, &st.pool);
    let xlm_user_before = st.bal(&st.xlm, &user);
    assert_eq!(xlm_user_before, 0);

    // Debt value 10,000,000,000 e7; threshold 8,000 bps.
    // Need floor(remaining * 1,609,348 / 1e7) * 8000 >= 1e14
    //  => floor(remaining * 1,609,348 / 1e7) >= 12,500,000,000 e7.
    let price = XLM_PRICE_E7;
    let min_value = 12_500_000_000i128;
    let r_min = (min_value * ONE + price - 1) / price;
    // Verify the boundary really is the boundary at the unit level.
    assert_eq!((r_min * price) / ONE, min_value);
    assert_eq!(((r_min - 1) * price) / ONE, min_value - 1);

    // Withdrawing down to exactly r_min is allowed (>= threshold).
    let withdraw_ok = e7(10_000) - r_min;
    let d = fw.withdraw(&user, &st.pool, &st.xlm, &withdraw_ok);
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("withdraw")
        ),
        1
    );
    assert!(d.accepted);
    assert_eq!(d.code, 0);
    assert_eq!(d.collateral_value_e7, min_value);
    assert_eq!(d.debt_value_e7, 10_000_000_000);
    assert_eq!(d.collateral_price_e7, price);
    assert_eq!(d.sources_used, 3);
    assert_eq!(st.pool().position(&user).collateral, r_min);
    assert_eq!(st.bal(&st.xlm, &user), withdraw_ok);
    assert_eq!(st.bal(&st.xlm, &st.pool), xlm_in_pool_before - withdraw_ok);
    assert_eq!(st.pool().position(&user).debt, e7(1_000));

    // One raw unit more would drop below the threshold by one e7 unit.
    // (Borrowing anything more is also refused: the position is already at
    // the liquidation threshold and above the 70% LTV cap.)
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
    assert!(!d.accepted);
    assert_eq!(d.code, Error::InsufficientCollateral as u32);
    let stats_before = fw.stats();
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &1),
        Err(Ok(Error::InsufficientCollateral))
    ));
    assert_eq!(st.pool().position(&user).collateral, r_min);
    assert_eq!(st.bal(&st.xlm, &user), withdraw_ok);
    assert_eq!(fw.stats().accepted, stats_before.accepted);

    // Other rejection modes.
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &0),
        Err(Ok(Error::ZeroAmount))
    ));
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &(r_min + 1)),
        Err(Ok(Error::InsufficientCollateral))
    ));
    // USDC's policy disables using it as collateral.
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.usdc, &1),
        Err(Ok(Error::CollateralDisabled))
    ));
    // USTRY is collateral-enabled, but it is not this position's collateral.
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.ustry, &1),
        Err(Ok(Error::PositionAssetMismatch))
    ));
    // Withdrawing everything while debt exists is refused.
    let res = fw.try_withdraw(&user, &st.pool, &st.xlm, &r_min);
    assert!(
        matches!(res, Err(Ok(Error::InsufficientCollateral))),
        "unexpected: {res:?} r_min={r_min}"
    );
    assert_eq!(st.pool().position(&user).collateral, r_min);

    // Stale prices and oracle outage block a risk-relevant withdrawal.
    st.publish_all_e7(&st.xlm, price, T0 - 61);
    st.publish_all_e7(&st.usdc, USDC_PRICE_E7, T0 - 61);
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &1),
        Err(Ok(Error::StaleObservation))
    ));
    st.publish_honest_majors();
    st.reg().set_maintenance(&true);
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &1),
        Err(Ok(Error::OracleUnavailable))
    ));
    st.reg().set_maintenance(&false);

    // Fresh prices, but the position is already exactly at the threshold:
    // withdrawing even one raw unit is refused.
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &1),
        Err(Ok(Error::InsufficientCollateral))
    ));
    assert_eq!(st.pool().position(&user).collateral, r_min);

    // Add 1 XLM of collateral (10^7 raw): now a one-raw-unit withdrawal is
    // safe and succeeds.
    fw.deposit(&user, &st.pool, &st.xlm, &ONE);
    let before = fw.stats().accepted;
    let d = fw.withdraw(&user, &st.pool, &st.xlm, &1);
    // floor((r_min + 10^7 - 1) * price / 10^7) = min_value + 1,609,347
    assert_eq!(d.collateral_value_e7, min_value + 1_609_347);
    assert_eq!(fw.stats().accepted, before + 1);
    assert_eq!(st.pool().position(&user).collateral, r_min + ONE - 1);
}

#[test]
fn withdraw_with_debt_rejects_wrong_asset_and_empty_position() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    open_position(&st);

    // Withdrawing an asset that is not the position's collateral.
    let mut p = borrow_policy(DEBT_CAP_E7);
    p.collateral_enabled = true;
    p.max_ltv_bps = 7_000;
    p.liquidation_threshold_bps = 8_000;
    p.liquidation_bonus_bps = 500;
    p.borrow_enabled = false;
    fw.set_policy(&st.usdc, &p);
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.usdc, &1),
        Err(Ok(Error::PositionAssetMismatch))
    ));

    // A user with no position at all.
    assert!(matches!(
        fw.try_withdraw(&st.lp, &st.pool, &st.xlm, &1),
        Err(Ok(Error::PositionAssetMismatch))
    ));
}

#[test]
fn withdraw_without_debt_needs_no_oracle_in_any_batch_size() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    // No prices have ever been published.
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));

    let d = fw.withdraw(&user, &st.pool, &st.xlm, &e7(4_000));
    assert!(d.accepted);
    assert_eq!(d.collateral_value_e7, 0);
    assert_eq!(d.debt_value_e7, 0);
    assert_eq!(d.sources_used, 0);
    assert_eq!(st.bal(&st.xlm, &user), e7(4_000));

    let d = fw.withdraw(&user, &st.pool, &st.xlm, &e7(6_000));
    assert!(d.accepted);
    assert_eq!(st.bal(&st.xlm, &user), e7(10_000));
    assert_eq!(st.pool().position(&user).collateral, 0);
    assert_eq!(st.pool().position(&user).collateral_asset, None);
    assert!(!fw.price_state(&st.xlm).initialized);

    // Nothing left to withdraw.
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &1),
        Err(Ok(Error::PositionAssetMismatch))
    ));
    // More than deposited.
    fw.deposit(&user, &st.pool, &st.xlm, &e7(100));
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &(e7(100) + 1)),
        Err(Ok(Error::InsufficientCollateral))
    ));
}

#[test]
fn health_view_states_and_error_modes() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();

    // No position.
    assert!(matches!(
        fw.try_health(&user, &st.pool),
        Err(Ok(Error::PositionAssetMismatch))
    ));

    // Zero-debt position: no debt price needed, health factor saturated.
    st.publish_honest_majors();
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    let h = fw.health(&user, &st.pool);
    assert_eq!(
        h,
        Health {
            liquidatable: false,
            collateral_value_e7: 16_093_480_000,
            debt_value_e7: 0,
            health_factor_bps: u32::MAX,
            collateral_price_e7: XLM_PRICE_E7,
        }
    );
    // health is a pure view: it does not initialize price state or stats.
    assert!(!fw.price_state(&st.xlm).initialized);
    assert_eq!(fw.stats().accepted, 0);

    // Stale data.
    st.publish_all_e7(&st.xlm, XLM_PRICE_E7, T0 - 61);
    assert!(matches!(
        fw.try_health(&user, &st.pool),
        Err(Ok(Error::StaleObservation))
    ));
    // Registry down.
    st.publish_honest_majors();
    st.reg().set_maintenance(&true);
    assert!(matches!(
        fw.try_health(&user, &st.pool),
        Err(Ok(Error::OracleUnavailable))
    ));
    st.reg().set_maintenance(&false);

    // With debt: ratio before and after a price decline.
    fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000));
    let h = fw.health(&user, &st.pool);
    assert!(!h.liquidatable);
    assert_eq!(h.health_factor_bps, 12_874);

    // Underwater accounting: an isolated borrow at the boundary is healthy,
    // and the health view agrees with is_liquidatable at the threshold.
    st.publish_all_e7(&st.xlm, 1_287_478, T0);
    fw.sync_price(&st.xlm);
    let h = fw.health(&user, &st.pool);
    assert!(!h.liquidatable);
    assert_eq!(h.health_factor_bps, 10_299);
    st.publish_all_e7(&st.xlm, 1_029_982, T0);
    fw.sync_price(&st.xlm);
    let h = fw.health(&user, &st.pool);
    assert!(h.liquidatable);
    assert_eq!(h.health_factor_bps, 8_239);
}

#[test]
fn debt_free_direct_deposit_can_exit_without_collateral_policy() {
    let st = Setup::new();
    let before = st.bal(&st.usdc, &st.user);
    st.pool().deposit_collateral(&st.user, &st.usdc, &ONE);
    assert_eq!(st.pool().position(&st.user).debt, 0);
    assert!(
        st.fw()
            .withdraw(&st.user, &st.pool, &st.usdc, &ONE)
            .accepted
    );
    assert_eq!(st.bal(&st.usdc, &st.user), before);
    assert_eq!(st.pool().position(&st.user).collateral, 0);
    println!(
        "REVIEW_RECORD {}",
        serde_json::json!({
            "case": "debt_free_exit", "wallet_before_e7": before,
            "wallet_after_e7": st.bal(&st.usdc, &st.user),
            "collateral_after_e7": st.pool().position(&st.user).collateral,
            "debt_e7": st.pool().position(&st.user).debt
        })
    );
}
