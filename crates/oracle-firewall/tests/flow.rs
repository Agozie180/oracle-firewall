//! Integration tests: end-to-end flows through the real contracts in the
//! Soroban test environment (registry + firewall + protected pool + baseline).

mod common;

use common::*;
use lending_pool::PoolError;
use oracle_firewall::{DecisionStats, Error, PriceState, PriceView};
use oracle_registry::RegistryError;
use soroban_sdk::symbol_short;
use soroban_sdk::testutils::storage::{Instance as _, Persistent as _};
use soroban_sdk::testutils::Ledger as _;

#[test]
fn deployment_views_and_double_initialize() {
    let st = Setup::new();
    let fw = st.fw();
    assert_eq!(fw.admin(), st.admin);
    assert_eq!(fw.oracle(), st.registry);
    assert!(!fw.paused());
    assert_eq!(fw.policy(&st.xlm), Some(collateral_policy()));
    assert_eq!(fw.policy(&st.usdc), Some(borrow_policy(DEBT_CAP_E7)));
    assert_eq!(fw.policy(&st.ustry), Some(collateral_policy()));
    assert_eq!(
        fw.price_state(&st.xlm),
        PriceState {
            last_price_e7: 0,
            last_observed_at: 0,
            initialized: false
        }
    );
    assert_eq!(
        fw.stats(),
        DecisionStats {
            accepted: 0,
            rejected: 0,
            last_reject_code: 0,
            price_syncs: 0
        }
    );

    assert_eq!(st.pool().admin(), st.admin);
    assert_eq!(st.pool().guard(), st.firewall);
    assert_eq!(st.base().admin(), st.admin);
    assert_eq!(st.base().guard(), st.operator);

    // Registry wiring
    assert_eq!(st.reg().admin(), st.admin);
    assert!(!st.reg().is_maintenance());
    assert_eq!(st.reg().source_ids().len(), 3);
    for i in 0..3 {
        assert_eq!(
            st.reg().publisher(&((i + 1) as u32)),
            Some(st.publisher[i].clone())
        );
    }

    // No contract can be initialized twice.
    assert!(matches!(
        fw.try_initialize(&st.admin, &st.registry),
        Err(Ok(Error::AlreadyInitialized))
    ));
    assert!(matches!(
        st.pool().try_initialize(&st.admin, &st.firewall),
        Err(Ok(PoolError::AlreadyInitialized))
    ));
    assert!(matches!(
        st.base().try_initialize(&st.admin, &st.firewall),
        Err(Ok(PoolError::AlreadyInitialized))
    ));
    assert!(matches!(
        st.reg().try_initialize(&st.admin),
        Err(Ok(RegistryError::AlreadyInitialized))
    ));
}

