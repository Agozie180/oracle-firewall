//! Data-driven and randomized replay tests.
//!
//! Two suites live here:
//!
//! 1. `real_market_data_contract_replay` — loads `data/observations.json`
//!    (REAL daily XLM closes and volumes from Coinbase, Kraken and Binance,
//!    fetched by `scripts/fetch-market-data.js`) and replays every complete day
//!    through the deployed contract set (registry → firewall → protected
//!    pool). Each day exercises: `sync_price`, collateral deposit, a borrow at
//!    60% of LTV capacity, a partial withdrawal while debt is open, an
//!    over-LTV borrow attempt that must be rejected, direct repayment, and a
//!    final zero-debt withdrawal. The circuit breaker compares each day's
//!    close with the last *accepted* close, so genuine large daily moves are
//!    expected to be rejected with code 12; those days are counted, not hidden.
//!
//! 2. `seeded_randomized_scenarios_preserve_invariants` — a seeded (constant
//!    seed) randomized state machine over five borrowers, three assets and
//!    synthetic price/fault events. After EVERY action it checks the economic
//!    invariants (pool token balance vs. tracked liquidity + collateral, total
//!    debt vs. sum of positions, token conservation across all holders, stats
//!    and price-state accounting, no state change on rejected operations).
//!    Price paths are synthetic here; real prices are covered by suite 1 and
//!    by `examples/dataset_eval.rs`.
//!
//! Both suites print one `CASE_COUNTS {json}` line (visible with
//! `--nocapture`) so `scripts/run-tests-and-collect.js` can aggregate the
//! measured case counts into `evidence/test_report.json`.

mod common;

use common::*;
use guard_core::{aggregate_price, value_e7_ceil, value_e7_floor};
use lending_pool::PoolError;
use oracle_firewall::Error;
use serde_json::{json, Value};
use soroban_sdk::testutils::Address as _;
use soroban_sdk::Address;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .canonicalize()
        .expect("workspace root")
}

// ===========================================================================
// 1. Real market data replay through the contracts
// ===========================================================================

struct RealDay {
    date: String,
    ts: u64,
    close_e7: [i128; 3],
    depth_e7: [i128; 3],
}

fn load_real_days() -> Vec<RealDay> {
    let path = workspace_root().join("data").join("observations.json");
    let text = fs::read_to_string(&path).expect("read data/observations.json");
    let doc: Value = serde_json::from_str(&text).expect("parse observations.json");
    let arr = doc["days"].as_array().expect("days array");
    let mut days = Vec::new();
    for d in arr {
        let mut close_e7 = [0i128; 3];
        let mut depth_e7 = [0i128; 3];
        let mut ok = true;
        for (i, venue) in ["coinbase", "kraken", "binance"].iter().enumerate() {
            let close = d["close"].get(*venue).and_then(|x| x.as_f64());
            let vol = d["volume_xlm"].get(*venue).and_then(|x| x.as_f64());
            match (close, vol) {
                (Some(c), Some(v)) if c > 0.0 && v > 0.0 => {
                    close_e7[i] = (c * 1e7).round() as i128;
                    depth_e7[i] = (v * c * 1e7).round() as i128;
                }
                _ => ok = false,
            }
        }
        if ok {
            days.push(RealDay {
                date: d["date"].as_str().unwrap_or("").to_string(),
                ts: d["ts"].as_u64().expect("day ts"),
                close_e7,
                depth_e7,
            });
        }
    }
    days
}

