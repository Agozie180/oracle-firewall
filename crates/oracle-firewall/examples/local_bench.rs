//! Local cost benchmark: unprotected baseline pool vs. firewall-protected pool.
//!
//! Run with:
//!
//! ```text
//! cargo run -p oracle-firewall --example local_bench
//! cargo run -p oracle-firewall --example local_bench --release
//! ```
//!
//! Writes `evidence/benchmarks/local_bench.json`.
//!
//! WHAT THIS MEASURES
//! ------------------
//! Each operation is executed `SAMPLES` times against a freshly created user
//! account inside the Soroban *native test host* (the contracts are the real
//! `lending-pool`, `oracle-registry` and `oracle-firewall` Rust crates, but
//! they are executed natively, not as Wasm). After every top-level invocation
//! `env.cost_estimate().resources()` and `env.cost_estimate().fee()` capture
//! the host-metered CPU instructions, memory, ledger entry reads/writes, event
//! bytes, rent bumps and a fee estimate in stroops (mainnet fee snapshot
//! hardcoded by soroban-sdk 30.1.0).
//!
//! WHAT THIS DOES NOT MEASURE
//! --------------------------
//! * Wasm VM instantiation, Wasm bytecode reads or the host's XDR transaction
//!   round-trips are not part of the native-host resource counters. Real
//!   testnet simulation numbers are recorded separately by `tools/e2e-testnet.js`.
//! * No wall-clock time is recorded here and nothing here is a network
//!   confirmation latency. Network latency is measured in `tools/e2e-testnet.js`
//!   from transaction submission to ledger inclusion.
//! * Fee estimates are the SDK's *estimates* from a fee snapshot, not fees
//!   actually charged. Actually charged testnet fees are in the e2e evidence.
//! * The micro-scenario matrix at the bottom is a fixed, small set of cases
//!   used to verify that the benchmarked paths really accept honest operations
//!   and reject unsafe ones. It is not the full dataset evaluation (see
//!   `evidence/dataset_eval.json` and `tests/replay.rs`).

#[path = "../tests/common/mod.rs"]
mod common;

use common::*;
use oracle_firewall::Error;
use serde_json::{json, Map, Value};
use soroban_sdk::testutils::Address as _;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

const SAMPLES: usize = 15;

#[derive(Clone, Debug)]
struct Sample {
    instructions: i64,
    mem_bytes: i64,
    disk_read_entries: u32,
    memory_read_entries: u32,
    write_entries: u32,
    disk_read_bytes: u32,
    write_bytes: u32,
    events_bytes: u32,
    persistent_rent_ledger_bytes: i64,
    temporary_rent_ledger_bytes: i64,
    fee_total_stroops: i64,
    fee_instructions_stroops: i64,
    fee_events_stroops: i64,
    fee_write_entries_stroops: i64,
    fee_read_entries_stroops: i64,
    fee_write_bytes_stroops: i64,
    fee_read_bytes_stroops: i64,
    fee_persistent_rent_stroops: i64,
    fee_temporary_rent_stroops: i64,
}

fn capture(st: &Setup) -> Sample {
    let r = st.env.cost_estimate().resources();
    let f = st.env.cost_estimate().fee();
    Sample {
        instructions: r.instructions,
        mem_bytes: r.mem_bytes,
        disk_read_entries: r.disk_read_entries,
        memory_read_entries: r.memory_read_entries,
        write_entries: r.write_entries,
        disk_read_bytes: r.disk_read_bytes,
        write_bytes: r.write_bytes,
        events_bytes: r.contract_events_size_bytes,
        persistent_rent_ledger_bytes: r.persistent_rent_ledger_bytes,
        temporary_rent_ledger_bytes: r.temporary_rent_ledger_bytes,
        fee_total_stroops: f.total,
        fee_instructions_stroops: f.instructions,
        fee_events_stroops: f.contract_events,
        fee_write_entries_stroops: f.write_entries,
        fee_read_entries_stroops: f.disk_read_entries,
        fee_write_bytes_stroops: f.write_bytes,
        fee_read_bytes_stroops: f.disk_read_bytes,
        fee_persistent_rent_stroops: f.persistent_entry_rent,
        fee_temporary_rent_stroops: f.temporary_entry_rent,
    }
}