#[test]
fn valid_deposit_borrow_repay_withdraw_flow() {
    let st = Setup::new();
    st.publish_honest_majors();
    let fw = st.fw();
    let user = st.user.clone();

    let xlm_before = st.bal(&st.xlm, &user);
    let usdc_before = st.bal(&st.usdc, &user);
    let pool_xlm_before = st.bal(&st.xlm, &st.pool);
    let pool_usdc_before = st.bal(&st.usdc, &st.pool);
    assert_eq!(xlm_before, e7(10_000));
    assert_eq!(usdc_before, e7(10_000));

    // 1. Deposit 10,000 XLM through the firewall.
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    assert_eq!(st.bal(&st.xlm, &user), 0);
    assert_eq!(st.bal(&st.xlm, &st.pool), pool_xlm_before + e7(10_000));
    let pos = st.pool().position(&user);
    assert_eq!(pos.collateral_asset, Some(st.xlm.clone()));
    assert_eq!(pos.collateral, e7(10_000));
    assert_eq!(pos.borrow_asset, None);
    assert_eq!(pos.debt, 0);

    // 2. Borrow 1,000 USDC against it.
    let d = fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000));
    assert!(d.accepted);
    assert_eq!(d.code, 0);
    // 10,000 XLM * $0.1609348 = $1,609.348 -> 16,093,480,000 e7
    assert_eq!(d.collateral_value_e7, 16_093_480_000);
    // 1,000 USDC = 10,000,000,000 e7
    assert_eq!(d.debt_value_e7, 10_000_000_000);
    assert_eq!(d.collateral_price_e7, XLM_PRICE_E7);
    assert_eq!(d.sources_used, 3);
    assert_eq!(d.seize_amount, 0);

    // Events of this invocation only (the test env exposes the events of the
    // last top-level invocation; nested pool events are included).
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("accepted")
        ),
        1
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.pool,
            symbol_short!("pool"),
            symbol_short!("borrow")
        ),
        1
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("rejected")
        ),
        0
    );

    assert_eq!(st.bal(&st.usdc, &user), usdc_before + e7(1_000));
    assert_eq!(st.bal(&st.usdc, &st.pool), pool_usdc_before - e7(1_000));
    assert_eq!(st.pool().total_debt(&st.usdc), e7(1_000));
    let pos = st.pool().position(&user);
    assert_eq!(pos.debt, e7(1_000));
    assert_eq!(pos.borrow_asset, Some(st.usdc.clone()));
    assert_eq!(st.pool().liquidity(&st.usdc), e7(2_000_000) - e7(1_000));

    assert_eq!(
        fw.price_state(&st.xlm),
        PriceState {
            last_price_e7: XLM_PRICE_E7,
            last_observed_at: T0,
            initialized: true
        }
    );
    assert_eq!(
        fw.price_state(&st.usdc),
        PriceState {
            last_price_e7: USDC_PRICE_E7,
            last_observed_at: T0,
            initialized: true
        }
    );
    assert_eq!(fw.stats().accepted, 1);
    assert_eq!(fw.stats().rejected, 0);

    // 3. Repay directly to the pool. Overpayment is capped at the debt.
    let paid = st.pool().repay(&user, &st.usdc, &e7(1_500));
    assert_eq!(paid, e7(1_000));
    assert_eq!(st.pool().position(&user).debt, 0);
    assert_eq!(st.pool().position(&user).borrow_asset, None);
    assert_eq!(st.pool().total_debt(&st.usdc), 0);
    assert_eq!(st.bal(&st.usdc, &user), usdc_before);
    assert_eq!(st.bal(&st.usdc, &st.pool), pool_usdc_before);

    // 4. Withdraw all collateral with zero debt, even while the oracle is in
    // maintenance: a risk-free exit needs no price.
    st.reg().set_maintenance(&true);
    let d = fw.withdraw(&user, &st.pool, &st.xlm, &e7(10_000));
    assert!(d.accepted);
    assert_eq!(d.code, 0);
    assert_eq!(d.collateral_value_e7, 0);
    assert_eq!(d.debt_value_e7, 0);
    assert_eq!(d.sources_used, 0);
    assert_eq!(d.seize_amount, 0);
    st.reg().set_maintenance(&false);

    assert_eq!(st.bal(&st.xlm, &user), xlm_before);
    assert_eq!(st.bal(&st.xlm, &st.pool), pool_xlm_before);
    let pos = st.pool().position(&user);
    assert_eq!(pos.collateral, 0);
    assert_eq!(pos.collateral_asset, None);
    assert_eq!(st.pool().liquidity(&st.xlm), e7(2_000_000));
    assert_eq!(st.pool().provider_deposit(&st.lp, &st.xlm), e7(2_000_000));
    assert_eq!(fw.stats().accepted, 2);
    assert_eq!(fw.stats().rejected, 0);
}

#[test]
fn borrow_with_inline_collateral_deposit_moves_both_assets() {
    let st = Setup::new();
    st.publish_honest_majors();
    let fw = st.fw();
    let user = st.user.clone();
    let xlm_before = st.bal(&st.xlm, &user);
    let usdc_before = st.bal(&st.usdc, &user);

    // 5,000 XLM collateral is supplied in the same call as the borrow.
    let d = fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &e7(5_000), &e7(500));
    assert!(d.accepted);
    // Events are exposed per top-level invocation; inspect before calling
    // anything else.
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("accepted")
        ),
        1
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.pool,
            symbol_short!("pool"),
            symbol_short!("borrow")
        ),
        1
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.pool,
            symbol_short!("pool"),
            symbol_short!("dep_coll")
        ),
        1
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("rejected")
        ),
        0
    );
    assert_eq!(d.collateral_value_e7, 8_046_740_000); // 5,000 XLM * 0.1609348
    assert_eq!(d.debt_value_e7, 5_000_000_000); // 500 USDC

    assert_eq!(st.bal(&st.xlm, &user), xlm_before - e7(5_000));
    assert_eq!(st.bal(&st.usdc, &user), usdc_before + e7(500));
    let pos = st.pool().position(&user);
    assert_eq!(pos.collateral, e7(5_000));
    assert_eq!(pos.debt, e7(500));
}