#[test]
fn real_market_data_contract_replay() {
    let days = load_real_days();
    assert!(
        days.len() >= 700,
        "expected at least 700 complete real-market days, got {}",
        days.len()
    );

    let st = Setup::new();
    let fw = st.fw();
    let user = st.user.clone();

    let start_user_xlm = st.bal(&st.xlm, &user);
    let start_user_usdc = st.bal(&st.usdc, &user);
    let start_pool_xlm_bal = st.bal(&st.xlm, &st.pool);
    let start_pool_usdc_bal = st.bal(&st.usdc, &st.pool);
    let start_pool_xlm_liq = st.pool().liquidity(&st.xlm);
    let start_pool_usdc_liq = st.pool().liquidity(&st.usdc);

    let mut synced_days: u32 = 0;
    let mut breaker_days: u32 = 0;
    let mut cases: u32 = 0;
    let mut accepted_borrows: u32 = 0;
    let mut over_ltv_rejections: u32 = 0;
    let mut breaker_rejections: u32 = 0;
    let mut expected_accepted: u32 = 0;
    let mut expected_rejected: u32 = 0;
    let mut prev_median: Option<i128> = None;
    let mut first_date = String::new();
    let mut last_date = String::new();

    for (i, day) in days.iter().enumerate() {
        if i == 0 {
            first_date = day.date.clone();
        }
        last_date = day.date.clone();

        // Ledger time 30 s after the UTC day boundary that the candle is
        // stamped with (the registry timestamp equals ledger time, so the
        // 60 s staleness policy is satisfied).
        let now = day.ts + 30;
        st.set_time(now);

        // Publish the three venues' REAL closes and volume-derived USD depth.
        for s in 0..3 {
            st.publish(
                (s + 1) as u32,
                &st.xlm,
                day.close_e7[s],
                7,
                now,
                day.depth_e7[s],
            );
        }
        // USDC is the debt asset at a fixed $1.00 peg for this replay.
        st.publish_all_e7(&st.usdc, USDC_PRICE_E7, now);

        let mut sorted = day.close_e7;
        sorted.sort();
        let median = sorted[1];
        let min_e7 = sorted[0];
        let max_e7 = sorted[2];
        if let Some(pm) = prev_median {
            let move_bps = (median - pm).abs() * 10_000 / pm;
            assert!(
                move_bps <= 2_800,
                "{}: unexpected daily move {move_bps} bps",
                day.date
            );
        }
        prev_median = Some(median);

        // Case 1: oracle heartbeat.
        cases += 1;
        let sync_ok = match fw.try_sync_price(&st.xlm) {
            Ok(Ok(v)) => {
                assert_eq!(v.price_e7, median, "{}: median", day.date);
                assert_eq!(v.min_e7, min_e7, "{}: min", day.date);
                assert_eq!(v.max_e7, max_e7, "{}: max", day.date);
                assert_eq!(v.sources_used, 3, "{}: sources", day.date);
                assert_eq!(v.observed_at, now, "{}: observed_at", day.date);
                true
            }
            Err(Ok(Error::CircuitBreaker)) => false,
            other => panic!("{}: unexpected sync result {other:?}", day.date),
        };

        // Case 2: deposit 1,000 XLM as collateral (deposits are not counted as
        // accepted decisions).
        cases += 1;
        fw.deposit(&user, &st.pool, &st.xlm, &e7(1_000));
        assert_eq!(st.pool().position(&user).collateral, e7(1_000));

        // Case 3: borrow 60% of the LTV capacity.
        let coll_amount = e7(1_000);
        let coll_value = value_e7_floor(coll_amount, median, 7).expect("collateral value");
        let capacity = coll_value * 7_000 / 10_000;
        let borrow60 = capacity * 6_000 / 10_000;
        assert!(borrow60 > 0);
        cases += 1;
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &borrow60);
        if sync_ok {
            assert!(
                d.accepted,
                "{}: 60%-of-capacity borrow was rejected with code {}",
                day.date, d.code
            );
            assert_eq!(d.code, 0);
            assert_eq!(d.collateral_price_e7, median);
            assert_eq!(d.sources_used, 3);
            assert_eq!(d.collateral_value_e7, coll_value);
            assert_eq!(d.debt_value_e7, borrow60);
            assert!(d.debt_value_e7 * 10_000 <= d.collateral_value_e7 * 7_000);
            assert_eq!(st.pool().position(&user).debt, borrow60);
            assert_eq!(st.bal(&st.usdc, &user), start_user_usdc + borrow60);
            accepted_borrows += 1;
            expected_accepted += 1;

            // Case 4: partial withdrawal while debt is open.
            cases += 1;
            let wd = fw.withdraw(&user, &st.pool, &st.xlm, &e7(100));
            assert!(wd.accepted);
            assert_eq!(st.pool().position(&user).collateral, e7(900));
            assert_eq!(
                wd.collateral_value_e7,
                value_e7_floor(e7(900), median, 7).expect("remaining collateral value")
            );
            assert_eq!(wd.debt_value_e7, borrow60);
            assert!(wd.collateral_value_e7 * 8_000 >= wd.debt_value_e7 * 10_000);
            expected_accepted += 1;

            // Case 5: attempt to push total debt to 80% of the remaining
            // collateral value (above the 70% LTV cap) — must be rejected.
            cases += 1;
            let coll_after =
                value_e7_floor(e7(900), median, 7).expect("remaining collateral value");
            let target = coll_after * 8_000 / 10_000;
            assert!(target > borrow60);
            let extra = target - borrow60;
            let d2 = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &extra);
            assert!(!d2.accepted, "{}: over-LTV borrow accepted", day.date);
            assert_eq!(d2.code, Error::InsufficientCollateral as u32);
            assert_eq!(st.pool().position(&user).debt, borrow60);
            assert_eq!(st.bal(&st.usdc, &user), start_user_usdc + borrow60);
            expected_rejected += 1;
            over_ltv_rejections += 1;

            // Case 6: repay the full debt directly through the pool.
            cases += 1;
            let paid = st.pool().repay(&user, &st.usdc, &borrow60);
            assert_eq!(paid, borrow60);
            assert_eq!(st.pool().position(&user).debt, 0);
            assert_eq!(st.bal(&st.usdc, &user), start_user_usdc);
        } else {
            // The 25% single-step circuit breaker rejected today's genuine
            // close (measured false positive at daily cadence).
            assert!(
                !d.accepted,
                "{}: borrow accepted on a breaker day",
                day.date
            );
            assert_eq!(d.code, Error::CircuitBreaker as u32);
            assert_eq!(st.pool().position(&user).debt, 0);
            assert_eq!(st.bal(&st.usdc, &user), start_user_usdc);
            expected_rejected += 1;
            breaker_rejections += 1;
            breaker_days += 1;
        }

        // Case 7: withdraw the remaining collateral. With zero debt this needs
        // no oracle read, so it succeeds even on a breaker day.
        cases += 1;
        let remaining = st.pool().position(&user).collateral;
        let wd_all = fw.withdraw(&user, &st.pool, &st.xlm, &remaining);
        assert!(wd_all.accepted);
        expected_accepted += 1;
        let pos = st.pool().position(&user);
        assert_eq!(pos.collateral, 0);
        assert_eq!(pos.debt, 0);
        assert!(pos.collateral_asset.is_none());
        assert!(pos.borrow_asset.is_none());

        // Full restoration after each day.
        assert_eq!(st.bal(&st.xlm, &user), start_user_xlm, "{}", day.date);
        assert_eq!(st.bal(&st.usdc, &user), start_user_usdc, "{}", day.date);
        assert_eq!(st.bal(&st.xlm, &st.pool), start_pool_xlm_bal);
        assert_eq!(st.bal(&st.usdc, &st.pool), start_pool_usdc_bal);
        assert_eq!(st.pool().liquidity(&st.xlm), start_pool_xlm_liq);
        assert_eq!(st.pool().liquidity(&st.usdc), start_pool_usdc_liq);
        assert_eq!(st.pool().total_debt(&st.usdc), 0);

        if sync_ok {
            synced_days += 1;
        }
    }

    // Accounting counters.
    let stats = fw.stats();
    assert_eq!(stats.accepted, expected_accepted);
    assert_eq!(stats.rejected, expected_rejected);
    assert_eq!(stats.price_syncs, synced_days);
    assert_eq!(
        stats.last_reject_code, 0,
        "last op each day is accepted withdraw"
    );
    assert_eq!(over_ltv_rejections, synced_days);
    assert_eq!(breaker_rejections, breaker_days);
    assert_eq!(synced_days + breaker_days, days.len() as u32);
    assert_eq!(accepted_borrows, synced_days);
    // The first day has no prior accepted price; its snapshot is accepted.
    assert!(synced_days > 0, "no day was accepted");
    // Breaker rejections should be rare on real daily closes, not the norm.
    assert!(
        breaker_days * 10 < days.len() as u32,
        "too many breaker days: {breaker_days} of {}",
        days.len()
    );

    println!(
        "CASE_COUNTS {}",
        json!({
            "suite": "real_market_data_contract_replay",
            "data": "data/observations.json (real daily XLM closes + volume from Coinbase, Kraken, Binance)",
            "first_date": first_date,
            "last_date": last_date,
            "days_replayed": days.len() as u32,
            "cases": cases,
            "synced_days": synced_days,
            "breaker_rejected_days": breaker_days,
            "accepted_borrows_at_60pct_ltv": accepted_borrows,
            "over_ltv_borrow_rejections_code_15": over_ltv_rejections,
            "circuit_breaker_rejections_code_12": breaker_rejections,
            "accepted_decisions": stats.accepted,
            "rejected_decisions": stats.rejected,
            "price_syncs": stats.price_syncs,
            "final_user_xlm_restored": true,
            "final_user_usdc_restored": true,
        })
    );
}

// ===========================================================================
// 2. Seeded randomized scenario state machine with invariant checks
// ===========================================================================

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        // xorshift64*
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        assert!(n > 0);
        self.next() % n
    }
    fn chance(&mut self, pct: u64) -> bool {
        self.below(100) < pct
    }
}