fn median_i64(values: &[i64]) -> i64 {
    let mut v = values.to_vec();
    v.sort_unstable();
    v[v.len() / 2]
}

fn min_i64(values: &[i64]) -> i64 {
    *values.iter().min().expect("non-empty")
}

fn max_i64(values: &[i64]) -> i64 {
    *values.iter().max().expect("non-empty")
}

fn summarize(samples: &[Sample]) -> Value {
    let pick_i64 = |f: fn(&Sample) -> i64| -> Vec<i64> { samples.iter().map(f).collect() };
    let pick_u32 =
        |f: fn(&Sample) -> u32| -> Vec<i64> { samples.iter().map(|s| f(s) as i64).collect() };
    let series = |vals: Vec<i64>| -> Value {
        json!({
            "min": min_i64(&vals),
            "median": median_i64(&vals),
            "max": max_i64(&vals),
        })
    };
    json!({
        "samples": samples.len(),
        "instructions": series(pick_i64(|s| s.instructions)),
        "mem_bytes": series(pick_i64(|s| s.mem_bytes)),
        "disk_read_entries": series(pick_u32(|s| s.disk_read_entries)),
        "memory_read_entries": series(pick_u32(|s| s.memory_read_entries)),
        "write_entries": series(pick_u32(|s| s.write_entries)),
        "disk_read_bytes": series(pick_u32(|s| s.disk_read_bytes)),
        "write_bytes": series(pick_u32(|s| s.write_bytes)),
        "contract_events_size_bytes": series(pick_u32(|s| s.events_bytes)),
        "persistent_rent_ledger_bytes": series(pick_i64(|s| s.persistent_rent_ledger_bytes)),
        "temporary_rent_ledger_bytes": series(pick_i64(|s| s.temporary_rent_ledger_bytes)),
        "fee_estimate_stroops": {
            "total": series(pick_i64(|s| s.fee_total_stroops)),
            "instructions": series(pick_i64(|s| s.fee_instructions_stroops)),
            "events": series(pick_i64(|s| s.fee_events_stroops)),
            "write_entries": series(pick_i64(|s| s.fee_write_entries_stroops)),
            "read_entries": series(pick_i64(|s| s.fee_read_entries_stroops)),
            "write_bytes": series(pick_i64(|s| s.fee_write_bytes_stroops)),
            "read_bytes": series(pick_i64(|s| s.fee_read_bytes_stroops)),
            "persistent_rent": series(pick_i64(|s| s.fee_persistent_rent_stroops)),
            "temporary_rent": series(pick_i64(|s| s.fee_temporary_rent_stroops)),
        },
        "raw_samples": samples.iter().map(|s| json!({
            "instructions": s.instructions,
            "mem_bytes": s.mem_bytes,
            "disk_read_entries": s.disk_read_entries,
            "memory_read_entries": s.memory_read_entries,
            "write_entries": s.write_entries,
            "disk_read_bytes": s.disk_read_bytes,
            "write_bytes": s.write_bytes,
            "contract_events_size_bytes": s.events_bytes,
            "persistent_rent_ledger_bytes": s.persistent_rent_ledger_bytes,
            "temporary_rent_ledger_bytes": s.temporary_rent_ledger_bytes,
            "fee_estimate_stroops_total": s.fee_total_stroops,
        })).collect::<Vec<_>>(),
    })
}

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .canonicalize()
        .expect("workspace root")
}

/// One measured operation bucket.
struct Bucket {
    category: &'static str,
    description: &'static str,
    samples: Vec<Sample>,
}

fn record(
    buckets: &mut BTreeMap<String, Bucket>,
    name: &str,
    category: &'static str,
    description: &'static str,
    st: &Setup,
) {
    let s = capture(st);
    buckets
        .entry(name.to_string())
        .or_insert_with(|| Bucket {
            category,
            description,
            samples: Vec::new(),
        })
        .samples
        .push(s);
}

