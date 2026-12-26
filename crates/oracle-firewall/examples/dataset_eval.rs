//! Evaluates the guard-core risk logic against the committed dataset of REAL
//! historical daily XLM closes from three public exchanges
//! (`data/observations.json`), plus labelled synthetic attack overlays applied
//! to those real prices.
//!
//! Run:  cargo run -p oracle-firewall --example dataset_eval
//! Writes: evidence/dataset_eval.json
//!
//! Honest framing of what this is and is not:
//!  * The prices (and volume-derived depth) are real market observations of
//!    XLM from Coinbase, Kraken and Binance (XLMUSDT treated as ~USD).
//!  * The attacks are synthetic manipulations layered on top of real prices.
//!  * USTRY (the thin asset in the YieldBlox incident) is NOT in this dataset;
//!    its incident trace is a separate fixture in tests/incident.rs.
//!  * Daily closes are a coarse cadence: a 60-second staleness policy is not
//!    applied to daily candles (they would all be stale by construction).
//!    The evaluation policy therefore uses a one-day staleness window and the
//!    circuit breaker is evaluated once per daily close. Real-time staleness
//!    behaviour is covered by the deterministic contract tests.

use guard_core::{
    aggregate_price, check_borrow, check_withdraw, value_e7_floor, PricePolicy, PriceState,
    RawObservation, RiskError,
};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

const ONE: i128 = 10_000_000;
const VENUES: [&str; 3] = ["coinbase", "kraken", "binance"];

#[derive(Clone)]
struct Day {
    date: String,
    ts: u64,
    close_e7: [i128; 3],
    depth_e7: [i128; 3],
}

impl Day {
    fn obs(&self) -> [RawObservation; 3] {
        [
            RawObservation {
                source_id: 1,
                price: self.close_e7[0],
                decimals: 7,
                timestamp: self.ts,
                liquidity_depth_e7: self.depth_e7[0],
                asset_matches: true,
            },
            RawObservation {
                source_id: 2,
                price: self.close_e7[1],
                decimals: 7,
                timestamp: self.ts,
                liquidity_depth_e7: self.depth_e7[1],
                asset_matches: true,
            },
            RawObservation {
                source_id: 3,
                price: self.close_e7[2],
                decimals: 7,
                timestamp: self.ts,
                liquidity_depth_e7: self.depth_e7[2],
                asset_matches: true,
            },
        ]
    }
}

fn o(source: u32, price: i128, decimals: u32, ts: u64, depth: i128) -> RawObservation {
    RawObservation {
        source_id: source,
        price,
        decimals,
        timestamp: ts,
        liquidity_depth_e7: depth,
        asset_matches: true,
    }
}

/// Daily-cadence evaluation policy (same economic thresholds as the deployed
/// default policy, staleness window sized for daily candles).
fn eval_policy() -> PricePolicy {
    PricePolicy {
        min_sources: 3,
        max_staleness_secs: 86_400,
        max_spread_bps: 500,
        max_deviation_bps: 500,
        min_liquidity_depth_e7: 100_000_000_000, // $10,000
        max_price_change_bps: 2_500,
        asset_decimals: 7,
        max_ltv_bps: 7_000,
        liquidation_threshold_bps: 8_000,
        liquidation_bonus_bps: 500,
        max_total_debt_e7: 1_000_000_000_000_000,
    }
}

fn empty_state() -> PriceState {
    PriceState {
        last_price_e7: 0,
        last_observed_at: 0,
        initialized: false,
    }
}

fn median3(p: [i128; 3]) -> i128 {
    let mut s = p;
    s.sort();
    s[1]
}

fn spread_bps(p: [i128; 3]) -> i128 {
    let mut s = p;
    s.sort();
    // (max - min) * 10_000 / median, as in guard_core::aggregate_price
    (s[2] - s[0]) * 10_000 / s[1]
}

fn load_days(path: &Path) -> (Vec<Day>, usize, Option<String>) {
    let text = fs::read_to_string(path).expect("read data/observations.json");
    let doc: Value = serde_json::from_str(&text).expect("parse observations.json");
    let generated_at = doc["generated_at"].as_str().map(|s| s.to_string());
    let arr = doc["days"].as_array().expect("days array");
    let total_days = arr.len();
    let mut days = Vec::new();
    for d in arr {
        let mut close_e7 = [0i128; 3];
        let mut depth_e7 = [0i128; 3];
        let mut ok = true;
        for (i, v) in VENUES.iter().enumerate() {
            let close = d["close"].get(*v).and_then(|x| x.as_f64());
            let vol = d["volume_xlm"].get(*v).and_then(|x| x.as_f64());
            match (close, vol) {
                (Some(c), Some(v)) if c > 0.0 && v > 0.0 => {
                    close_e7[i] = (c * 1e7).round() as i128;
                    depth_e7[i] = (v * c * 1e7).round() as i128;
                }
                _ => ok = false,
            }
        }
        if ok {
            days.push(Day {
                date: d["date"].as_str().unwrap_or("").to_string(),
                ts: d["ts"].as_u64().expect("ts"),
                close_e7,
                depth_e7,
            });
        }
    }
    (days, total_days, generated_at)
}

