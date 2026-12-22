//! Authorization tests. The harness starts with all authorizations mocked so
//! that multi-contract setup is easy; each test then calls
//! `env.set_auths(&[])` to switch the host to *enforcing* mode with no
//! authorizations supplied. Every `require_auth` in that state must fail, and
//! state must remain unchanged.

mod common;

use common::*;
use oracle_firewall::Error;
use oracle_registry::RegistryError;
use soroban_sdk::testutils::Address as _;
use soroban_sdk::Address;

/// Re-enables permissive mocking for the rest of a test (positive control).
fn allow_all(st: &Setup) {
    st.env.mock_all_auths();
}

#[test]
fn admin_only_functions_require_the_admin_signature() {
    let st = Setup::new();
    let fw = st.fw();
    st.env.set_auths(&[]); // enforcing, zero authorizations

    // Firewall admin functions.
    let res = fw.try_set_policy(&st.xlm, &borrow_policy(DEBT_CAP_E7));
    assert!(
        matches!(res, Err(Err(_))),
        "set_policy without admin: {res:?}"
    );
    let rogue = Address::generate(&st.env);
    let res = fw.try_set_oracle(&rogue);
    assert!(
        matches!(res, Err(Err(_))),
        "set_oracle without admin: {res:?}"
    );
    let res = fw.try_set_paused(&true);
    assert!(
        matches!(res, Err(Err(_))),
        "set_paused without admin: {res:?}"
    );

    // Registry admin functions.
    let res = st.reg().try_register_source(&4, &st.attacker);
    assert!(
        matches!(res, Err(Err(_))),
        "register_source without admin: {res:?}"
    );
    let res = st.reg().try_set_maintenance(&true);
    assert!(
        matches!(res, Err(Err(_))),
        "set_maintenance without admin: {res:?}"
    );

    // Pool admin functions (both pools).
    let res = st.pool().try_set_guard(&st.attacker);
    assert!(
        matches!(res, Err(Err(_))),
        "protected set_guard without admin: {res:?}"
    );
    let res = st.base().try_set_guard(&st.attacker);
    assert!(
        matches!(res, Err(Err(_))),
        "baseline set_guard without admin: {res:?}"
    );

    // Nothing changed.
    assert_eq!(fw.policy(&st.xlm), Some(collateral_policy()));
    assert_eq!(fw.policy(&st.usdc), Some(borrow_policy(DEBT_CAP_E7)));
    assert_eq!(fw.oracle(), st.registry);
    assert!(!fw.paused());
    assert_eq!(st.reg().admin(), st.admin);
    assert_eq!(st.reg().source_ids().len(), 3);
    assert!(!st.reg().is_maintenance());
    assert_eq!(st.pool().admin(), st.admin);
    assert_eq!(st.pool().guard(), st.firewall);
    assert_eq!(st.base().guard(), st.operator);

    // Positive control: with authorizations available the same calls succeed.
    allow_all(&st);
    fw.set_paused(&true);
    assert!(fw.paused());
    fw.set_paused(&false);
    fw.set_oracle(&st.registry);
    st.reg().set_maintenance(&true);
    assert!(st.reg().is_maintenance());
    st.reg().set_maintenance(&false);
    st.reg().register_source(&4, &st.liquidator);
    assert_eq!(st.reg().publisher(&4), Some(st.liquidator.clone()));
    fw.set_policy(&st.xlm, &collateral_policy());
}