#[test]
fn borrow_checked_records_rejection_without_moving_funds_and_then_accepts() {
    let st = Setup::new();
    st.publish_honest_majors();
    let fw = st.fw();
    let user = st.user.clone();

    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    let usdc_before = st.bal(&st.usdc, &user);
    let pool_usdc_before = st.bal(&st.usdc, &st.pool);

    // Capacity is $1,609.348 * 70% = $1,126.5436, so $2,000 is over LTV.
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(2_000));
    // Events of this invocation: exactly one rejected event carrying code 15,
    // no accepted event, and no pool borrow event.
    let rc = rejected_codes(&st.env, &st.firewall);
    assert_eq!(rc.len(), 1);
    assert_eq!(rc.get(0), Some(15));
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("rejected")
        ),
        1
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("accepted")
        ),
        0
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.pool,
            symbol_short!("pool"),
            symbol_short!("borrow")
        ),
        0
    );
    assert!(!d.accepted);
    assert_eq!(d.code, Error::InsufficientCollateral as u32);
    assert_eq!(d.code, 15);
    assert_eq!(d.collateral_value_e7, 0);
    assert_eq!(d.debt_value_e7, 0);
    assert_eq!(d.collateral_price_e7, 0);
    assert_eq!(d.sources_used, 0);
    assert_eq!(d.seize_amount, 0);

    // The rejection is attested on chain, but nothing else changed.
    assert_eq!(
        fw.stats(),
        DecisionStats {
            accepted: 0,
            rejected: 1,
            last_reject_code: 15,
            price_syncs: 0
        }
    );

    assert_eq!(st.bal(&st.usdc, &user), usdc_before);
    assert_eq!(st.bal(&st.usdc, &st.pool), pool_usdc_before);
    assert_eq!(st.pool().position(&user).debt, 0);
    assert_eq!(st.pool().total_debt(&st.usdc), 0);
    // A rejected borrow does not initialize or move price state either.
    assert!(!fw.price_state(&st.xlm).initialized);
    assert!(!fw.price_state(&st.usdc).initialized);

    // The strict entry point returns an error for the same request and does
    // not touch the rejection counters (it reverts).
    let res = fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(2_000));
    assert!(matches!(res, Err(Ok(Error::InsufficientCollateral))));
    assert_eq!(fw.stats().rejected, 1);
    assert_eq!(fw.stats().accepted, 0);
    assert_eq!(st.bal(&st.usdc, &user), usdc_before);
    assert_eq!(st.pool().total_debt(&st.usdc), 0);

    // A request within capacity is accepted and only now updates price state.
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000));
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("accepted")
        ),
        1
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("rejected")
        ),
        0
    );
    assert!(d.accepted);
    assert_eq!(d.code, 0);
    assert_eq!(d.collateral_value_e7, 16_093_480_000);
    assert_eq!(d.debt_value_e7, 10_000_000_000);
    assert_eq!(fw.stats().accepted, 1);
    assert_eq!(fw.stats().rejected, 1);
    assert_eq!(fw.stats().last_reject_code, 0);
    assert!(fw.price_state(&st.xlm).initialized);
    assert_eq!(fw.price_state(&st.xlm).last_price_e7, XLM_PRICE_E7);
    assert_eq!(st.bal(&st.usdc, &user), usdc_before + e7(1_000));
    assert_eq!(st.pool().position(&user).debt, e7(1_000));

    // Existing debt counts against capacity: $3,000 total is over LTV again.
    let balances = (st.bal(&st.usdc, &user), st.bal(&st.usdc, &st.pool));
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(2_000));
    assert_eq!(rejected_codes(&st.env, &st.firewall).get(0), Some(15));
    assert!(!d.accepted);
    assert_eq!(d.code, Error::InsufficientCollateral as u32);
    assert_eq!(fw.stats().rejected, 2);
    assert_eq!(fw.stats().last_reject_code, 15);
    assert_eq!(
        (st.bal(&st.usdc, &user), st.bal(&st.usdc, &st.pool)),
        balances
    );
    assert_eq!(st.pool().position(&user).debt, e7(1_000));
}