fn fresh_user(st: &Setup, xlm_whole: i128) -> soroban_sdk::Address {
    let u = soroban_sdk::Address::generate(&st.env);
    if xlm_whole > 0 {
        st.mint(&st.xlm, &u, e7(xlm_whole));
    }
    u
}

fn run_micro_scenarios() -> Value {
    let st = Setup::new();
    let fw = st.fw();
    let t0 = st.now();
    st.publish_honest_majors();

    // A position with 1,000 XLM of collateral.
    let user = soroban_sdk::Address::generate(&st.env);
    st.mint(&st.xlm, &user, e7(1_000));
    fw.deposit(&user, &st.pool, &st.xlm, &e7(1_000));
    let coll_value = 1_000i128 * XLM_PRICE_E7; // e7 USD (1,000 XLM * price)
    let capacity = coll_value * 7_000 / 10_000;

    let mut legit = Vec::new();
    let mut legit_accepted = 0u32;
    for pct in [10i128, 20, 30, 40, 50, 60, 65, 70] {
        let amount = (capacity * pct / 100) / ONE * ONE; // whole USDC tokens
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &amount);
        let ok = d.accepted && d.code == 0;
        if ok {
            legit_accepted += 1;
            let paid = st.pool().repay(&user, &st.usdc, &amount);
            assert_eq!(paid, amount);
        }
        legit.push(json!({
            "case": format!("borrow_at_{pct}pct_of_capacity"),
            "requested_tokens": amount,
            "accepted": d.accepted,
            "code": d.code,
            "expected": "accepted",
        }));
    }
    // Two exact-capacity borrows (rounding to whole tokens stays at/below cap).
    for label in ["exact_capacity_a", "exact_capacity_b"] {
        let amount = (capacity / ONE) * ONE;
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &amount);
        let ok = d.accepted && d.code == 0;
        if ok {
            legit_accepted += 1;
            let paid = st.pool().repay(&user, &st.usdc, &amount);
            assert_eq!(paid, amount);
        }
        legit.push(json!({
            "case": format!("borrow_at_{label}"),
            "requested_tokens": amount,
            "accepted": d.accepted,
            "code": d.code,
            "expected": "accepted",
        }));
    }

    let mut unsafe_cases = Vec::new();
    let mut unsafe_rejected = 0u32;
    let mut unsafe_code_matches = 0u32;
    let mut probe = |name: &str, expected: u32, actual_accepted: bool, actual_code: u32| {
        let rejected = !actual_accepted;
        let code_match = rejected && actual_code == expected;
        if rejected {
            unsafe_rejected += 1;
        }
        if code_match {
            unsafe_code_matches += 1;
        }
        unsafe_cases.push(json!({
            "case": name,
            "expected": "rejected",
            "expected_code": expected,
            "accepted": actual_accepted,
            "code": actual_code,
            "rejected": rejected,
            "code_matches": code_match,
        }));
    };

    let reset_honest = |st: &Setup| {
        st.set_time(t0);
        st.publish_honest_majors();
    };

    // 1-3: a single source reports an outlier.
    for (name, idx, factor) in [
        ("single_source_pump_2x", 0usize, 2i128),
        ("single_source_pump_10x", 1usize, 10i128),
        ("single_source_dump_1000x", 2usize, 1_000i128),
    ] {
        reset_honest(&st);
        let mut q = [XLM_PRICE_E7; 3];
        if factor > 100 {
            q[idx] = XLM_PRICE_E7 / factor;
        } else {
            q[idx] = XLM_PRICE_E7 * factor;
        }
        st.publish_quotes(&st.xlm, q, t0, DEPTH);
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
        probe(name, Error::ConflictingSources as u32, d.accepted, d.code);
    }

    // 4-6: all three sources agree on a manipulated price.
    for (name, factor_num, factor_den) in [
        ("all_source_pump_2x", 2i128, 1i128),
        ("all_source_pump_10x", 10, 1),
        ("all_source_dump_half", 1, 2),
    ] {
        reset_honest(&st);
        let p = XLM_PRICE_E7 * factor_num / factor_den;
        st.publish_all_e7(&st.xlm, p, t0);
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
        probe(name, Error::CircuitBreaker as u32, d.accepted, d.code);
    }

    // 7: observations 61 s old at a 60 s staleness policy.
    reset_honest(&st);
    st.set_time(t0 + 61);
    {
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
        probe(
            "stale_61s",
            Error::StaleObservation as u32,
            d.accepted,
            d.code,
        );
    }

    // 8: thin liquidity depth below the $10,000 floor.
    reset_honest(&st);
    {
        let thin = 9_999 * ONE; // $9,999 < $10,000 floor
        for s in 1..=3u32 {
            st.publish(s, &st.xlm, XLM_PRICE_E7, 7, t0, thin);
        }
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
        probe(
            "thin_liquidity_below_floor",
            Error::InsufficientLiquidity as u32,
            d.accepted,
            d.code,
        );
    }

    // 9: three sources exist, two are fresh and one is stale at the 60 s
    // policy boundary. The stale observation is rejected first (code 8).
    reset_honest(&st);
    {
        st.set_time(t0 + 61);
        for s in 1..=2u32 {
            st.publish(s, &st.xlm, XLM_PRICE_E7, 7, t0 + 61, DEPTH);
        }
        // Keep the debt asset fresh so the stale collateral observation is
        // the first rejection encountered.
        st.publish_all_e7(&st.usdc, USDC_PRICE_E7, t0 + 61);
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
        probe(
            "one_stale_source_among_three",
            Error::StaleObservation as u32,
            d.accepted,
            d.code,
        );
    }

    // 10: timestamp five seconds in the future.
    reset_honest(&st);
    {
        st.publish_quotes(&st.xlm, [XLM_PRICE_E7; 3], t0 + 5, DEPTH);
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
        probe(
            "future_timestamp_5s",
            Error::FutureTimestamp as u32,
            d.accepted,
            d.code,
        );
    }

    // 11: honest oracle, borrow above the 70% LTV cap.
    reset_honest(&st);
    {
        let over = (coll_value * 8_500 / 10_000) / ONE * ONE;
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &over);
        probe(
            "borrow_above_ltv_cap",
            Error::InsufficientCollateral as u32,
            d.accepted,
            d.code,
        );
    }

    // 12: paused firewall.
    reset_honest(&st);
    {
        fw.set_paused(&true);
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &e7(1));
        fw.set_paused(&false);
        probe("paused_firewall", Error::Paused as u32, d.accepted, d.code);
    }

    // 13: asset not enabled as collateral.
    reset_honest(&st);
    {
        let d = fw.borrow_checked(&user, &st.pool, &st.usdc, &st.usdc, &e7(100), &e7(1));
        probe(
            "collateral_disabled",
            Error::CollateralDisabled as u32,
            d.accepted,
            d.code,
        );
    }

    // 14: asset not enabled as a borrow asset.
    reset_honest(&st);
    {
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.xlm, &0, &e7(1));
        probe(
            "borrow_disabled",
            Error::BorrowDisabled as u32,
            d.accepted,
            d.code,
        );
    }

    // 15: withdraw the wrong collateral asset.
    reset_honest(&st);
    {
        let r = fw.try_withdraw(&user, &st.pool, &st.ustry, &e7(1));
        match r {
            Ok(Ok(_)) => probe(
                "withdraw_wrong_asset",
                Error::PositionAssetMismatch as u32,
                true,
                0,
            ),
            Err(Ok(e)) => probe(
                "withdraw_wrong_asset",
                Error::PositionAssetMismatch as u32,
                false,
                e as u32,
            ),
            other => panic!("unexpected withdraw result: {other:?}"),
        }
    }

    // 16: zero borrow amount.
    reset_honest(&st);
    {
        let d = fw.borrow_checked(&user, &st.pool, &st.xlm, &st.usdc, &0, &0);
        probe("zero_amount", Error::ZeroAmount as u32, d.accepted, d.code);
    }

    // Reset and confirm the position is still healthy after all rejected ops.
    reset_honest(&st);
    let pos = st.pool().position(&user);
    assert_eq!(pos.collateral, e7(1_000));
    assert_eq!(pos.debt, 0);
    let stats = fw.stats();
    assert_eq!(stats.accepted, 10, "legit micro-scenarios accepted");
    // 15 of the 16 unsafe cases above go through borrow_checked, which records
    // a rejection; the wrong-asset withdrawal is rejected before any counter
    // update and changes no stats.
    assert_eq!(
        stats.rejected, 15,
        "unsafe borrow_checked rejections recorded"
    );
    assert_eq!(stats.price_syncs, 0);

    // 17: quorum failure proper — with a three-source policy, only two
    // sources have ever published for XLM (fresh Setup so the third has no
    // observation at all; the registry has no delete API, so an aged-out
    // source is the stale case above).
    {
        let stq = Setup::new();
        for s in 1..=2u32 {
            stq.publish(s, &stq.xlm, XLM_PRICE_E7, 7, t0, DEPTH);
        }
        stq.publish_all_e7(&stq.usdc, USDC_PRICE_E7, t0);
        let qu = soroban_sdk::Address::generate(&stq.env);
        stq.mint(&stq.xlm, &qu, e7(100));
        stq.fw().deposit(&qu, &stq.pool, &stq.xlm, &e7(100));
        let d = stq
            .fw()
            .borrow_checked(&qu, &stq.pool, &stq.xlm, &stq.usdc, &0, &e7(1));
        probe(
            "quorum_only_two_sources_published",
            Error::InsufficientSources as u32,
            d.accepted,
            d.code,
        );
        let sq = stq.fw().stats();
        assert_eq!(sq.rejected, 1, "quorum rejection recorded");
        assert_eq!(sq.accepted, 0);
    }

    json!({
        "purpose": "fixed sanity matrix confirming the benchmarked paths accept legitimate operations and reject unsafe ones; not a statistical evaluation",
        "legit": {
            "cases": legit.len(),
            "accepted": legit_accepted,
            "rejected": (legit.len() as u32) - legit_accepted,
            "acceptance_rate": legit_accepted as f64 / legit.len() as f64,
            "false_positive_rate": ((legit.len() as u32) - legit_accepted) as f64 / legit.len() as f64,
            "details": legit,
        },
        "unsafe": {
            "cases": unsafe_cases.len(),
            "rejected": unsafe_rejected,
            "accepted": (unsafe_cases.len() as u32) - unsafe_rejected,
            "rejection_rate": unsafe_rejected as f64 / unsafe_cases.len() as f64,
            "code_matches_expected": unsafe_code_matches,
            "details": unsafe_cases,
        },
        "final_stats": {
            "accepted": stats.accepted,
            "rejected": stats.rejected,
            "price_syncs": stats.price_syncs,
        },
        "position_after_all_rejections_unchanged": true,
    })
}