#[test]
fn user_funds_and_positions_require_owner_authorization() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    let attacker = st.attacker.clone();

    // Open a real position while authorizations are mocked.
    st.publish_honest_majors();
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    let user_xlm = st.bal(&st.xlm, &user);
    let user_usdc = st.bal(&st.usdc, &user);
    let pool_xlm = st.bal(&st.xlm, &st.pool);
    let pool_usdc = st.bal(&st.usdc, &st.pool);
    assert_eq!(user_xlm, 0);
    assert_eq!(user_usdc, e7(10_100));
    assert_eq!(st.pool().position(&user).debt, e7(100));

    // Enforce authorizations: every state-changing entry needs the owner.
    st.env.set_auths(&[]);

    let res = fw.try_deposit(&user, &st.pool, &st.xlm, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "deposit without user auth: {res:?}"
    );
    let res = fw.try_withdraw(&user, &st.pool, &st.xlm, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "withdraw without user auth: {res:?}"
    );
    let res = fw.try_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "borrow without user auth: {res:?}"
    );
    // borrow_checked also requires user auth; this is a structural failure
    // (host auth error), not a policy rejection, so counters stay untouched.
    let res = fw.try_borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "borrow_checked without user auth: {res:?}"
    );
    let res = st.pool().try_repay(&user, &st.usdc, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "repay without user auth: {res:?}"
    );
    let res = fw.try_liquidate(&st.liquidator, &st.pool, &user, &st.xlm, &st.usdc, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "liquidate without liquidator auth: {res:?}"
    );

    // A third party cannot borrow against the victim's collateral either.
    let res = fw.try_borrow(&attacker, &st.pool, &st.xlm, &st.usdc, &e7(1_000), &e7(10));
    assert!(matches!(res, Err(Err(_))), "attacker borrow: {res:?}");
    let res = fw.try_withdraw(&attacker, &st.pool, &st.xlm, &e7(1));
    assert!(matches!(res, Err(Err(_))), "attacker withdraw: {res:?}");

    // No balance, position, or counter changed.
    assert_eq!(st.bal(&st.xlm, &user), user_xlm);
    assert_eq!(st.bal(&st.usdc, &user), user_usdc);
    assert_eq!(st.bal(&st.xlm, &st.pool), pool_xlm);
    assert_eq!(st.bal(&st.usdc, &st.pool), pool_usdc);
    assert_eq!(st.bal(&st.xlm, &attacker), e7(100));
    assert_eq!(st.pool().position(&user).collateral, e7(10_000));
    assert_eq!(st.pool().position(&user).debt, e7(100));
    assert_eq!(st.pool().position(&attacker).collateral, 0);
    assert_eq!(st.pool().total_debt(&st.usdc), e7(100));
    let stats = fw.stats();
    assert_eq!(
        (stats.accepted, stats.rejected, stats.price_syncs),
        (1, 0, 0)
    );

    // Read-only views need no authorization.
    let h = fw.health(&user, &st.pool);
    assert!(!h.liquidatable);
    assert_eq!(h.debt_value_e7, 1_000_000_000); // 100 USDC
    let q = fw.quote_borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
    assert!(q.accepted);

    // `sync_price` is intentionally permissionless: anyone may refresh the
    // firewall's cached price from the registry (it only enforces the same
    // aggregation and circuit-breaker rules).
    let v = fw.sync_price(&st.xlm);
    assert_eq!(v.price_e7, XLM_PRICE_E7);
    assert_eq!(fw.stats().price_syncs, 1);
    assert!(matches!(
        fw.try_sync_price(&st.ustry),
        Err(Ok(Error::NoObservations))
    ));

    // Positive control: restore mocking and the owner can operate again.
    allow_all(&st);
    let d = fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
    assert!(d.accepted);
    assert_eq!(st.bal(&st.usdc, &user), user_usdc + e7(1));
}

#[test]
fn publishers_can_only_write_their_own_source_and_need_auth() {
    let st = Setup::new();
    let reg = st.reg();
    let p1 = st.publisher[0].clone();
    let p2 = st.publisher[1].clone();

    // With authorizations mocked, publisher 1 still cannot write source 2
    // because the registry checks the stored publisher of the source id.
    let res = reg.try_publish(&p1, &2, &st.xlm, &XLM_PRICE_E7, &7, &T0, &DEPTH);
    assert!(
        matches!(res, Err(Ok(RegistryError::NotPublisher))),
        "{res:?}"
    );
    // Unregistered source ids are refused.
    let res = reg.try_publish(&p1, &0, &st.xlm, &XLM_PRICE_E7, &7, &T0, &DEPTH);
    assert!(
        matches!(res, Err(Ok(RegistryError::SourceNotRegistered))),
        "{res:?}"
    );
    let res = reg.try_publish(&p1, &9, &st.xlm, &XLM_PRICE_E7, &7, &T0, &DEPTH);
    assert!(
        matches!(res, Err(Ok(RegistryError::SourceNotRegistered))),
        "{res:?}"
    );
    assert_eq!(reg.last_observation(&st.xlm, &2), None);
    assert_eq!(reg.last_observation(&st.xlm, &1), None);

    // Enforce authorizations: no publisher can publish at all without auth.
    st.env.set_auths(&[]);
    let res = reg.try_publish(&p1, &1, &st.xlm, &XLM_PRICE_E7, &7, &T0, &DEPTH);
    assert!(matches!(res, Err(Err(_))), "publish without auth: {res:?}");
    let res = reg.try_publish(&p2, &2, &st.xlm, &XLM_PRICE_E7, &7, &T0, &DEPTH);
    assert!(matches!(res, Err(Err(_))), "publish without auth: {res:?}");
    assert_eq!(reg.last_observation(&st.xlm, &1), None);
    assert_eq!(reg.last_observation(&st.xlm, &2), None);

    // Positive control: with auth available, each publisher can publish its
    // own source, and only its own source.
    allow_all(&st);
    reg.publish(&p1, &1, &st.xlm, &XLM_PRICE_E7, &7, &T0, &DEPTH);
    reg.publish(&p2, &2, &st.xlm, &XLM_PRICE_E7, &7, &T0, &DEPTH);
    assert!(reg.last_observation(&st.xlm, &1).is_some());
    assert!(reg.last_observation(&st.xlm, &2).is_some());
    assert_eq!(reg.last_observation(&st.xlm, &3), None);
    let snap = reg.get_snapshot(&st.xlm);
    assert_eq!(snap.observations.len(), 2);
}