#[test]
fn pause_blocks_risk_operations_and_is_attested_by_borrow_checked() {
    let st = Setup::new();
    st.publish_honest_majors();
    let fw = st.fw();
    let user = st.user.clone();

    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    fw.set_paused(&true);
    assert!(fw.paused());

    assert!(matches!(
        fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000)),
        Err(Ok(Error::Paused))
    ));
    let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000));
    assert_eq!(rejected_codes(&st.env, &st.firewall).get(0), Some(107));
    assert!(!d.accepted);
    assert_eq!(d.code, Error::Paused as u32);
    assert_eq!(d.code, 107);
    assert_eq!(fw.stats().rejected, 1);
    assert_eq!(fw.stats().last_reject_code, 107);

    assert!(matches!(
        fw.try_deposit(&user, &st.pool, &st.xlm, &e7(1)),
        Err(Ok(Error::Paused))
    ));
    assert!(matches!(
        fw.try_withdraw(&user, &st.pool, &st.xlm, &e7(1)),
        Err(Ok(Error::Paused))
    ));
    assert!(matches!(
        fw.try_liquidate(&st.liquidator, &st.pool, &user, &st.xlm, &st.usdc, &e7(1)),
        Err(Ok(Error::Paused))
    ));
    assert!(matches!(fw.try_sync_price(&st.xlm), Err(Ok(Error::Paused))));
    // quote is read-only and reports the pause too.
    assert!(matches!(
        fw.try_quote_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000)),
        Err(Ok(Error::Paused))
    ));
    assert_eq!(st.pool().position(&user).debt, 0);

    // Unpause: the same operations succeed.
    fw.set_paused(&false);
    let d = fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000));
    assert!(d.accepted);
    assert_eq!(fw.stats().accepted, 1);
    assert_eq!(fw.stats().rejected, 1);
}

#[test]
fn sync_price_rules_boundaries_and_stats() {
    let st = Setup::new();
    let fw = st.fw();

    // Configured asset without any published observation.
    assert!(matches!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::NoObservations))
    ));
    // Asset with no policy at all.
    let unknown = st
        .env
        .register_stellar_asset_contract_v2(st.admin.clone())
        .address();
    assert!(matches!(
        fw.try_sync_price(&unknown),
        Err(Ok(Error::UnsupportedAsset))
    ));

    // First accepted price has no circuit breaker.
    st.publish_all_e7(&st.xlm, 1_600_000, T0);
    let v = fw.sync_price(&st.xlm);
    assert_eq!(
        v,
        PriceView {
            asset: st.xlm.clone(),
            price_e7: 1_600_000,
            min_e7: 1_600_000,
            max_e7: 1_600_000,
            sources_used: 3,
            observed_at: T0
        }
    );
    assert_eq!(
        fw.price_state(&st.xlm),
        PriceState {
            last_price_e7: 1_600_000,
            last_observed_at: T0,
            initialized: true
        }
    );
    assert_eq!(fw.stats().price_syncs, 1);

    // Exactly +2500 bps is allowed.
    st.publish_all_e7(&st.xlm, 2_000_000, T0);
    let v = fw.sync_price(&st.xlm);
    assert_eq!(v.price_e7, 2_000_000);
    assert_eq!(fw.stats().price_syncs, 2);

    // One unit beyond the 25% band is rejected and leaves state untouched.
    st.publish_all_e7(&st.xlm, 2_500_001, T0);
    assert!(matches!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::CircuitBreaker))
    ));
    assert_eq!(fw.price_state(&st.xlm).last_price_e7, 2_000_000);
    assert_eq!(fw.stats().price_syncs, 2);

    // Exactly -2500 bps is allowed.
    st.publish_all_e7(&st.xlm, 1_500_000, T0);
    let v = fw.sync_price(&st.xlm);
    // Events of this invocation: one price-sync event.
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("pricesync")
        ),
        1
    );
    assert_eq!(
        count_topic(
            &st.env,
            &st.firewall,
            symbol_short!("fw"),
            symbol_short!("accepted")
        ),
        0
    );
    assert_eq!(v.price_e7, 1_500_000);
    assert_eq!(fw.stats().price_syncs, 3);

    // One unit beyond the downside band is rejected.
    st.publish_all_e7(&st.xlm, 1_124_999, T0);
    assert!(matches!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::CircuitBreaker))
    ));
    assert_eq!(fw.price_state(&st.xlm).last_price_e7, 1_500_000);

    // Stale snapshot.
    let old = [1_500_000i128; 3];
    st.publish_quotes(&st.xlm, old, T0 - 61, DEPTH);
    assert!(matches!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::StaleObservation))
    ));
    assert_eq!(fw.price_state(&st.xlm).last_price_e7, 1_500_000);

    // Conflicting snapshot.
    st.publish_quotes(&st.xlm, [1_500_000, 1_500_000, 1_600_000], T0, DEPTH);
    assert!(matches!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::ConflictingSources))
    ));
    assert_eq!(fw.price_state(&st.xlm).last_price_e7, 1_500_000);
    assert_eq!(fw.stats().price_syncs, 3);

    // Paused.
    fw.set_paused(&true);
    st.publish_all_e7(&st.xlm, 1_500_000, T0);
    assert!(matches!(fw.try_sync_price(&st.xlm), Err(Ok(Error::Paused))));
    assert_eq!(fw.price_state(&st.xlm).last_price_e7, 1_500_000);
    assert_eq!(fw.stats().price_syncs, 3);
    assert_eq!(fw.stats().last_reject_code, 0);
    fw.set_paused(&false);
}

