mod common;
use common::*;
use oracle_firewall::Error;
use soroban_sdk::{testutils::MockAuth, testutils::MockAuthInvoke, IntoVal};

#[test]
fn independent_reference_bounds_first_price_and_cumulative_moves() {
    let st = Setup::new();
    let fw = st.fw();
    let now = st.now();
    fw.enable_review(&st.liquidator);
    st.publish_all_e7(&st.xlm, e7(200), now);
    assert_eq!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::ReferenceUnavailable))
    );
    fw.set_reference(&st.xlm, &e7(100), &(now + 10));
    assert_eq!(fw.try_sync_price(&st.xlm), Err(Ok(Error::CircuitBreaker)));
    assert!(!fw.price_state(&st.xlm).initialized);
    for (i, price) in [100, 120, 125, 126].into_iter().enumerate() {
        let ts = now + i as u64 + 1;
        st.set_time(ts);
        st.publish_all_e7(&st.xlm, e7(price), ts);
        if price <= 125 {
            assert_eq!(fw.sync_price(&st.xlm).price_e7, e7(price));
        } else {
            assert_eq!(fw.try_sync_price(&st.xlm), Err(Ok(Error::CircuitBreaker)));
        }
    }
    assert_eq!(fw.price_state(&st.xlm).last_price_e7, e7(125));
    st.set_time(now + 10);
    assert_eq!(
        fw.try_sync_price(&st.xlm),
        Err(Ok(Error::ReferenceUnavailable))
    );
}

#[test]
fn admin_alone_cannot_rotate_guard_or_oracle_after_enrollment() {
    let st = Setup::new();
    let fw = st.fw();
    let pool = st.pool();
    assert_eq!(
        fw.try_enable_review(&st.admin),
        Err(Ok(Error::InvalidConfig))
    );
    fw.enable_review(&st.liquidator);
    pool.enable_review(&st.liquidator);
    assert!(fw.try_enable_review(&st.attacker).is_err());
    assert!(pool.try_enable_review(&st.attacker).is_err());
    let original = fw.oracle();
    for (contract, fn_name) in [(&st.firewall, "set_oracle"), (&st.pool, "set_guard")] {
        st.env.mock_auths(&[MockAuth {
            address: &st.admin,
            invoke: &MockAuthInvoke {
                contract,
                fn_name,
                args: (st.attacker.clone(),).into_val(&st.env),
                sub_invokes: &[],
            },
        }]);
        if fn_name == "set_guard" {
            assert!(matches!(pool.try_set_guard(&st.attacker), Err(Err(_))));
        } else {
            assert!(matches!(fw.try_set_oracle(&st.attacker), Err(Err(_))));
        }
    }
    assert_eq!(pool.guard(), st.firewall);
    assert_eq!(fw.oracle(), original);
}

#[test]
fn checked_borrow_requires_both_references_before_transfers() {
    let st = Setup::new();
    let fw = st.fw();
    st.publish_honest_majors();
    fw.enable_review(&st.liquidator);
    let deadline = st.now() + 60;
    fw.set_reference(&st.xlm, &XLM_PRICE_E7, &deadline);
    let borrow = || fw.borrow_checked(&st.user, &st.pool, &st.xlm, &st.usdc, &e7(100), &e7(1));
    let before = st.bal(&st.xlm, &st.user);
    let d = borrow();
    assert!(!d.accepted);
    assert_eq!(d.code, Error::ReferenceUnavailable as u32);
    assert_eq!(st.bal(&st.xlm, &st.user), before);
    assert_eq!(st.pool().position(&st.user).debt, 0);
    assert!(!fw.price_state(&st.xlm).initialized);
    fw.set_reference(&st.usdc, &USDC_PRICE_E7, &deadline);
    assert!(borrow().accepted);
    assert_eq!(st.pool().position(&st.user).debt, e7(1));
}

#[test]
fn disabled_review_allows_unanchored_first_price_and_compounding() {
    let st = Setup::new();
    let fw = st.fw();
    assert_eq!(fw.reviewer(), None);
    let start = st.now();
    for (i, p) in [200, 240, 288].into_iter().enumerate() {
        let now = start + i as u64;
        st.set_time(now);
        st.publish_all_e7(&st.xlm, e7(p), now);
        assert_eq!(fw.sync_price(&st.xlm).price_e7, e7(p));
    }
    assert_eq!(
        fw.try_set_reference(&st.xlm, &e7(100), &(start + 60)),
        Err(Ok(Error::InvalidConfig))
    );
}

#[test]
fn reviewer_alone_cannot_replace_anchor_and_admin_alone_cannot_unpause() {
    let st = Setup::new();
    let fw = st.fw();
    let expiry = st.now() + 60;
    fw.enable_review(&st.liquidator);
    fw.set_reference(&st.xlm, &e7(100), &expiry);
    fw.set_paused(&true);
    for signer in [&st.liquidator, &st.admin] {
        st.env.mock_auths(&[MockAuth {
            address: signer,
            invoke: &MockAuthInvoke {
                contract: &st.firewall,
                fn_name: "set_reference",
                args: (st.xlm.clone(), e7(200), expiry).into_val(&st.env),
                sub_invokes: &[],
            },
        }]);
        assert!(matches!(
            fw.try_set_reference(&st.xlm, &e7(200), &expiry),
            Err(Err(_))
        ));
        assert_eq!(fw.reference(&st.xlm), Some((e7(100), expiry)));
    }
    st.env.mock_auths(&[MockAuth {
        address: &st.admin,
        invoke: &MockAuthInvoke {
            contract: &st.firewall,
            fn_name: "set_paused",
            args: (false,).into_val(&st.env),
            sub_invokes: &[],
        },
    }]);
    assert!(matches!(fw.try_set_paused(&false), Err(Err(_))));
    assert!(fw.paused());
}