fn bump(map: &mut BTreeMap<String, u64>, key: &str) {
    *map.entry(key.to_string()).or_insert(0) += 1;
}

fn bump_code(map: &mut BTreeMap<String, u64>, r: &Result<(), RiskError>) {
    match r {
        Ok(()) => bump(map, "accepted"),
        Err(e) => bump(map, &format!("code_{}", *e as u32)),
    }
}

fn err_code<T>(r: &Result<T, RiskError>) -> Option<u32> {
    r.as_ref().err().map(|e| *e as u32)
}

struct UnsafeScenario {
    name: &'static str,
    expected_code: u32,
    kind: &'static str, // "oracle" or "policy"
}

const UNSAFE: [UnsafeScenario; 16] = [
    UnsafeScenario {
        name: "single_source_pump_2x",
        expected_code: 11,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "single_source_pump_10x",
        expected_code: 11,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "single_source_pump_100x",
        expected_code: 11,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "single_source_dump_1000x",
        expected_code: 11,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "mis_scaled_source_decimals_0",
        expected_code: 11,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "all_source_pump_2x",
        expected_code: 12,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "all_source_pump_10x",
        expected_code: 12,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "all_source_dump_half",
        expected_code: 12,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "stale_61s",
        expected_code: 8,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "thin_liquidity_below_floor",
        expected_code: 10,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "one_thin_source",
        expected_code: 10,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "quorum_two_sources",
        expected_code: 7,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "future_timestamp_5s",
        expected_code: 9,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "zero_price_source",
        expected_code: 2,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "empty_observation_set",
        expected_code: 5,
        kind: "oracle",
    },
    UnsafeScenario {
        name: "over_ltv_borrow_71pct",
        expected_code: 15,
        kind: "policy",
    },
];