const SEED: u64 = 0x0F1A_E5D0_2026_0222;
const STEPS: u32 = 1_200;
const N_USERS: usize = 5;
const XLM_USERS: [usize; 3] = [0, 1, 2];
const USTRY_USERS: [usize; 2] = [3, 4];

#[derive(Clone, Copy)]
struct Quote {
    price: i128,
    decimals: u32,
    ts: u64,
    depth: i128,
}

const EMPTY_QUOTE: Quote = Quote {
    price: 0,
    decimals: 7,
    ts: 0,
    depth: 0,
};

struct Market {
    true_xlm: i128,
    true_ustry: i128,
    xlm: [Quote; 3],
    ustry: [Quote; 3],
    usdc: [Quote; 3],
}

fn drift(price: i128, rng: &mut Rng) -> i128 {
    // +/- 1% in 5 bps steps
    let step = rng.below(41) as i128 - 20;
    (price * (10_000 + step * 5) / 10_000).max(1)
}

fn healthy_quotes(true_price: i128, now: u64, rng: &mut Rng) -> [Quote; 3] {
    let mut q = [Quote {
        price: 0,
        decimals: 7,
        ts: now,
        depth: 0,
    }; 3];
    for item in q.iter_mut() {
        let noise_bps = rng.below(31) as i128 - 15; // +/- 15 bps
        let price = (true_price * (10_000 + noise_bps) / 10_000).max(1);
        let depth_usd = 50_000 + rng.below(450_001) as i128; // $50k .. $500k
        *item = Quote {
            price,
            decimals: 7,
            ts: now,
            depth: depth_usd * ONE,
        };
    }
    q
}

fn usdc_quotes(now: u64, rng: &mut Rng) -> [Quote; 3] {
    let mut q = [Quote {
        price: USDC_PRICE_E7,
        decimals: 7,
        ts: now,
        depth: 1_000_000 * ONE,
    }; 3];
    for item in q.iter_mut() {
        // +/- 5 raw units (0.00005%) around the $1 peg
        let noise = rng.below(11) as i128 - 5;
        *item = Quote {
            price: USDC_PRICE_E7 + noise,
            decimals: 7,
            ts: now,
            depth: (1_000_000 + rng.below(1_000_001) as i128) * ONE,
        };
    }
    q
}

fn publish_quotes(st: &Setup, asset: &Address, quotes: &[Quote; 3]) {
    for (i, q) in quotes.iter().enumerate() {
        st.publish((i + 1) as u32, asset, q.price, q.decimals, q.ts, q.depth);
    }
}

#[derive(Default)]
struct Tallies {
    ticks: u32,
    sync_ok: u32,
    sync_err: u32,
    deposit_ok: u32,
    deposit_err: u32,
    borrow_accepted: u32,
    borrow_rejected: u32,
    withdraw_accepted: u32,
    withdraw_err: u32,
    repay_ok: u32,
    repay_err: u32,
    liquidate_accepted: u32,
    liquidate_err: u32,
    pauses: u32,
    unpauses: u32,
    skipped: u32,
    sync_codes: BTreeMap<u32, u32>,
    deposit_codes: BTreeMap<u32, u32>,
    borrow_codes: BTreeMap<u32, u32>,
    withdraw_codes: BTreeMap<u32, u32>,
    liquidate_codes: BTreeMap<u32, u32>,
}

impl Tallies {
    fn codes_json(m: &BTreeMap<u32, u32>) -> Value {
        let mut out = serde_json::Map::new();
        for (k, v) in m {
            out.insert(k.to_string(), json!(v));
        }
        Value::Object(out)
    }
}

fn bump(m: &mut BTreeMap<u32, u32>, k: u32) {
    *m.entry(k).or_insert(0) += 1;
}

/// Independent price prediction using the guard-core logic on the registry's
/// current snapshot and the firewall's stored price state. Returns the median
/// price (e7) that the firewall should see right now, or None if the snapshot
/// would be rejected (or has not been published yet).
fn oracle_price(st: &Setup, asset: &Address) -> Option<i128> {
    let fw = st.fw();
    let policy = fw.policy(asset)?;
    let state = fw.price_state(asset);
    let snap = match st.reg().try_get_snapshot(asset) {
        Ok(Ok(s)) => s,
        _ => return None,
    };
    if snap.asset != *asset {
        return None;
    }
    let mut raw: Vec<guard_core::RawObservation> = Vec::new();
    for o in snap.observations.iter() {
        raw.push(guard_core::RawObservation {
            source_id: o.source,
            price: o.price,
            decimals: o.decimals,
            timestamp: o.timestamp,
            liquidity_depth_e7: o.liquidity_depth_e7,
            asset_matches: true,
        });
    }
    let core_state = guard_core::PriceState {
        last_price_e7: state.last_price_e7,
        last_observed_at: state.last_observed_at,
        initialized: state.initialized,
    };
    aggregate_price(&raw, &policy.core_policy(), &core_state, st.now())
        .ok()
        .map(|a| a.median_e7)
}

/// Checks every economic and accounting invariant that must hold after any
/// sequence of operations. `assets = [xlm, usdc, ustry]` and `supplies[i]` is
/// the total minted supply of asset i (no mints happen after setup).
fn check_invariants(st: &Setup, users: &[Address; N_USERS], supplies: &[i128; 3]) {
    let assets = [&st.xlm, &st.usdc, &st.ustry];
    for (ai, asset) in assets.iter().enumerate() {
        let mut coll_sum = 0i128;
        let mut debt_sum = 0i128;
        for u in users.iter() {
            let p = st.pool().position(u);
            assert!(p.collateral >= 0, "negative collateral");
            assert!(p.debt >= 0, "negative debt");
            assert_eq!(
                p.collateral == 0,
                p.collateral_asset.is_none(),
                "collateral asset flag inconsistent"
            );
            assert_eq!(
                p.debt == 0,
                p.borrow_asset.is_none(),
                "borrow asset flag inconsistent"
            );
            if let Some(a) = &p.collateral_asset {
                if a == *asset {
                    coll_sum += p.collateral;
                }
            }
            if let Some(a) = &p.borrow_asset {
                if a == *asset {
                    debt_sum += p.debt;
                }
            }
        }
        let liquidity = st.pool().liquidity(asset);
        let pool_balance = st.bal(asset, &st.pool);
        assert!(
            liquidity >= 0,
            "negative tracked liquidity for asset index {ai}"
        );
        assert_eq!(
            pool_balance,
            liquidity + coll_sum,
            "pool balance != liquidity + collateral for asset index {ai}"
        );
        assert_eq!(
            st.pool().total_debt(asset),
            debt_sum,
            "total_debt != sum of position debts for asset index {ai}"
        );

        // Token conservation across every holder in this sandbox (mints happen
        // only during setup; the balance sum must equal the minted supply).
        let mut total = pool_balance + st.bal(asset, &st.baseline);
        for who in [&st.lp, &st.user, &st.attacker, &st.liquidator] {
            let b = st.bal(asset, who);
            assert!(b >= 0);
            total += b;
        }
        for u in users.iter() {
            let b = st.bal(asset, u);
            assert!(b >= 0);
            total += b;
        }
        assert_eq!(
            total, supplies[ai],
            "token conservation violated for asset index {ai}"
        );
    }
}