#[test]
fn direct_pool_guard_functions_cannot_be_called_without_guard_authorization() {
    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();
    let attacker = st.attacker.clone();

    // Real position via the firewall while auth is mocked.
    st.publish_honest_majors();
    fw.deposit(&user, &st.pool, &st.xlm, &e7(10_000));
    fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(100));
    // Seed the baseline pool position for contrast.
    st.mint(&st.xlm, &user, e7(1_000));
    st.base().deposit_collateral(&user, &st.xlm, &e7(1_000));

    let pool_xlm = st.bal(&st.xlm, &st.pool);
    let pool_usdc = st.bal(&st.usdc, &st.pool);

    st.env.set_auths(&[]);

    // Guard-only pool entry points on the protected pool: guard is the
    // firewall contract, so no external account can authorize them directly.
    let res = st.pool().try_borrow(&user, &st.xlm, &st.usdc, &e7(1_000));
    assert!(matches!(res, Err(Err(_))), "direct pool.borrow: {res:?}");
    let res = st.pool().try_withdraw_collateral(&user, &st.xlm, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "direct pool.withdraw_collateral: {res:?}"
    );
    let res = st
        .pool()
        .try_liquidate(&st.liquidator, &user, &st.usdc, &e7(1), &st.xlm, &1);
    assert!(matches!(res, Err(Err(_))), "direct pool.liquidate: {res:?}");
    // The baseline pool's guard is an EOA (`operator`); direct calls still
    // need that address's authorization.
    let res = st.base().try_borrow(&user, &st.xlm, &st.usdc, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "direct baseline borrow: {res:?}"
    );

    // Non-guard pool entry points still require their own user's signature.
    let res = st.pool().try_deposit_collateral(&attacker, &st.xlm, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "deposit_collateral without auth: {res:?}"
    );
    let res = st.pool().try_repay(&user, &st.usdc, &e7(1));
    assert!(matches!(res, Err(Err(_))), "repay without auth: {res:?}");
    let res = st.pool().try_add_liquidity(&st.lp, &st.usdc, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "add_liquidity without auth: {res:?}"
    );
    let res = st.pool().try_remove_liquidity(&st.lp, &st.usdc, &e7(1));
    assert!(
        matches!(res, Err(Err(_))),
        "remove_liquidity without auth: {res:?}"
    );

    // Accounting unchanged everywhere.
    let pos = st.pool().position(&user);
    assert_eq!(pos.collateral, e7(10_000));
    assert_eq!(pos.debt, e7(100));
    assert_eq!(st.bal(&st.xlm, &st.pool), pool_xlm);
    assert_eq!(st.bal(&st.usdc, &st.pool), pool_usdc);
    assert_eq!(st.pool().liquidity(&st.usdc), e7(2_000_000) - e7(100));
    assert_eq!(st.pool().total_debt(&st.usdc), e7(100));
    assert_eq!(st.base().position(&user).debt, 0);
    assert_eq!(st.base().position(&attacker).collateral, 0);

    // Views are permissionless.
    assert_eq!(st.pool().position(&user).collateral, e7(10_000));
    assert_eq!(st.pool().guard(), st.firewall);
    assert_eq!(st.pool().pool_balance(&st.usdc), pool_usdc);

    // Positive control: the firewall can still drive the pool (it is the
    // guard and its own invocation authorizes the sub-call), and with mocking
    // the admin can rotate a guard.
    allow_all(&st);
    let d = fw.borrow(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
    assert!(d.accepted);
    let fresh = Address::generate(&st.env);
    st.pool().set_guard(&fresh);
    assert_eq!(st.pool().guard(), fresh);
    st.pool().set_guard(&st.firewall);
    assert_eq!(st.pool().guard(), st.firewall);
}