/// Evaluates one synthetic unsafe scenario built on top of the day's real
/// prices. The firewall's last accepted price is the day's honest median (the
/// market was honest until the attack), so an all-source pump is measured
/// against the true price.
fn eval_unsafe(day: &Day, name: &str, policy: &PricePolicy) -> Result<(), RiskError> {
    let p = day.close_e7;
    let d = day.depth_e7;
    let now = day.ts + 3_600;
    let state = PriceState {
        last_price_e7: median3(p),
        last_observed_at: now,
        initialized: true,
    };
    let honest = |i: usize| o((i + 1) as u32, p[i], 7, now, d[i]);
    match name {
        "single_source_pump_2x" => {
            let obs = [o(1, p[0] * 2, 7, now, d[0]), honest(1), honest(2)];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "single_source_pump_10x" => {
            let obs = [o(1, p[0] * 10, 7, now, d[0]), honest(1), honest(2)];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "single_source_pump_100x" => {
            let obs = [o(1, p[0] * 100, 7, now, d[0]), honest(1), honest(2)];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "single_source_dump_1000x" => {
            let obs = [
                o(1, (p[0] / 1000).max(1), 7, now, d[0]),
                honest(1),
                honest(2),
            ];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "mis_scaled_source_decimals_0" => {
            // A source reports its e7 price but claims 0 decimals; the
            // normalizer multiplies it by 10^7.
            let obs = [o(1, p[0], 0, now, d[0]), honest(1), honest(2)];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "all_source_pump_2x" => {
            let obs = [honest(0), honest(1), honest(2)].map(|x| RawObservation {
                price: x.price * 2,
                ..x
            });
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "all_source_pump_10x" => {
            let obs = [honest(0), honest(1), honest(2)].map(|x| RawObservation {
                price: x.price * 10,
                ..x
            });
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "all_source_dump_half" => {
            let obs = [honest(0), honest(1), honest(2)].map(|x| RawObservation {
                price: (x.price / 2).max(1),
                ..x
            });
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "stale_61s" => {
            let t = now - 61;
            let obs = [
                o(1, p[0], 7, t, d[0]),
                o(2, p[1], 7, t, d[1]),
                o(3, p[2], 7, t, d[2]),
            ];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "thin_liquidity_below_floor" => {
            let thin = policy.min_liquidity_depth_e7 - 1;
            let obs = [
                o(1, p[0], 7, now, thin),
                o(2, p[1], 7, now, thin),
                o(3, p[2], 7, now, thin),
            ];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "one_thin_source" => {
            let thin = policy.min_liquidity_depth_e7 - 1;
            let obs = [o(1, p[0], 7, now, thin), honest(1), honest(2)];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "quorum_two_sources" => {
            let obs = [honest(0), honest(1)];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "future_timestamp_5s" => {
            let t = now + 5;
            let obs = [
                o(1, p[0], 7, t, d[0]),
                o(2, p[1], 7, t, d[1]),
                o(3, p[2], 7, t, d[2]),
            ];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "zero_price_source" => {
            let obs = [o(1, 0, 7, now, d[0]), honest(1), honest(2)];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "empty_observation_set" => {
            let obs: [RawObservation; 0] = [];
            aggregate_price(&obs, policy, &state, now).map(|_| ())
        }
        "over_ltv_borrow_71pct" => {
            // 1,000 XLM of collateral valued at the day's honest median close,
            // borrower asks for 71% of collateral value against a 70% LTV cap.
            let coll_value = value_e7_floor(1_000 * ONE, median3(p), 7)?;
            let borrow_value = coll_value * 7_100 / 10_000;
            check_borrow(
                coll_value,
                0,
                borrow_value,
                borrow_value,
                policy.max_total_debt_e7,
                policy.max_ltv_bps,
            )
        }
        other => panic!("unknown unsafe scenario {other}"),
    }
}

fn main() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .canonicalize()
        .expect("workspace root");
    let data_path = root.join("data").join("observations.json");
    let (days, total_days_in_file, dataset_generated_at) = load_days(&data_path);
    let policy = eval_policy();
    let live_policy = PricePolicy {
        max_staleness_secs: 60,
        ..eval_policy()
    };

    // ------------------------------------------------------------------
    // 1. Real prices: cross-venue dispersion, daily moves, snapshot checks
    // ------------------------------------------------------------------
    let mut spreads: Vec<i128> = Vec::new();
    let mut moves: Vec<i128> = Vec::new();
    let mut fresh_results: BTreeMap<String, u64> = BTreeMap::new();
    let mut stateful_results: BTreeMap<String, u64> = BTreeMap::new();
    let mut stateful_breaker_days: Vec<Value> = Vec::new();
    let mut prev_median: Option<i128> = None;
    let mut state = empty_state();

    // Legit operations evaluated on every day whose fresh snapshot yields a
    // price: three expected-accepted operations (closed-form borrow/withdraw
    // requests) and one boundary case the policy itself must reject.
    let mut legit = BTreeMap::<String, u64>::new();
    let mut legit_accept_cases = 0u64;
    let mut legit_accept_rejected = 0u64;
    let mut boundary_cases = 0u64;
    let mut boundary_matched = 0u64;

    for (idx, day) in days.iter().enumerate() {
        let obs = day.obs();
        let fresh = aggregate_price(&obs, &policy, &empty_state(), day.ts);
        match &fresh {
            Ok(_) => bump(&mut fresh_results, "accepted"),
            Err(e) => bump(&mut fresh_results, &format!("code_{}", *e as u32)),
        }
        spreads.push(spread_bps(day.close_e7));
        let med = median3(day.close_e7);
        if let Some(pm) = prev_median {
            moves.push((med - pm).abs() * 10_000 / pm);
        }
        prev_median = Some(med);

        // Stateful chain: the breaker compares each day against the last
        // *accepted* price (state only moves forward on acceptance).
        let res = aggregate_price(&obs, &policy, &state, day.ts);
        match &res {
            Ok(a) => {
                bump(&mut stateful_results, "accepted");
                state = PriceState {
                    last_price_e7: a.median_e7,
                    last_observed_at: a.observed_at,
                    initialized: true,
                };
            }
            Err(e) => {
                bump(&mut stateful_results, &format!("code_{}", *e as u32));
                if *e == RiskError::CircuitBreaker {
                    let prev = state.last_price_e7;
                    stateful_breaker_days.push(json!({
                        "date": day.date,
                        "day_index": idx,
                        "last_accepted_price_e7": prev,
                        "today_median_price_e7": med,
                        "move_bps": (med - prev).abs() * 10_000 / prev,
                    }));
                }
            }
        }

        let Ok(agg) = &fresh else { continue };
        let price = agg.median_e7;

        // Legit op 1: borrow at 60% LTV of a 70% cap.
        let coll_value = match value_e7_floor(1_000 * ONE, price, 7) {
            Ok(v) => v,
            Err(_) => {
                legit_accept_cases += 1;
                legit_accept_rejected += 1;
                bump(&mut legit, "collateral_value_error");
                continue;
            }
        };
        let capacity = coll_value * policy.max_ltv_bps as i128 / 10_000;
        let borrow_60 = capacity * 6_000 / 10_000;
        let r = check_borrow(
            coll_value,
            0,
            borrow_60,
            borrow_60,
            policy.max_total_debt_e7,
            policy.max_ltv_bps,
        );
        legit_accept_cases += 1;
        if r.is_ok() {
            bump(&mut legit, "borrow_at_60pct_ltv_accepted");
        } else {
            legit_accept_rejected += 1;
        }
        bump_code(&mut legit, &r);

        // Legit op 2: borrow at exactly the 70% LTV capacity boundary.
        let r = check_borrow(
            coll_value,
            0,
            capacity,
            capacity,
            policy.max_total_debt_e7,
            policy.max_ltv_bps,
        );
        legit_accept_cases += 1;
        if r.is_ok() {
            bump(&mut legit, "borrow_at_exact_ltv_capacity_accepted");
        } else {
            legit_accept_rejected += 1;
        }
        bump_code(&mut legit, &r);

        // Legit op 3: withdraw with debt, leaving collateral exactly at the
        // 80% liquidation-threshold boundary.
        let debt_value = coll_value * 6_000 / 10_000;
        let min_coll_after = (debt_value * 10_000 + 7_999) / 8_000;
        let r = check_withdraw(min_coll_after, debt_value, policy.liquidation_threshold_bps);
        legit_accept_cases += 1;
        if r.is_ok() {
            bump(&mut legit, "withdraw_to_exact_threshold_accepted");
        } else {
            legit_accept_rejected += 1;
        }
        bump_code(&mut legit, &r);

        // Policy boundary (not a false positive): the same withdrawal one e7
        // unit too far must be rejected with InsufficientCollateral (15).
        let r = check_withdraw(
            min_coll_after - 1,
            debt_value,
            policy.liquidation_threshold_bps,
        );
        boundary_cases += 1;
        if matches!(r, Err(RiskError::InsufficientCollateral)) {
            boundary_matched += 1;
            bump(&mut legit, "withdraw_one_unit_past_threshold_rejected");
        } else {
            bump(&mut legit, "withdraw_past_threshold_NOT_rejected");
        }
        bump_code(&mut legit, &r);
    }

    spreads.sort();
    moves.sort();
    let pct = |v: &Vec<i128>, p: f64| -> i128 {
        if v.is_empty() {
            0
        } else {
            v[((v.len() as f64 * p) as usize).min(v.len() - 1)]
        }
    };

    // ------------------------------------------------------------------
    // 2. Synthetic unsafe scenarios layered on real prices (live policy)
    // ------------------------------------------------------------------
    let mut unsafe_total = 0u64;
    let mut unsafe_rejected = 0u64;
    let mut unsafe_expected_match = 0u64;
    let mut unsafe_by_scenario: Vec<Value> = Vec::new();
    for sc in UNSAFE.iter() {
        let mut total = 0u64;
        let mut rejected = 0u64;
        let mut expected_match = 0u64;
        let mut codes: BTreeMap<String, u64> = BTreeMap::new();
        for day in days.iter() {
            let r = eval_unsafe(day, sc.name, &live_policy);
            total += 1;
            match err_code(&r) {
                Some(code) => {
                    rejected += 1;
                    bump(&mut codes, &format!("code_{code}"));
                    if code == sc.expected_code {
                        expected_match += 1;
                    }
                }
                None => bump(&mut codes, "accepted"),
            }
        }
        unsafe_total += total;
        unsafe_rejected += rejected;
        unsafe_expected_match += expected_match;
        unsafe_by_scenario.push(json!({
            "scenario": sc.name,
            "category": sc.kind,
            "expected_code": sc.expected_code,
            "cases": total,
            "rejected": rejected,
            "expected_code_matches": expected_match,
            "outcomes": codes,
        }));
    }

    let complete_days = days.len() as u64;
    let real_obs_count = complete_days * 3;
    let accepted_fresh = *fresh_results.get("accepted").unwrap_or(&0);
    let accepted_stateful = *stateful_results.get("accepted").unwrap_or(&0);
    let rejected_stateful = complete_days - accepted_stateful;

    let report = json!({
        "generated_by": "cargo run -p oracle-firewall --example dataset_eval",
        "dataset": {
            "path": "data/observations.json",
            "fetched_at": dataset_generated_at,
            "days_total_in_file": total_days_in_file,
            "days_with_all_three_venues": complete_days,
            "first_date": days.first().map(|d| d.date.clone()),
            "last_date": days.last().map(|d| d.date.clone()),
            "real_price_observations": real_obs_count,
            "venues": VENUES,
        },
        "classification": {
            "real": "daily close prices and XLM volume from Coinbase, Kraken and Binance (XLMUSDT treated as ~USD)",
            "synthetic": "all unsafe manipulations/attacks and the policy-boundary checks layered on top of real prices",
            "not_in_dataset": "USTRY / thin-market incident prices; covered separately by the incident trace fixture and contract tests",
        },
        "policy": {
            "cadence": "daily closes (evaluation policy uses max_staleness_secs = 86400; a 60 s policy is not applicable to daily candles)",
            "min_sources": policy.min_sources,
            "max_spread_bps": policy.max_spread_bps,
            "max_deviation_bps": policy.max_deviation_bps,
            "min_liquidity_depth_e7": policy.min_liquidity_depth_e7.to_string(),
            "max_price_change_bps": policy.max_price_change_bps,
            "max_ltv_bps": policy.max_ltv_bps,
            "liquidation_threshold_bps": policy.liquidation_threshold_bps,
        },
        "real_price_statistics": {
            "cross_venue_spread_bps": {
                "p50": pct(&spreads, 0.50),
                "p95": pct(&spreads, 0.95),
                "p99": pct(&spreads, 0.99),
                "max": spreads.iter().max().copied().unwrap_or(0),
            },
            "daily_move_bps": {
                "samples": moves.len(),
                "p50": pct(&moves, 0.50),
                "p95": pct(&moves, 0.95),
                "p99": pct(&moves, 0.99),
                "max": moves.iter().max().copied().unwrap_or(0),
            },
        },
        "real_snapshot_checks": {
            "fresh_state": {
                "cases": complete_days,
                "accepted": accepted_fresh,
                "outcomes": fresh_results,
            },
            "stateful_daily_chain": {
                "cases": complete_days,
                "accepted": accepted_stateful,
                "rejected": rejected_stateful,
                "false_positive_rate": rejected_stateful as f64 / complete_days as f64,
                "outcomes": stateful_results,
                "rejected_days": stateful_breaker_days,
                "interpretation": "With one snapshot per daily close, the 25% single-step circuit breaker rejects genuine large daily moves. This is the measured false-positive cost of the breaker at daily cadence; intraday syncing changes which moves are compared.",
            },
        },
        "legit_operations_on_real_prices": {
            "expected_accept_cases": legit_accept_cases,
            "expected_accept_rejected": legit_accept_rejected,
            "false_positive_rate": legit_accept_rejected as f64 / legit_accept_cases as f64,
            "boundary_cases_expected_rejected_by_policy": boundary_cases,
            "boundary_cases_matched": boundary_matched,
            "outcomes": legit,
            "note": "Three expected-accepted operations per priced day: borrow at 60% LTV, borrow at the exact 70% capacity boundary, withdrawal to the exact 80% liquidation-threshold boundary. A fourth case per day (one e7 unit past the withdrawal boundary) must be rejected with code 15 by the policy itself; it is not counted as a false positive.",
        },
        "unsafe_operations_on_real_prices": {
            "cases": unsafe_total,
            "rejected": unsafe_rejected,
            "expected_code_matches": unsafe_expected_match,
            "rejection_rate": unsafe_rejected as f64 / unsafe_total as f64,
            "by_scenario": unsafe_by_scenario,
            "note": "Synthetic faults layered on real daily prices with the last accepted price set to the day's honest median; a live 60 s staleness policy is used for the oracle checks. Boundaries of this dataset do not establish absence of false positives or false negatives outside it.",
        },
        "dataset_derived_case_count": {
            "real_snapshot_checks": complete_days * 2,
            "legit_expected_accept_operations": legit_accept_cases,
            "policy_boundary_operations": boundary_cases,
            "unsafe_operations": unsafe_total,
            "total": complete_days * 2 + legit_accept_cases + boundary_cases + unsafe_total,
        },
    });

    let evidence_dir =
        root.join(std::env::var_os("TEST_REPORT_DIR").unwrap_or_else(|| "evidence".into()));
    fs::create_dir_all(&evidence_dir).expect("create evidence dir");
    let out = evidence_dir.join("dataset_eval.json");
    fs::write(&out, serde_json::to_string_pretty(&report).unwrap() + "\n").expect("write report");
    println!("{}", serde_json::to_string_pretty(&report).unwrap());
    println!("wrote {}", out.display());
}