#[test]
fn seeded_randomized_scenarios_preserve_invariants() {
    let st = Setup::new();
    let fw = st.fw();
    st.set_time(T0);

    // Five fresh borrowers: users 0..3 post XLM collateral, users 3..5 post
    // USTRY. All borrow USDC.
    let mut users_vec: Vec<Address> = Vec::new();
    for _ in 0..N_USERS {
        users_vec.push(Address::generate(&st.env));
    }
    let users: [Address; N_USERS] = users_vec.try_into().expect("five users");
    for (i, u) in users.iter().enumerate() {
        if i < 3 {
            st.mint(&st.xlm, u, 200_000 * ONE);
        } else {
            st.mint(&st.ustry, u, 200_000 * ONE);
        }
        st.mint(&st.usdc, u, 50_000 * ONE);
    }

    // Record total supplies (no more mints after this point).
    let supplies = {
        let holders_xlm = [
            &st.lp,
            &st.user,
            &st.attacker,
            &st.liquidator,
            &st.pool,
            &st.baseline,
        ];
        let sum = |asset: &Address, extra: &[&Address]| -> i128 {
            let mut t = 0i128;
            for w in holders_xlm.iter() {
                t += st.bal(asset, w);
            }
            for w in extra {
                t += st.bal(asset, w);
            }
            t
        };
        let all_users: Vec<&Address> = users.iter().collect();
        [
            sum(&st.xlm, &all_users),
            sum(&st.usdc, &all_users),
            sum(&st.ustry, &all_users),
        ]
    };
    check_invariants(&st, &users, &supplies);

    let mut rng = Rng(SEED);
    let mut market = Market {
        true_xlm: XLM_PRICE_E7,
        true_ustry: 10_570_000, // $1.057
        xlm: [EMPTY_QUOTE; 3],
        ustry: [EMPTY_QUOTE; 3],
        usdc: [EMPTY_QUOTE; 3],
    };
    let mut tallies = Tallies::default();
    let mut now: u64 = T0;
    let mut paused = false;
    let mut paused_countdown: u32 = 0;

    for _step in 0..STEPS {
        // ---- time advance ------------------------------------------------
        let adv = if rng.chance(4) {
            61 + rng.below(40)
        } else {
            1 + rng.below(10)
        };
        now += adv;
        st.set_time(now);

        // ---- automatic unpause after a short pause window -----------------
        if paused {
            if paused_countdown == 0 {
                fw.set_paused(&false);
                paused = false;
            } else {
                paused_countdown -= 1;
            }
        }

        // ---- oracle tick (62% of steps publish fresh data) ---------------
        if rng.chance(62) {
            tallies.ticks += 1;
            let roll = rng.below(100);
            let mut publish = [true, true, true]; // xlm, ustry, usdc
            if roll < 42 {
                // Honest tick with a small true-price drift (+/- 1%).
                market.true_xlm = drift(market.true_xlm, &mut rng);
                market.true_ustry = drift(market.true_ustry, &mut rng);
                market.xlm = healthy_quotes(market.true_xlm, now, &mut rng);
                market.ustry = healthy_quotes(market.true_ustry, now, &mut rng);
                market.usdc = usdc_quotes(now, &mut rng);
            } else if roll < 52 {
                // One compromised XLM source reports 3x..8x the true price.
                market.xlm = healthy_quotes(market.true_xlm, now, &mut rng);
                let k = rng.below(3) as usize;
                let factor = 3 + rng.below(6) as i128;
                market.xlm[k].price = market.true_xlm * factor;
                market.ustry = healthy_quotes(market.true_ustry, now, &mut rng);
                market.usdc = usdc_quotes(now, &mut rng);
            } else if roll < 58 {
                // All USTRY sources print a shock (0.4-0.6x or 1.4-2.5x) that
                // is NOT a true market move.
                let f: i128 = if rng.below(2) == 0 {
                    40 + rng.below(21) as i128
                } else {
                    140 + rng.below(111) as i128
                };
                market.ustry = healthy_quotes(market.true_ustry * f / 100, now, &mut rng);
                market.xlm = healthy_quotes(market.true_xlm, now, &mut rng);
                market.usdc = usdc_quotes(now, &mut rng);
            } else if roll < 66 {
                // Genuine XLM sell-off: true price drops 15%..24% (inside the
                // 25% single-step circuit breaker, large enough to push a
                // near-capacity borrower below the 80% liquidation threshold).
                let f = 76 + rng.below(10) as i128;
                market.true_xlm = market.true_xlm * f / 100;
                market.xlm = healthy_quotes(market.true_xlm, now, &mut rng);
                market.ustry = healthy_quotes(market.true_ustry, now, &mut rng);
                market.usdc = usdc_quotes(now, &mut rng);
            } else if roll < 72 {
                // Genuine XLM rally: true price rises 4%..12%.
                let f = 104 + rng.below(9) as i128;
                market.true_xlm = market.true_xlm * f / 100;
                market.xlm = healthy_quotes(market.true_xlm, now, &mut rng);
                market.ustry = healthy_quotes(market.true_ustry, now, &mut rng);
                market.usdc = usdc_quotes(now, &mut rng);
            } else if roll < 78 {
                // All XLM sources report thin depth ($1..$9,999 < $10,000 floor).
                market.xlm = healthy_quotes(market.true_xlm, now, &mut rng);
                for q in market.xlm.iter_mut() {
                    q.depth = (1 + rng.below(9_999) as i128) * ONE;
                }
                market.ustry = healthy_quotes(market.true_ustry, now, &mut rng);
                market.usdc = usdc_quotes(now, &mut rng);
            } else if roll < 84 {
                // Quorum drop: one XLM source is stale (10 minutes old) and an
                // outlier, so only two fresh sources remain.
                market.xlm = healthy_quotes(market.true_xlm, now, &mut rng);
                let k = rng.below(3) as usize;
                market.xlm[k].ts = now - 600;
                market.xlm[k].price = market.true_xlm * 4;
                market.ustry = healthy_quotes(market.true_ustry, now, &mut rng);
                market.usdc = usdc_quotes(now, &mut rng);
            } else if roll < 88 {
                // USTRY sources stale by 90 s; USDC is left as-is (it may
                // become stale as time advances).
                market.ustry = healthy_quotes(market.true_ustry, now, &mut rng);
                for q in market.ustry.iter_mut() {
                    q.ts = now - 90;
                }
                market.xlm = healthy_quotes(market.true_xlm, now, &mut rng);
                publish = [true, true, false];
            } else if roll < 91 {
                // USDC sources stale by 120 s; XLM/USTRY honest.
                market.xlm = healthy_quotes(market.true_xlm, now, &mut rng);
                market.ustry = healthy_quotes(market.true_ustry, now, &mut rng);
                let mut u = usdc_quotes(now, &mut rng);
                for q in u.iter_mut() {
                    q.ts = now - 120;
                }
                market.usdc = u;
            } else {
                // No publish at all: existing observations simply age.
                publish = [false, false, false];
            }
            if publish[0] {
                publish_quotes(&st, &st.xlm, &market.xlm);
            }
            if publish[1] {
                publish_quotes(&st, &st.ustry, &market.ustry);
            }
            if publish[2] {
                publish_quotes(&st, &st.usdc, &market.usdc);
            }
        }

        // ---- choose operation ---------------------------------------------
        let op = rng.below(100);

        if op < 10 {
            // sync_price(xlm)
            let before = fw.stats();
            let before_state = fw.price_state(&st.xlm);
            match fw.try_sync_price(&st.xlm) {
                Ok(Ok(v)) => {
                    assert!(!paused, "sync succeeded while paused");
                    let after = fw.stats();
                    assert_eq!(after.price_syncs, before.price_syncs + 1);
                    assert_eq!(
                        (after.accepted, after.rejected),
                        (before.accepted, before.rejected)
                    );
                    let state = fw.price_state(&st.xlm);
                    assert!(state.initialized);
                    assert_eq!(state.last_price_e7, v.price_e7);
                    assert_eq!(state.last_observed_at, v.observed_at);
                    assert!(v.min_e7 <= v.price_e7 && v.price_e7 <= v.max_e7);
                    assert_eq!(v.asset, st.xlm);
                    tallies.sync_ok += 1;
                }
                Err(Ok(e)) => {
                    assert_eq!(fw.stats(), before, "rejected sync must not change stats");
                    assert_eq!(fw.price_state(&st.xlm), before_state);
                    bump(&mut tallies.sync_codes, e as u32);
                    tallies.sync_err += 1;
                }
                other => panic!("unexpected sync_price result: {other:?}"),
            }
        } else if (10..=14).contains(&op) {
            // sync_price(ustry or usdc)
            let asset = if rng.chance(75) { &st.ustry } else { &st.usdc };
            let before = fw.stats();
            let before_state = fw.price_state(asset);
            match fw.try_sync_price(asset) {
                Ok(Ok(v)) => {
                    assert!(!paused, "sync succeeded while paused");
                    let after = fw.stats();
                    assert_eq!(after.price_syncs, before.price_syncs + 1);
                    let state = fw.price_state(asset);
                    assert!(state.initialized);
                    assert_eq!(state.last_price_e7, v.price_e7);
                    assert_eq!(state.last_observed_at, v.observed_at);
                    tallies.sync_ok += 1;
                }
                Err(Ok(e)) => {
                    assert_eq!(fw.stats(), before);
                    assert_eq!(fw.price_state(asset), before_state);
                    bump(&mut tallies.sync_codes, e as u32);
                    tallies.sync_err += 1;
                }
                other => panic!("unexpected sync_price result: {other:?}"),
            }
        } else if (15..=22).contains(&op) || (23..=30).contains(&op) {
            // deposit collateral
            let is_xlm = op <= 22;
            let (asset, user_idx_range) = if is_xlm {
                (&st.xlm, 3usize)
            } else {
                (&st.ustry, 2usize)
            };
            let user =
                &users[rng.below(user_idx_range as u64) as usize + if is_xlm { 0 } else { 3 }];
            let bal = st.bal(asset, user);
            if bal < ONE {
                tallies.skipped += 1;
                continue;
            }
            let max_tokens = ((bal / ONE) as u64).clamp(1, 500);
            let amount = (1 + rng.below(max_tokens)) as i128 * ONE;
            let before_stats = fw.stats();
            let before_pos = st.pool().position(user);
            let before_bal = st.bal(asset, user);
            let before_pool = st.bal(asset, &st.pool);
            let before_liq = st.pool().liquidity(asset);
            match fw.try_deposit(user, &st.pool, asset, &amount) {
                Ok(Ok(())) => {
                    assert!(!paused, "deposit succeeded while paused");
                    assert_eq!(fw.stats(), before_stats);
                    let pos = st.pool().position(user);
                    assert_eq!(pos.collateral, before_pos.collateral + amount);
                    assert_eq!(pos.collateral_asset, Some(asset.clone()));
                    assert_eq!(st.bal(asset, user), before_bal - amount);
                    assert_eq!(st.bal(asset, &st.pool), before_pool + amount);
                    assert_eq!(st.pool().liquidity(asset), before_liq);
                    tallies.deposit_ok += 1;
                }
                Err(Ok(e)) => {
                    assert_eq!(fw.stats(), before_stats);
                    assert_eq!(st.pool().position(user), before_pos);
                    assert_eq!(st.bal(asset, user), before_bal);
                    assert_eq!(st.pool().liquidity(asset), before_liq);
                    bump(&mut tallies.deposit_codes, e as u32);
                    tallies.deposit_err += 1;
                }
                other => panic!("unexpected deposit result: {other:?}"),
            }
        } else if (31..=58).contains(&op) {
            // borrow_checked
            let is_xlm = rng.chance(65);
            let (coll_asset, pool_users): (&Address, &[usize]) = if is_xlm {
                (&st.xlm, &XLM_USERS)
            } else {
                (&st.ustry, &USTRY_USERS)
            };
            let user = &users[pool_users[rng.below(pool_users.len() as u64) as usize]];

            let before_stats = fw.stats();
            let before_pos = st.pool().position(user);
            let before_user_usdc = st.bal(&st.usdc, user);
            let before_user_coll = st.bal(coll_asset, user);
            let before_pool_usdc = st.bal(&st.usdc, &st.pool);
            let before_total_debt = st.pool().total_debt(&st.usdc);
            let before_xlm_state = fw.price_state(&st.xlm);
            let before_ustry_state = fw.price_state(&st.ustry);
            let before_usdc_state = fw.price_state(&st.usdc);

            let predicted_coll = oracle_price(&st, coll_asset);
            let predicted_usdc = oracle_price(&st, &st.usdc);
            let pos_coll = if before_pos.collateral_asset.as_ref() == Some(coll_asset) {
                before_pos.collateral
            } else {
                0
            };
            let amount: i128 = match (predicted_coll, predicted_usdc, pos_coll) {
                (Some(cp), Some(dp), c) if c > 0 && dp > 0 => {
                    let coll_value = value_e7_floor(c, cp, 7).unwrap_or(0);
                    let capacity = coll_value * 7_000 / 10_000;
                    let existing = if before_pos.borrow_asset.as_ref() == Some(&st.usdc) {
                        value_e7_ceil(before_pos.debt, dp, 7).unwrap_or(0)
                    } else {
                        0
                    };
                    let room = (capacity - existing).max(0);
                    // 70%..=120% of remaining LTV room
                    let factor_pct = 7_000 + rng.below(5_101) as i128;
                    let target_value = room * factor_pct / 10_000;
                    (target_value * ONE / dp).max(1)
                }
                _ => (1 + rng.below(2_000)) as i128 * ONE,
            };

            let d = fw.borrow_checked(user, &st.pool, coll_asset, &st.usdc, &0, &amount);
            let after_stats = fw.stats();
            let after_pos = st.pool().position(user);
            if d.accepted {
                assert!(!paused, "accepted borrow while paused");
                assert_eq!(d.code, 0);
                assert_eq!(after_stats.accepted, before_stats.accepted + 1);
                assert_eq!(after_stats.rejected, before_stats.rejected);
                assert_eq!(after_stats.last_reject_code, 0);
                let cp = predicted_coll.expect("accepted borrow requires a valid collateral price");
                let dp = predicted_usdc.expect("accepted borrow requires a valid borrow price");
                let total_coll = pos_coll;
                assert_eq!(before_pos.collateral_asset.as_ref(), Some(coll_asset));
                assert_eq!(
                    d.collateral_value_e7,
                    value_e7_floor(total_coll, cp, 7).unwrap()
                );
                assert_eq!(d.collateral_price_e7, cp);
                assert_eq!(d.sources_used, 3);
                assert_eq!(d.seize_amount, 0);
                let existing_debt_value = if before_pos.borrow_asset.as_ref() == Some(&st.usdc) {
                    value_e7_ceil(before_pos.debt, dp, 7).unwrap()
                } else {
                    0
                };
                assert_eq!(
                    d.debt_value_e7,
                    existing_debt_value + value_e7_ceil(amount, dp, 7).unwrap()
                );
                assert!(
                    d.debt_value_e7 * 10_000 <= d.collateral_value_e7 * 7_000,
                    "accepted borrow above LTV: debt {} collateral {}",
                    d.debt_value_e7,
                    d.collateral_value_e7
                );
                assert_eq!(after_pos.collateral, before_pos.collateral);
                assert_eq!(after_pos.debt, before_pos.debt + amount);
                assert_eq!(after_pos.borrow_asset, Some(st.usdc.clone()));
                assert_eq!(st.bal(&st.usdc, user), before_user_usdc + amount);
                assert_eq!(st.bal(&st.usdc, &st.pool), before_pool_usdc - amount);
                assert_eq!(st.pool().total_debt(&st.usdc), before_total_debt + amount);
                assert_eq!(st.bal(coll_asset, user), before_user_coll);
                // Price state updated to the accepted medians.
                let coll_state = fw.price_state(coll_asset);
                assert!(coll_state.initialized);
                assert_eq!(coll_state.last_price_e7, cp);
                let usdc_state = fw.price_state(&st.usdc);
                assert!(usdc_state.initialized);
                assert_eq!(usdc_state.last_price_e7, dp);
                // Rejected asset state untouched (when distinct from the collateral).
                if coll_asset != &st.xlm {
                    assert_eq!(fw.price_state(&st.xlm), before_xlm_state);
                }
                if coll_asset != &st.ustry {
                    assert_eq!(fw.price_state(&st.ustry), before_ustry_state);
                }
                tallies.borrow_accepted += 1;
            } else {
                assert!(
                    d.code <= 25 || d.code == 107,
                    "unexpected policy rejection code {}",
                    d.code
                );
                assert_eq!(after_stats.rejected, before_stats.rejected + 1);
                assert_eq!(after_stats.accepted, before_stats.accepted);
                assert_eq!(after_stats.last_reject_code, d.code);
                assert_eq!(d.collateral_value_e7, 0);
                assert_eq!(d.debt_value_e7, 0);
                assert_eq!(d.collateral_price_e7, 0);
                assert_eq!(d.sources_used, 0);
                assert_eq!(d.seize_amount, 0);
                assert_eq!(after_pos, before_pos, "rejected borrow changed position");
                assert_eq!(st.bal(&st.usdc, user), before_user_usdc);
                assert_eq!(st.bal(coll_asset, user), before_user_coll);
                assert_eq!(st.bal(&st.usdc, &st.pool), before_pool_usdc);
                assert_eq!(st.pool().total_debt(&st.usdc), before_total_debt);
                assert_eq!(fw.price_state(&st.xlm), before_xlm_state);
                assert_eq!(fw.price_state(&st.ustry), before_ustry_state);
                assert_eq!(fw.price_state(&st.usdc), before_usdc_state);
                // No price state was initialized by a rejected first borrow.
                bump(&mut tallies.borrow_codes, d.code);
                tallies.borrow_rejected += 1;
            }
            // (Stats total check: every accepted decision and every recorded
            // rejection is counted in exactly one of the two tallies.)
        } else if (59..=69).contains(&op) {
            // withdraw collateral
            let is_xlm = rng.chance(60);
            let (coll_asset, pool_users): (&Address, &[usize]) = if is_xlm {
                (&st.xlm, &XLM_USERS)
            } else {
                (&st.ustry, &USTRY_USERS)
            };
            let user = &users[pool_users[rng.below(pool_users.len() as u64) as usize]];
            let before_stats = fw.stats();
            let before_pos = st.pool().position(user);
            let before_user_coll = st.bal(coll_asset, user);
            let before_user_usdc = st.bal(&st.usdc, user);
            let before_pool_coll = st.bal(coll_asset, &st.pool);
            let before_xlm_state = fw.price_state(&st.xlm);
            let before_ustry_state = fw.price_state(&st.ustry);
            let before_usdc_state = fw.price_state(&st.usdc);
            let predicted_coll = if before_pos.debt > 0 {
                oracle_price(&st, coll_asset)
            } else {
                None
            };
            let predicted_usdc = if before_pos.debt > 0 {
                oracle_price(&st, &st.usdc)
            } else {
                None
            };
            let amount: i128 = if before_pos.collateral == 0
                || before_pos.collateral_asset.as_ref() != Some(coll_asset)
            {
                ONE
            } else if rng.chance(55) {
                (before_pos.collateral * (1 + rng.below(15) as i128)) / 100
            } else if rng.chance(50) {
                before_pos.collateral
            } else {
                (before_pos.collateral * 99) / 100
            }
            .max(1);
            match fw.try_withdraw(user, &st.pool, coll_asset, &amount) {
                Ok(Ok(wd)) => {
                    assert!(!paused, "withdraw succeeded while paused");
                    assert!(wd.accepted);
                    let after_stats = fw.stats();
                    assert_eq!(after_stats.accepted, before_stats.accepted + 1);
                    assert_eq!(after_stats.rejected, before_stats.rejected);
                    assert_eq!(after_stats.last_reject_code, 0);
                    let after_pos = st.pool().position(user);
                    assert_eq!(after_pos.collateral, before_pos.collateral - amount);
                    assert_eq!(st.bal(coll_asset, user), before_user_coll + amount);
                    assert_eq!(st.bal(coll_asset, &st.pool), before_pool_coll - amount);
                    assert_eq!(st.bal(&st.usdc, user), before_user_usdc);
                    if before_pos.debt > 0 {
                        let cp = predicted_coll.expect(
                            "accepted withdrawal with debt requires a valid collateral price",
                        );
                        let dp = predicted_usdc
                            .expect("accepted withdrawal with debt requires a valid debt price");
                        assert_eq!(wd.collateral_price_e7, cp);
                        assert_eq!(
                            wd.debt_value_e7,
                            value_e7_ceil(before_pos.debt, dp, 7).unwrap()
                        );
                        assert_eq!(
                            wd.collateral_value_e7,
                            value_e7_floor(before_pos.collateral - amount, cp, 7).unwrap()
                        );
                        assert!(wd.collateral_value_e7 * 8_000 >= wd.debt_value_e7 * 10_000);
                        assert_eq!(fw.price_state(coll_asset).last_price_e7, cp);
                    } else {
                        // Zero-debt withdrawals do not read the oracle at all.
                        assert_eq!(wd.collateral_value_e7, 0);
                        assert_eq!(wd.debt_value_e7, 0);
                        assert_eq!(wd.collateral_price_e7, 0);
                        assert_eq!(wd.sources_used, 0);
                        assert_eq!(fw.price_state(&st.xlm), before_xlm_state);
                        assert_eq!(fw.price_state(&st.ustry), before_ustry_state);
                        assert_eq!(fw.price_state(&st.usdc), before_usdc_state);
                    }
                    tallies.withdraw_accepted += 1;
                }
                Err(Ok(e)) => {
                    assert_eq!(fw.stats(), before_stats, "rejected withdraw changed stats");
                    assert_eq!(st.pool().position(user), before_pos);
                    assert_eq!(st.bal(coll_asset, user), before_user_coll);
                    assert_eq!(st.bal(&st.usdc, user), before_user_usdc);
                    assert_eq!(st.bal(coll_asset, &st.pool), before_pool_coll);
                    assert_eq!(fw.price_state(&st.xlm), before_xlm_state);
                    assert_eq!(fw.price_state(&st.ustry), before_ustry_state);
                    assert_eq!(fw.price_state(&st.usdc), before_usdc_state);
                    bump(&mut tallies.withdraw_codes, e as u32);
                    tallies.withdraw_err += 1;
                }
                other => panic!("unexpected withdraw result: {other:?}"),
            }
        } else if (70..=79).contains(&op) {
            // direct repay through the pool
            let user = &users[rng.below(N_USERS as u64) as usize];
            let before_pos = st.pool().position(user);
            let before_user_usdc = st.bal(&st.usdc, user);
            let before_pool_usdc = st.bal(&st.usdc, &st.pool);
            let before_liq = st.pool().liquidity(&st.usdc);
            let before_total_debt = st.pool().total_debt(&st.usdc);
            let before_stats = fw.stats();
            let amount: i128 = if before_pos.debt > 0 {
                let pick = rng.below(100);
                if pick < 20 {
                    // Overpay: the pool caps repayment at the outstanding debt.
                    before_pos.debt + (1 + rng.below(100)) as i128 * ONE
                } else if pick < 60 {
                    (before_pos.debt * (1 + rng.below(50) as i128) / 100).max(1)
                } else {
                    before_pos.debt
                }
            } else {
                ONE
            };
            match st.pool().try_repay(user, &st.usdc, &amount) {
                Ok(Ok(paid)) => {
                    let expected_paid = amount.min(before_pos.debt);
                    assert!(before_pos.debt > 0);
                    assert_eq!(paid, expected_paid);
                    let after_pos = st.pool().position(user);
                    assert_eq!(after_pos.debt, before_pos.debt - paid);
                    assert_eq!(st.bal(&st.usdc, user), before_user_usdc - paid);
                    assert_eq!(st.bal(&st.usdc, &st.pool), before_pool_usdc + paid);
                    assert_eq!(st.pool().liquidity(&st.usdc), before_liq + paid);
                    assert_eq!(st.pool().total_debt(&st.usdc), before_total_debt - paid);
                    assert_eq!(fw.stats(), before_stats);
                    tallies.repay_ok += 1;
                }
                Err(Ok(PoolError::InsufficientDebt)) => {
                    assert_eq!(before_pos.debt, 0);
                    assert_eq!(st.pool().position(user), before_pos);
                    assert_eq!(st.bal(&st.usdc, user), before_user_usdc);
                    assert_eq!(st.pool().liquidity(&st.usdc), before_liq);
                    assert_eq!(fw.stats(), before_stats);
                    tallies.repay_err += 1;
                }
                other => panic!("unexpected repay result: {other:?}"),
            }
        } else if (80..=95).contains(&op) {
            // guarded liquidation attempt
            let is_xlm = rng.chance(60);
            let (coll_asset, pool_users): (&Address, &[usize]) = if is_xlm {
                (&st.xlm, &XLM_USERS)
            } else {
                (&st.ustry, &USTRY_USERS)
            };
            // Prefer a user that actually has debt, when one exists.
            let mut with_debt: Vec<usize> = Vec::new();
            for i in pool_users {
                if st.pool().position(&users[*i]).debt > 0 {
                    with_debt.push(*i);
                }
            }
            let idx = if !with_debt.is_empty() && rng.chance(80) {
                with_debt[rng.below(with_debt.len() as u64) as usize]
            } else {
                pool_users[rng.below(pool_users.len() as u64) as usize]
            };
            let user = &users[idx];
            let before_stats = fw.stats();
            let before_user_pos = st.pool().position(user);
            let before_liq_usdc = st.bal(&st.usdc, &st.liquidator);
            let before_liq_coll = st.bal(coll_asset, &st.liquidator);
            let before_user_usdc = st.bal(&st.usdc, user);
            let before_user_coll = st.bal(coll_asset, user);
            let before_pool_usdc = st.bal(&st.usdc, &st.pool);
            let before_xlm_state = fw.price_state(&st.xlm);
            let before_ustry_state = fw.price_state(&st.ustry);
            let before_usdc_state = fw.price_state(&st.usdc);
            let repay: i128 = if before_user_pos.debt > 0 {
                let r = rng.below(before_user_pos.debt as u64) as i128 + 1;
                if rng.chance(60) {
                    before_user_pos.debt
                } else {
                    r.min(before_user_pos.debt)
                }
            } else {
                ONE
            };
            match fw.try_liquidate(&st.liquidator, &st.pool, user, coll_asset, &st.usdc, &repay) {
                Ok(Ok(d)) => {
                    assert!(!paused, "liquidation succeeded while paused");
                    assert!(d.accepted);
                    let after_stats = fw.stats();
                    assert_eq!(after_stats.accepted, before_stats.accepted + 1);
                    assert_eq!(after_stats.rejected, before_stats.rejected);
                    assert_eq!(after_stats.last_reject_code, 0);
                    assert!(d.seize_amount > 0 && d.seize_amount <= before_user_pos.collateral);
                    assert_eq!(
                        d.collateral_price_e7,
                        oracle_price(&st, coll_asset).expect("liquidation requires valid prices")
                    );
                    // The position was strictly liquidatable under the decision values.
                    assert!(
                        d.debt_value_e7 * 10_000 > d.collateral_value_e7 * 8_000,
                        "liquidation accepted for a healthy position"
                    );
                    let after_pos = st.pool().position(user);
                    assert_eq!(after_pos.debt, before_user_pos.debt - repay);
                    assert_eq!(
                        after_pos.collateral,
                        before_user_pos.collateral - d.seize_amount
                    );
                    assert_eq!(st.bal(&st.usdc, &st.liquidator), before_liq_usdc - repay);
                    assert_eq!(
                        st.bal(coll_asset, &st.liquidator),
                        before_liq_coll + d.seize_amount
                    );
                    assert_eq!(st.bal(&st.usdc, user), before_user_usdc);
                    assert_eq!(st.bal(coll_asset, user), before_user_coll);
                    assert_eq!(st.bal(&st.usdc, &st.pool), before_pool_usdc + repay);
                    assert_eq!(
                        fw.price_state(coll_asset).last_price_e7,
                        d.collateral_price_e7
                    );
                    tallies.liquidate_accepted += 1;
                }
                Err(Ok(e)) => {
                    assert_eq!(
                        fw.stats(),
                        before_stats,
                        "rejected liquidation changed stats"
                    );
                    assert_eq!(st.pool().position(user), before_user_pos);
                    assert_eq!(st.bal(&st.usdc, &st.liquidator), before_liq_usdc);
                    assert_eq!(st.bal(coll_asset, &st.liquidator), before_liq_coll);
                    assert_eq!(st.bal(&st.usdc, user), before_user_usdc);
                    assert_eq!(st.bal(coll_asset, user), before_user_coll);
                    assert_eq!(fw.price_state(&st.xlm), before_xlm_state);
                    assert_eq!(fw.price_state(&st.ustry), before_ustry_state);
                    assert_eq!(fw.price_state(&st.usdc), before_usdc_state);
                    bump(&mut tallies.liquidate_codes, e as u32);
                    tallies.liquidate_err += 1;
                }
                other => panic!("unexpected liquidate result: {other:?}"),
            }
        } else {
            // admin pause / unpause
            if !paused {
                fw.set_paused(&true);
                paused = true;
                paused_countdown = 1 + rng.below(3) as u32;
                tallies.pauses += 1;
            } else {
                fw.set_paused(&false);
                paused = false;
                tallies.unpauses += 1;
            }
        }

        // ---- invariants after every action --------------------------------
        check_invariants(&st, &users, &supplies);
    }

    // Final accounting: the firewall's accepted/rejected counters equal the
    // tallies of accepted/rejected operations we observed. (Note: users are
    // not earning interest in this pool, and repay/liquidate are direct/guarded
    // paths as tracked above.)
    let stats = fw.stats();
    assert_eq!(
        stats.accepted,
        tallies.borrow_accepted + tallies.withdraw_accepted + tallies.liquidate_accepted
    );
    assert_eq!(stats.rejected, tallies.borrow_rejected);
    assert_eq!(stats.price_syncs, tallies.sync_ok);
    assert!(tallies.borrow_accepted > 0);
    assert!(tallies.borrow_rejected > 0);
    assert!(tallies.withdraw_accepted > 0);
    assert!(
        tallies.liquidate_accepted > 0,
        "random walk never produced a liquidatable position"
    );
    assert!(tallies.sync_ok > 0 && tallies.sync_err > 0);
    assert!(tallies.pauses > 0);

    println!(
        "CASE_COUNTS {}",
        json!({
            "suite": "seeded_randomized_scenarios_preserve_invariants",
            "seed": format!("0x{SEED:016x}"),
            "steps": STEPS,
            "users": N_USERS,
            "cases": STEPS,
            "ticks": tallies.ticks,
            "sync_ok": tallies.sync_ok,
            "sync_err": tallies.sync_err,
            "sync_codes": Tallies::codes_json(&tallies.sync_codes),
            "deposit_ok": tallies.deposit_ok,
            "deposit_err": tallies.deposit_err,
            "deposit_codes": Tallies::codes_json(&tallies.deposit_codes),
            "borrow_accepted": tallies.borrow_accepted,
            "borrow_rejected": tallies.borrow_rejected,
            "borrow_codes": Tallies::codes_json(&tallies.borrow_codes),
            "withdraw_accepted": tallies.withdraw_accepted,
            "withdraw_err": tallies.withdraw_err,
            "withdraw_codes": Tallies::codes_json(&tallies.withdraw_codes),
            "repay_ok": tallies.repay_ok,
            "repay_err": tallies.repay_err,
            "liquidate_accepted": tallies.liquidate_accepted,
            "liquidate_err": tallies.liquidate_err,
            "liquidate_codes": Tallies::codes_json(&tallies.liquidate_codes),
            "pauses": tallies.pauses,
            "unpauses": tallies.unpauses,
            "skipped": tallies.skipped,
            "final_stats": {
                "accepted": stats.accepted,
                "rejected": stats.rejected,
                "price_syncs": stats.price_syncs,
            },
            "invariants_checked_after_every_step": [
                "pool_balance == tracked_liquidity + sum(collateral)",
                "total_debt == sum(position.debt)",
                "token_conservation == minted_supply",
                "position flags consistent with zero amounts",
                "accepted operations increment stats by exactly one and satisfy LTV/threshold bounds",
                "rejected operations change no balance, position, price state or counter (except borrow_checked rejection receipt)",
                "price state only moves on accepted operations",
            ],
        })
    );
}