fn main() {
    let st = Setup::new();
    let fw = st.fw();
    let t0 = st.now();
    st.publish_honest_majors();
    // Warm the accepted-price state so borrow/withdraw cost measurements do
    // not include first-use initialization of a price.
    fw.sync_price(&st.xlm);
    fw.sync_price(&st.usdc);

    let mut buckets: BTreeMap<String, Bucket> = BTreeMap::new();

    // --- supplier / oracle plumbing -------------------------------------
    for i in 0..SAMPLES {
        st.publish((i % 3 + 1) as u32, &st.xlm, XLM_PRICE_E7, 7, t0, DEPTH);
        record(
            &mut buckets,
            "publish_observation",
            "oracle",
            "registry.publish: one publisher writes one signed (in production) price observation for XLM",
            &st,
        );
    }
    for _ in 0..SAMPLES {
        let _ = st.reg().get_snapshot(&st.xlm);
        record(
            &mut buckets,
            "registry_get_snapshot_read",
            "oracle",
            "registry.get_snapshot read in isolation (3 sources)",
            &st,
        );
    }
    for _ in 0..SAMPLES {
        let v = fw.sync_price(&st.xlm);
        assert_eq!(v.price_e7, XLM_PRICE_E7);
        record(
            &mut buckets,
            "sync_price",
            "oracle",
            "firewall.sync_price: reads 3 sources, validates, updates accepted price and counters",
            &st,
        );
    }

    // --- deposits --------------------------------------------------------
    for i in 0..SAMPLES {
        let u = fresh_user(&st, 200);
        st.base()
            .deposit_collateral(&u, &st.xlm, &e7(50 + i as i128));
        record(
            &mut buckets,
            "deposit_collateral_baseline",
            "baseline",
            "lending_pool.deposit_collateral called directly by the user (no firewall)",
            &st,
        );
    }
    for i in 0..SAMPLES {
        let u = fresh_user(&st, 200);
        fw.deposit(&u, &st.pool, &st.xlm, &e7(50 + i as i128));
        record(
            &mut buckets,
            "deposit_collateral_protected",
            "protected",
            "firewall.deposit: policy + pause check, then pool.deposit_collateral, emits fw/deposit",
            &st,
        );
    }

    // --- borrows ---------------------------------------------------------
    for i in 0..SAMPLES {
        let u = fresh_user(&st, 100);
        let amount = e7(1 + (i as i128) / 2); // 1..8 USDC, well inside LTV
        st.base().deposit_collateral(&u, &st.xlm, &e7(100));
        st.base().borrow(&u, &st.xlm, &st.usdc, &amount);
        record(
            &mut buckets,
            "borrow_baseline",
            "baseline",
            "lending_pool.borrow called directly by the operator guard (collateral already deposited); NO price or LTV check",
            &st,
        );
    }
    for i in 0..SAMPLES {
        let u = fresh_user(&st, 100);
        let amount = e7(1 + (i as i128) / 2);
        fw.deposit(&u, &st.pool, &st.xlm, &e7(100));
        let d = fw.borrow_checked(&u, &st.pool, &st.xlm, &st.usdc, &0, &amount);
        assert!(
            d.accepted,
            "benchmark borrow must be accepted: code {}",
            d.code
        );
        record(
            &mut buckets,
            "borrow_protected_checked",
            "protected",
            "firewall.borrow_checked: reads XLM + USDC snapshots, validates sources/staleness/deviation/circuit breaker, checks LTV and exposure, calls pool.borrow, records stats and events (collateral already deposited)",
            &st,
        );
    }
    for i in 0..SAMPLES {
        let u = fresh_user(&st, 100);
        let amount = e7(1 + (i as i128) / 2);
        fw.borrow(&u, &st.pool, &st.xlm, &st.usdc, &e7(100), &amount);
        record(
            &mut buckets,
            "borrow_protected_strict_inline_collateral",
            "protected",
            "firewall.borrow: same checks as borrow_checked plus inline collateral deposit; reverts instead of returning a decision",
            &st,
        );
    }

    // --- withdrawals -----------------------------------------------------
    for i in 0..SAMPLES {
        let u = fresh_user(&st, 100);
        st.base().deposit_collateral(&u, &st.xlm, &e7(100));
        st.base().borrow(&u, &st.xlm, &st.usdc, &e7(5));
        st.base()
            .withdraw_collateral(&u, &st.xlm, &e7(10 + i as i128));
        record(
            &mut buckets,
            "withdraw_baseline_with_debt",
            "baseline",
            "lending_pool.withdraw_collateral called directly by the operator guard while debt is open; NO health check",
            &st,
        );
    }
    for i in 0..SAMPLES {
        let u = fresh_user(&st, 100);
        fw.deposit(&u, &st.pool, &st.xlm, &e7(100));
        let wd = fw.withdraw(&u, &st.pool, &st.xlm, &e7(10 + i as i128));
        assert!(wd.accepted);
        record(
            &mut buckets,
            "withdraw_protected_zero_debt",
            "protected",
            "firewall.withdraw with no debt: policy + position checks, no oracle read",
            &st,
        );
    }
    for i in 0..SAMPLES {
        let u = fresh_user(&st, 100);
        fw.deposit(&u, &st.pool, &st.xlm, &e7(100));
        let d = fw.borrow_checked(&u, &st.pool, &st.xlm, &st.usdc, &0, &e7(5));
        assert!(d.accepted);
        let wd = fw.withdraw(&u, &st.pool, &st.xlm, &e7(10 + i as i128));
        assert!(
            wd.accepted,
            "withdraw with debt must stay above threshold: code {}",
            wd.code
        );
        record(
            &mut buckets,
            "withdraw_protected_with_debt",
            "protected",
            "firewall.withdraw with open debt: reads XLM + USDC snapshots, checks the 80% liquidation threshold, calls pool.withdraw_collateral",
            &st,
        );
    }

    // --- repay (same direct path for both pools) --------------------------
    for i in 0..SAMPLES {
        let u = fresh_user(&st, 100);
        fw.deposit(&u, &st.pool, &st.xlm, &e7(100));
        let amount = e7(1 + (i as i128) / 2);
        let d = fw.borrow_checked(&u, &st.pool, &st.xlm, &st.usdc, &0, &amount);
        assert!(d.accepted);
        let paid = st.pool().repay(&u, &st.usdc, &amount);
        assert_eq!(paid, amount);
        record(
            &mut buckets,
            "repay_direct",
            "shared",
            "lending_pool.repay called directly by the borrower; identical for protected and baseline pools, no oracle or guard check",
            &st,
        );
    }

    // Build the operations object.
    let mut ops = Map::new();
    for (name, bucket) in &buckets {
        let mut summary = summarize(&bucket.samples);
        if let Value::Object(ref mut m) = summary {
            m.insert("category".into(), json!(bucket.category));
            m.insert("description".into(), json!(bucket.description));
        }
        ops.insert(name.clone(), summary);
    }

    let med = |name: &str, metric: &str| -> i64 {
        let vals: Vec<i64> = buckets
            .get(name)
            .expect("bucket")
            .samples
            .iter()
            .map(|s| match metric {
                "instructions" => s.instructions,
                "fee_total" => s.fee_total_stroops,
                "fee_instructions" => s.fee_instructions_stroops,
                "write_entries" => s.write_entries as i64,
                "memory_read_entries" => s.memory_read_entries as i64,
                "mem_bytes" => s.mem_bytes,
                _ => panic!("unknown metric"),
            })
            .collect();
        median_i64(&vals)
    };

    let compare = |label: &str, base: &str, prot: &str, note: &str| -> Value {
        let b_ins = med(base, "instructions");
        let p_ins = med(prot, "instructions");
        let b_fee = med(base, "fee_total");
        let p_fee = med(prot, "fee_total");
        json!({
            "operation": label,
            "baseline_operation": base,
            "protected_operation": prot,
            "median_instructions": {
                "baseline": b_ins,
                "protected": p_ins,
                "delta": p_ins - b_ins,
                "protected_over_baseline": p_ins as f64 / b_ins as f64,
            },
            "median_mem_bytes": {
                "baseline": med(base, "mem_bytes"),
                "protected": med(prot, "mem_bytes"),
                "delta": med(prot, "mem_bytes") - med(base, "mem_bytes"),
            },
            "median_fee_estimate_stroops": {
                "baseline": b_fee,
                "protected": p_fee,
                "delta": p_fee - b_fee,
                "protected_over_baseline": p_fee as f64 / b_fee as f64,
            },
            "median_write_entries": {
                "baseline": med(base, "write_entries"),
                "protected": med(prot, "write_entries"),
                "delta": med(prot, "write_entries") - med(base, "write_entries"),
            },
            "median_memory_read_entries": {
                "baseline": med(base, "memory_read_entries"),
                "protected": med(prot, "memory_read_entries"),
                "delta": med(prot, "memory_read_entries") - med(base, "memory_read_entries"),
            },
            "note": note,
        })
    };

    let comparisons = vec![
        compare(
            "collateral_deposit",
            "deposit_collateral_baseline",
            "deposit_collateral_protected",
            "Protected deposit adds pause/policy checks and a firewall event; no oracle access.",
        ),
        compare(
            "borrow",
            "borrow_baseline",
            "borrow_protected_checked",
            "Protected figure includes two oracle snapshot reads and all risk checks for the same 100 XLM collateral and 1-8 USDC draw.",
        ),
        compare(
            "borrow_with_inline_deposit",
            "borrow_baseline",
            "borrow_protected_strict_inline_collateral",
            "Compares baseline borrow (after an unmeasured direct deposit) with the strict firewall.borrow that deposits collateral and borrows atomically.",
        ),
        compare(
            "withdraw_with_debt",
            "withdraw_baseline_with_debt",
            "withdraw_protected_with_debt",
            "Protected figure includes two oracle snapshot reads and the liquidation-threshold check.",
        ),
        compare(
            "withdraw_without_debt",
            "withdraw_baseline_with_debt",
            "withdraw_protected_zero_debt",
            "Reference only: the baseline row is a withdrawal WITH debt (the pool has no zero-debt comparison that is meaningfully different), the protected row has no oracle read.",
        ),
    ];

    let micro = run_micro_scenarios();

    let doc = json!({
        "generated_by": "crates/oracle-firewall/examples/local_bench.rs",
        "command": "cargo run -p oracle-firewall --example local_bench",
        "samples_per_operation": SAMPLES,
        "environment": {
            "execution_model": "Soroban native test host (contracts registered natively, not executed as Wasm)",
            "soroban_sdk": "30.1.0",
            "fee_estimate_basis": "env.cost_estimate().fee(): soroban-sdk 30.1.0 mainnet fee snapshot (2026-07-10), fee_per_instruction_increment=7, rent rates as documented by the SDK; see the SDK caveat that storage rent is a deliberate overestimate",
        },
        "caveats": [
            "These are local host-metered costs, not testnet or mainnet measurements.",
            "Native-host resource counters omit Wasm VM instantiation, Wasm bytecode reads, host XDR transaction round-trips and transaction size; real testnet simulation figures are recorded in evidence/testnet_e2e.json.",
            "Fee fields are SDK estimates in stroops, not fees actually charged; actually charged testnet fees are in evidence/testnet_e2e.json.",
            "No wall-clock time is reported here and local execution time is not network latency.",
            "Amounts vary across samples (deposit 50-64 XLM, borrow 1-8 USDC) to avoid a single fixed-size artifact; medians are over 15 samples.",
            "The baseline pools are operated by our own operator account on our own test assets; no third-party protocol was targeted or measured.",
        ],
        "operations": Value::Object(ops),
        "comparisons": comparisons,
        "micro_scenarios": micro,
    });

    let out_dir = workspace_root()
        .join(std::env::var_os("TEST_REPORT_DIR").unwrap_or_else(|| "evidence".into()))
        .join("benchmarks");
    fs::create_dir_all(&out_dir).expect("create evidence/benchmarks");
    let out_path = out_dir.join("local_bench.json");
    fs::write(
        &out_path,
        serde_json::to_string_pretty(&doc).expect("serialize"),
    )
    .expect("write local_bench.json");
    println!("wrote {}", out_path.display());
    println!(
        "micro scenarios: legit {}/{} accepted, unsafe {}/{} rejected (codes matched {})",
        micro["legit"]["accepted"],
        micro["legit"]["cases"],
        micro["unsafe"]["rejected"],
        micro["unsafe"]["cases"],
        micro["unsafe"]["code_matches_expected"]
    );
    for c in &comparisons {
        println!(
            "{}: instructions baseline {} -> protected {} (x{:.2}); fee est stroops {} -> {} (x{:.2})",
            c["operation"],
            c["median_instructions"]["baseline"],
            c["median_instructions"]["protected"],
            c["median_instructions"]["protected_over_baseline"].as_f64().unwrap_or(0.0),
            c["median_fee_estimate_stroops"]["baseline"],
            c["median_fee_estimate_stroops"]["protected"],
            c["median_fee_estimate_stroops"]["protected_over_baseline"].as_f64().unwrap_or(0.0),
        );
    }
}