#[test]
fn storage_ttl_is_extended_by_operations() {
    let st = Setup::new();
    let user = st.user.clone();

    let extend_to: u32 = 17_280 * 60;
    let below = extend_to - 10_000;

    let fw_ttl = st
        .env
        .as_contract(&st.firewall, || st.env.storage().instance().get_ttl());
    assert_eq!(fw_ttl, extend_to);
    let reg_ttl = st
        .env
        .as_contract(&st.registry, || st.env.storage().instance().get_ttl());
    assert_eq!(reg_ttl, extend_to);

    // Persistent entries written at setup have the bumped TTL too.
    let pool_persistent = st
        .env
        .as_contract(&st.pool, || st.env.storage().persistent().all());
    assert!(pool_persistent.len() >= 4);
    for (k, _) in pool_persistent.iter() {
        let ttl = st
            .env
            .as_contract(&st.pool, || st.env.storage().persistent().get_ttl(&k));
        assert_eq!(ttl, extend_to);
    }

    // Advance 1,000,000 ledgers (~58 days at 5 s). Entries are still alive but
    // below the renewal threshold.
    let seq = st.env.ledger().sequence();
    st.env.ledger().with_mut(|l| {
        l.sequence_number = seq + 1_000_000;
        l.timestamp = T0 + 1_000_000 * 5;
    });
    let remaining = st
        .env
        .as_contract(&st.firewall, || st.env.storage().instance().get_ttl());
    assert_eq!(remaining, extend_to - 1_000_000);
    assert!(remaining < below);

    // Any guarded deposit touches the firewall + pool entries and renews them.
    st.fw().deposit(&user, &st.pool, &st.xlm, &e7(1_000));
    let renewed = st
        .env
        .as_contract(&st.firewall, || st.env.storage().instance().get_ttl());
    assert_eq!(renewed, extend_to);
    let renewed_pool = st
        .env
        .as_contract(&st.pool, || st.env.storage().instance().get_ttl());
    assert_eq!(renewed_pool, extend_to);
    let position_ttl = st.env.as_contract(&st.pool, || {
        let all = st.env.storage().persistent().all();
        let mut max_ttl = 0u32;
        for (k, _) in all.iter() {
            let t = st.env.storage().persistent().get_ttl(&k);
            if t > max_ttl {
                max_ttl = t;
            }
        }
        max_ttl
    });
    assert_eq!(position_ttl, extend_to);

    // Untouched entries (e.g. registry) were not magically extended by the
    // pool call; they remain valid until their own next interaction.
    let reg_remaining = st
        .env
        .as_contract(&st.registry, || st.env.storage().instance().get_ttl());
    assert_eq!(reg_remaining, remaining);
    // The registry remains usable at this ledger.
    assert!(st.reg().source_ids().len() == 3);
}

#[test]
fn health_view_reports_ratios_and_matches_borrow_math() {
    let st = Setup::new();
    st.publish_honest_majors();
    let fw = st.fw();
    let user = st.user.clone();

    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1_000));

    let h = fw.health(&user, &st.pool);
    assert!(!h.liquidatable);
    assert_eq!(h.collateral_value_e7, 16_093_480_000);
    assert_eq!(h.debt_value_e7, 10_000_000_000);
    assert_eq!(h.collateral_price_e7, XLM_PRICE_E7);
    // health factor = coll_value * 8000 / debt_value = 12,874.784 -> 12,874
    assert_eq!(h.health_factor_bps, 12_874);
}
