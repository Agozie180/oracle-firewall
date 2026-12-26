# Hostile Final Audit

> **Historical audit.** Counts, publication status and owner decisions below describe the audited revision. As of 26 December 2026, the [public repository](https://github.com/Agozie180/oracle-firewall), [Vercel dashboard](https://oracle-firewall.vercel.app/) and [YouTube demo](https://youtu.be/h2cJSEkttzU) are available. See the [current review](REVIEW.md) and [mainnet archive findings](INCIDENT_ANALYSIS.md#mainnet-archive-checks) for subsequent evidence.

Audit date: **2026-12-21**. Scope: the whole repository at the commit that adds this document - Rust contracts, pure risk core, tests, evidence pipeline, verifier, dashboard, scripts, CI workflows and documentation - attacked with the question *"what would make a judge, an integrator or an attacker distrust or break this?"*. This is an internal adversarial review, **not** an external security audit. Earlier findings A-1..A-16 in [`AUDIT.md`](AUDIT.md) still stand; this document does not contradict them.

> **Historical snapshot.** Numbers and CI runs below are those observed on 2026-12-21 for this audit. The 2026-12-22 re-audit in [`RE_AUDIT.md`](RE_AUDIT.md) superseded the then-current counts with 71 dashboard checks and 228 README checks; the current README consistency check has since increased to 229. The latest CI run listed here is 51030733883 on `9f15c2b` (green, 2026-12-22), and does not verify later worktree changes.

## Classification key

| Class | Meaning |
|---|---|
| **CONFIRMED** | Reproduced or verified in the repository; includes fixed defects, documented design behaviours and accepted risks. Severity: Critical / High / Medium / Low / Info. |
| **NOT REPRODUCED** | Attack or defect hypothesis tested and not observed; evidence given. |
| **NEEDS OWNER DECISION** | Cannot or must not be resolved by a code change; owner must choose. |

Confirmed defects that were safe to fix in this change set **were fixed**, each with a regression check. Deployed contract code was **not** changed: the WASM hashes and the 141-check evidence manifest pin the deployed bytecode, so a contract change would require a fresh testnet deployment and a new evidence run. Contract-level findings are therefore documented with a fix plan for the next deployment.

---

## 1. CONFIRMED findings

### F-01 - Dashboard aborted rendering of evidence, lifetime and evidence-file sections (FIXED)

- **Severity:** High (for the demo's central claim: "verifiable evidence").
- **Location:** `apps/web/public/app.js` (`renderEvidenceStatic`) referenced `$('#verif-command')`; `apps/web/public/index.html` defines `id="verify-command"`.
- **Evidence:** In the browser the evidence rows rendered 0 of 10 and the lifetime rows 0 of 5, and `console` showed a null-reference error; the render chain stopped before the verification, lifetime and evidence-file sections. After the fix, all 10 evidence rows and 5 lifetime rows render and the browser console is clean.
- **Impact:** A judge opening the dashboard would not see the evidence-file hashes or the 30-day TTL panel; the page looked partially broken.
- **Correction:** Fixed the selector in `app.js`. Added `scripts/check-web.js`, which statically cross-checks every `$('#id')` / `getElementById('id')` / `data-copy-target` in `app.js` against `index.html` ids (60 html ids, 38 js-queried ids, 1 copy target, 0 missing).
- **Regression check:** `node scripts/check-web.js` -> `web check OK: 42 checks passed` at audit time (static id check + HTTP smoke test with `LIVE_CHECKS=0`; 71 checks after the 2026-12-22 re-audit). CI runs it in the `web` job.

### F-02 - Malformed percent-encoding in a URL returned 500 instead of 400 (FIXED)

- **Severity:** Low.
- **Location:** `apps/web/server.js:101-109` (was `const pathname = decodeURIComponent(url.pathname);`).
- **Evidence:** `GET /%E0%A4%A` threw `URIError: URI malformed`, caught by the outer handler, which answered `500 {"error":"internal_error"}` and logged a stack trace.
- **Impact:** Trivial denial-of-log-noise / wrong status for a client error; no data exposure.
- **Correction:** `decodeURIComponent` is wrapped in `try/catch` and returns `400 {"error":"invalid_path"}`.
- **Regression check:** `scripts/check-web.js` asserts `GET /%E0%A4%A` -> `400 invalid_path`, and traversal probes `/../package.json`, `/%2e%2e/package.json`, `/..%2fpackage.json`, `/assets/..%2f..%2fpackage.json` -> `404` with no `package.json` content.

### F-03 - README contained wrong error names, wrong synthetic scenario names, stale latency figures, mojibake and was truncated (FIXED)

- **Severity:** Medium (misleading documentation; the rules say claims judges cannot confirm count as not done, and wrong names would fail confirmation).
- **Location:** `README.md` (previous version, 217 lines, truncated after the benchmark table).
- **Evidence:** README named `QuorumNotMet`, `SourceDeviation`, `PriceDeviation` and `ZeroPrice`; the contracts and evidence use `InsufficientSources` (7), `ConflictingSources` (11), `CircuitBreaker` (12) and `NonPositivePrice` (2). Latency numbers did not match `evidence/manifest.json` (`p50_ms 3497`, `p95_ms 6017`, `min_ms 1236`, `max_ms 6475`). Box-drawing/arrow characters were corrupted. Integration, limitations, repository map and rubric sections were missing.
- **Impact:** A judge checking the README against the code would find discrepancies; the document was visibly incomplete.
- **Correction:** `README.md` fully rewritten from the evidence files; every number, id, name and hash is copied from `evidence/manifest.json`, `evidence/dataset_eval.json`, `evidence/benchmarks/local_bench.json`, `evidence/test_report.json` and `evidence/verification_report.json`.
- **Regression check:** `scripts/check-readme.js` (run in CI) asserts that the README contains the verifier summary numbers, every deployed contract id, the 10 key transaction hashes, the 141-check figure, and does **not** contain the retired wrong identifiers (`QuorumNotMet`, `SourceDeviation`, `PriceDeviation`, `ZeroPrice`, `SourceNotRegistered`), is pure ASCII (so no replacement characters or mojibake), and that every relative link target exists.

### F-04 - `borrow_checked` does not attest pool-level failures (`PoolRejected` 105 reverts) (CONFIRMED, documented, by design)

- **Severity:** Low / Info.
- **Location:** `crates/oracle-firewall/src/lib.rs:123-130` (`is_policy_rejection`), `551-561`, `1063-1071` (`map_pool`).
- **Evidence:** `is_policy_rejection` returns true for codes `<= 25`, `Paused` (107), `OracleUnavailable` (103), `InvalidOracleResponse` (104). `PoolRejected` (105) is not included, so `borrow_checked` returns `Err(PoolRejected)` and the transaction reverts. Covered by `crates/oracle-firewall/tests/policy.rs::pool_liquidity_shortfall_fails_closed_without_state_change`.
- **Impact:** A borrow blocked by pool illiquidity or a pool-side accounting error leaves no on-chain rejection receipt, unlike an oracle/policy rejection. No funds move (the whole transaction reverts), so this is a telemetry gap, not a safety gap.
- **Correction:** Documented in `INTEGRATION.md` §6 and `INVARIANTS.md` S-2 / non-invariant 7. Changing the contract now would invalidate the pinned WASM and evidence; next deployment could add a separate pool-failure event or return code.
- **Regression check:** existing `policy.rs` test above; no new code.

### F-05 - `liquidate` and `health` ignore the `collateral_enabled` / `borrow_enabled` flags (CONFIRMED, documented, by design)

- **Severity:** Low / Info.
- **Location:** `crates/oracle-firewall/src/lib.rs:624-628` (`liquidate` loads policies only), `721-781` (`health`), versus `958-965` (flags enforced in `approve_borrow`).
- **Evidence:** `liquidate` only requires a policy record and valid oracle data for both assets; a disabled asset's position can still be liquidated and reported by `health`.
- **Impact:** Deliberate wind-down behaviour: disabling borrowing must not trap existing borrowers in a position that can no longer be liquidated. Integrators must not treat the flags as "this asset is unpriceable".
- **Correction:** Documented in `INVARIANTS.md` R-4, R-6 and non-invariant list. No code change.
- **Regression check:** existing liquidation tests (`liquidation.rs`) cover healthy/underwater liquidation; no test asserts flag rejection on `liquidate` because that is not the intended behaviour.

### F-06 - `Stats.last_reject_code` is reset by `sync_price` and by any accepted operation (CONFIRMED, documented)

- **Severity:** Low.
- **Location:** `crates/oracle-firewall/src/lib.rs:344` (`sync_price`), `908` (`record_accepted`).
- **Evidence:** On testnet final stats are `accepted 7, rejected 4, price_syncs 3, last_reject_code 8`; any later accepted operation would zero the field.
- **Impact:** Monitoring that reads `last_reject_code` alone loses the previous rejection; it is "last outcome code", not a history. `Stats.rejected` and the `fw,rejected` events are the durable record.
- **Correction:** Documented in `INVARIANTS.md` non-invariant 8 and `INTEGRATION.md` §7 (index events). No code change (would invalidate pinned evidence).
- **Regression check:** existing `flow.rs::sync_price_rules_boundaries_and_stats` and verifier `state.*` checks.

### F-07 - Registry `publish` aborts with a panic for an unregistered `source_id` (CONFIRMED, accepted)

- **Severity:** Low.
- **Location:** `crates/oracle-registry/src/lib.rs:145-149` (`unwrap_or_else(|| panic_with_error!(&env, RegistryError::SourceNotRegistered))`).
- **Evidence:** Source inspection: `publish` with an unknown `source_id` panics with `SourceNotRegistered` (4) instead of returning `Err(RegistryError::SourceNotRegistered)`. Direct registry calls only; the firewall never calls `publish`.
- **Impact:** Fails closed (the transaction reverts, no state change) but a client receives a host trap rather than a typed `Result` error, and the contract's own doc comment says it returns `Result`. No path to fund loss.
- **Correction:** Not fixed in this change set: the deployed registry WASM is pinned in the manifest and the E2E evidence was produced from this source. Next deployment: `let registered: Address = env.storage().instance().get(...).ok_or(RegistryError::SourceNotRegistered)?;` plus a test in `policy.rs`. Recorded as accepted testnet risk.
- **Regression check:** none added (contract frozen); recorded here and in `AUDIT.md` addendum below.

### F-08 - `/api/live?refresh=1` is an unauthenticated cache-bypass that performs outbound reads (CONFIRMED, accepted)

- **Severity:** Info (Low if the server is bound to a public interface).
- **Location:** `apps/web/server.js:122-127`, `apps/web/lib/live.js` (`checkLive`), `.env.example`.
- **Evidence:** Any client can call `GET /api/live?refresh=1` and force up to four outbound HTTPS requests (testnet RPC, testnet Horizon, mainnet Horizon). Default bind is `127.0.0.1`, so only local users can reach it; `LIVE_CACHE_MS` (default 20 s) bounds normal refresh traffic.
- **Impact:** If the owner exposes the server with `HOST=0.0.0.0` without a proxy, a third party could use it as a low-volume request amplifier against the public Stellar endpoints.
- **Correction:** Documented in `.env.example`, `DEMO.md`, `HACKATHON_REQUIREMENTS.md` (OD-2) and `IMPLEMENTATION_PLAN.md` risk table: bind to loopback, or place a rate-limited reverse proxy in front. No code change needed for the default deployment.
- **Regression check:** `scripts/check-web.js` asserts `/api/live` returns `disabled: true` when `LIVE_CHECKS=0` (offline CI).

### F-09 - Manifest `T0` naming differs from the replay narrative (CONFIRMED, documentation only)

- **Severity:** Low.
- **Location:** `evidence/manifest.json` -> `historical_incident.historical_assumptions[0]` vs `reconstruction_methodology`.
- **Evidence:** `historical_assumptions[0]` defines `T0 = 1,771,719,600` as the timestamp of the **last** trace observation (00:20:00 UTC); the replay text says honest syncs at `t0`/`t0+300` and inflated prints at `t0+600`/`t0+900`, where `t0` is the **first** observation (00:05:00 UTC = 1,771,718,700). The explicit timestamp table in the manifest and the fixture test are unambiguous and correct; only the label `T0` is overloaded.
- **Impact:** A careful reader could momentarily think the replay prints are shifted by 15 minutes. No data or test error.
- **Correction:** Explained in `INCIDENT_ANALYSIS.md` §2 note. The manifest was **not** hand-edited (it is generated by `tools/build-manifest.js` and its contents are what the verifier pins). Next manifest generation should rename the field to `last_trace_observation_unix`.
- **Regression check:** `crates/oracle-firewall/tests/incident.rs::trace_fixture_matches_documented_provenance`.

### F-10 - Invalid `LIVE_CACHE_MS` silently disabled the live cache (FIXED)

- **Severity:** Info.
- **Location:** `apps/web/lib/live.js` (`checkLive`).
- **Evidence:** `Number('abc')` -> `NaN`; `Date.now() - cache.at < NaN` is always false, so every request performed fresh outbound reads.
- **Impact:** Accidental extra load on public RPC/Horizon endpoints if an operator sets a non-numeric value.
- **Correction:** `checkLive` validates `LIVE_CACHE_MS` and falls back to 20,000 ms when it is not a finite non-negative number.
- **Regression check:** `node --check apps/web/lib/live.js` + `scripts/check-web.js`; the fallback is a pure default expression and does not alter the cache-hit path for valid values.

### F-11 - Accepted production risks carried from `AUDIT.md` (CONFIRMED as accepted, not fixed)

These are confirmed properties of the prototype and are intentionally **not** fixed in the hackathon timebox. Each is disclosed in the README, UI and `LIMITATIONS.md`.

| ID | Severity (production) | Finding | Where | Why not fixed now |
|---|---|---|---|---|
| F-11a | High | Single admin key controls registry, firewall policy/oracle/pause and pool guard (A-1) | `oracle-firewall/src/lib.rs:253-323`, `oracle-registry/src/lib.rs:99-183`, `lending-pool/src/lib.rs:96-108` | Role separation/multisig/timelock is an architectural change requiring redeploy; disclosed as not production-ready |
| F-11b | High if listed during manipulation | First observation has no circuit-breaker baseline (A-2) | `guard-core/src/lib.rs:362` (`if state.initialized`) | Needs listing policy / initial LTV ramp; limitation test exists |
| F-11c | Medium | Gradual inflation in steps under the breaker passes (A-3); 26 x +20% reaches ~100x and borrow is accepted if exposure cap allows | `guard-core/src/lib.rs:362-376` | Needs TWAP / cumulative-drift control; limitation test exists |
| F-11d | Medium | `liquidity_depth_e7` is self-reported (A-4) | `oracle-registry/src/lib.rs:134-183`, `guard-core/src/lib.rs:276-279` | Needs an independent depth source |
| F-11e | Low | Registry accepts a non-monotonic (older) timestamp overwrite (A-5) | `oracle-registry/src/lib.rs:134-183` | Stale data is rejected at use time (`StaleObservation` 8); future data fails the call |
| F-11f | Low | A trapping oracle aborts the transaction (fail-closed) instead of a structured error (A-6) | `oracle-firewall/src/lib.rs:841-892`; `adversarial.rs` | Fail-closed is the safe outcome; host traps cannot be caught in Soroban |
| F-11g | Info | `borrow_checked` mutates stats and emits an event on rejection, whereas strict `borrow` reverts (A-7) | `oracle-firewall/src/lib.rs:532-577` | Intended difference between the two modes; documented |
| F-11h | Info | `deposit` and `repay` are not guard-gated (A-8) | `oracle-firewall/src/lib.rs:367-397`; pool `repay` | Only make positions safer; repay must remain available when paused |
| F-11i | Low | `sync_price` is permissionless (A-9) | `oracle-firewall/src/lib.rs:335-365` | By design: anyone can advance the accepted price only within policy/breaker; costs the caller fees |
| F-11j | Info | Testnet uses 300 s staleness (contracts default 60 s) and custom test SACs (A-11) | `evidence/manifest.json` `testnet_policy` | Disclosed; 60 s boundary tested in `policy.rs`/`replay.rs` |
| F-11k | Low (testnet only) | Unencrypted testnet keys in gitignored `testnet-keys/keys.json` (A-12) | not tracked by git | Testnet-only keys with no value; never commit |
| F-11l | Medium (mitigated) | RPC prunes evidence around 2026-12-27; TTL must remain >= 30 days for the verifier (A-13) | `tools/verify-evidence.js` section 7, `evidence/ttl_extension.json` | Mitigated: TTL extended to 60 days, raw RPC outcomes archived and hash-pinned; re-run `tools/extend-evidence-ttl.js` if needed |
| F-11m | Info | Incident tx attribution and loss figures are third-party (A-14) | `evidence/manifest.json` `attribution_caveat`, `reported_impact` | Explicitly labelled; verifier checks tx facts only |
| F-11n | Low | Verifier depends on the same public RPC/Horizon infrastructure (A-15) | `tools/verify-evidence.js` | Inherent to a public-chain verifier; archive + manifest pinning reduce dependence |
| F-11o | Info | Verifier checks the fixed manifest; it does not rebuild the test report from the current tree (A-16) | `tools/verify-evidence.js` | CI runs the tests separately; manifest records `source_commit` |

### F-12 - Dashboard report read two evidence fields under the wrong shape (FIXED)

- **Severity:** Medium (one displayed metric was wrong; the rules say claims judges cannot confirm count as not done).
- **Location:** `apps/web/lib/report.js:723` (`unsafe_expected_code_matches: bench.micro_scenarios.unsafe.expected_code_matches`) and `apps/web/lib/report.js:775-784` (`archive.entries.length` on the keyed `rpc_archive.json` `entries` object).
- **Evidence:** `evidence/benchmarks/local_bench.json` stores the count as `micro_scenarios.unsafe.code_matches_expected` (17); the old lookup produced `undefined`, which `fmtInt` in `app.js` turns into `0`. The metrics panel would therefore have read "0 expected-code matches" next to "17 / 17 unsafe operations rejected", understating the bench sanity matrix. Separately, `evidence/rpc_archive.json` `entries` is an object keyed by transaction label (10 keys), so `.length` was `undefined`; `/api/report` exposed `evidence.archive.entries: undefined` (not currently rendered in the browser, but a wrong API shape).
- **Impact:** A visible misleading number in the metrics section and a missing API field; no on-chain or evidence-file data was affected (the committed JSON files were correct).
- **Correction:** Read `code_matches_expected`; count the archive entries with `Object.keys(...).length` when `entries` is an object. A walker over the full `/api/report` object now finds 0 `undefined` and 0 `NaN` values.
- **Regression check:** `scripts/check-web.js` asserts `/api/report` carries `legit_cases 10`, `legit_accepted 10`, `unsafe_cases 17`, `unsafe_rejected 17`, `unsafe_expected_code_matches 17` and `evidence.archive.entries === 10`. Also `scripts/check-readme.js` asserts the 17/17 micro result against `local_bench.json`.

### F-13 - CI WASM build step omitted `STELLAR_CLI_VERSION` and would have failed (FIXED)

- **Severity:** Medium (for the repository's own quality claims: the new CI workflow would have gone red on its first run).
- **Location:** `.github/workflows/ci.yml` rust job, step "WASM artifacts build"; also `docs/INTEGRATION.md` build snippet.
- **Evidence:** Running the workflow's commands locally (`cargo rustc -p oracle-registry --target wasm32v1-none --release --crate-type cdylib`) exited 101: `error: soroban-sdk requires stellar-cli v30.0.0+ to build a contract`. The soroban-sdk 30.1.0 `build.rs` reads `STELLAR_CLI_VERSION` for wasm targets; `docs/METHODOLOGY.md` section 7 already set it, the CI draft did not.
- **Impact:** The `rust` CI job would have failed at the WASM step even though tests passed; the integration guide's copy-paste build commands would also have failed.
- **Correction:** Set `STELLAR_CLI_VERSION: "30.1.0"` on the WASM step in `ci.yml` and `export STELLAR_CLI_VERSION=30.1.0` in `docs/INTEGRATION.md`.
- **Regression check:** Re-ran all three WASM builds locally with `STELLAR_CLI_VERSION=30.1.0`: exit 0, and the resulting SHA-256 hashes match `artifacts/wasm/` and the manifest byte-for-byte (`a68c7a56...` registry, `c13db70b...` pool, `b29c495a...` firewall). The first GitHub `ci` run (50817212235, 2026-12-21) passed the full rust job including the WASM builds.

---

## 2. NOT REPRODUCED (hypotheses tested and rejected)

| ID | Hypothesis | How it was tested | Result |
|---|---|---|---|
| N-1 | A non-guard caller can bypass the firewall by calling `lending-pool.borrow`, `withdraw_collateral` or `liquidate` directly | `crates/oracle-firewall/tests/auth.rs` (4 tests); testnet E2E submitted two direct bypass attempts from the attacker key | **NOT REPRODUCED** - pool `require_guard` rejects; both testnet bypass transactions landed `FAILED` (`8f6e243d...` ledger 6,347,530 and `1cbd5793...` ledger 6,347,531) with no firewall or pool event, no balance change |
| N-2 | One compromised or thin source can move the accepted price | `incident.rs::single_compromised_source_is_rejected_by_median_deviation_and_spread`; dataset scenarios `single_source_pump_2x/10x/100x`, `single_source_dump_1000x`, `one_thin_source` across 721 real days | **NOT REPRODUCED** - rejected with `ConflictingSources` (11) or `InsufficientLiquidity` (10) in every case; median + spread/deviation caps hold |
| N-3 | Stale, future-dated or zero-timestamp observations are accepted | `unit.rs::aggregate_rejects_future_and_zero_timestamps`, `policy.rs::staleness_boundary_60_accepted_61_rejected`, dataset `stale_61s`, `future_timestamp_5s`; testnet `protected_borrow_with_301s_stale_xlm` | **NOT REPRODUCED** - rejected codes 8, 9, 25; testnet tx rejected code 8 |
| N-4 | A mis-scaled or zero-price source is accepted | `policy.rs::decimals_normalization_mixed_scales_and_wrong_scale_source`; dataset `mis_scaled_source_decimals_0`, `zero_price_source` | **NOT REPRODUCED** - rejected codes 2, 3, 22 as applicable; mixed scales normalise correctly |
| N-5 | An oracle outage or maintenance window falls back to a stale/last price | `adversarial.rs` (4 tests incl. every error mode, wrong return type, non-contract oracle, trapping oracle); testnet maintenance phase | **NOT REPRODUCED** - fail-closed with `OracleUnavailable` (103) / `InvalidOracleResponse` (104); testnet tx rejected code 103 and recovered only after maintenance ended and fresh data was published |
| N-6 | An over-LTV borrow or an exposure-cap breach slips through at the boundary | `policy.rs::ltv_capacity_boundary_is_exact`, `exposure_cap_boundary_and_admin_raise`; dataset `over_ltv_borrow_71pct` (721 cases), 721 policy-boundary cases; testnet honest-price 150k USDC borrow against 100k USTRY | **NOT REPRODUCED** - rejected code 15 (or 16 for exposure); exact-capacity cases accepted |
| N-7 | A rejected operation moves funds or changes price state | `flow.rs::borrow_checked_records_rejection_without_moving_funds_and_then_accepts`; `liquidation.rs::liquidation_rejections_are_specific_and_side_effect_free`; randomized invariants after every step (`replay.rs`, 1,200 steps); verifier `outcome.*` and `state.*` checks | **NOT REPRODUCED** - rejected `borrow_checked` emits only `fw,rejected`, increments `Stats.rejected`, no pool event, no balance change; testnet attacker USDC from protected pool = 0 |
| N-8 | Liquidation seizes too much or lets a healthy position be liquidated | `unit.rs::is_liquidatable_boundaries`, `liquidation.rs::liquidation_rejections_are_specific_and_side_effect_free`, `liquidation_flow_bonus_math_and_pool_accounting`; testnet simulation of healthy liquidation | **NOT REPRODUCED** - healthy liquidation rejected code 17; seize = ceil(ceil(20 x 1.05) x 10^7 / 1,223,104) = 171.6943122 XLM, independently re-derived by `tools/build-manifest.js` and checked by the verifier |
| N-9 | Arithmetic overflow or rounding in the borrower's favour | `unit.rs::pow10_boundaries`, `value_accepts_maximum_supported_amounts`, `value_floor_and_ceil_rounding`, `liquidation_seize_value_rounds_up`, `seize_collateral_amount_ceils`; `policy.rs::overflow_and_absurd_values_fail_closed`, `rounding_floors_collateral_and_ceils_debt`; 13 properties x 256 random cases (`properties.rs`) | **NOT REPRODUCED** - all arithmetic checked; overflow returns code 13; rounding is conservative |
| N-10 | An unauthorised admin/publisher/user action succeeds | `auth.rs` (4 tests); `policy.rs::registry_validates_publish_inputs`, `repay_is_direct_unconditional_and_capped_at_debt` | **NOT REPRODUCED** - `require_auth` enforced on every privileged entry point; publisher cannot write under another `source_id` (`NotPublisher` 5) |
| N-11 | Evidence or benchmarks are fabricated, stale or hard-coded in the UI | Re-ran `node scripts/check-web.js`; read `tools/verify-evidence.js`, `tools/build-manifest.js`, `tools/archive-rpc-evidence.js`; verifier re-hashes WASM against chain, re-reads transactions, balances, stats, liquidity, TTLs and mainnet txs | **NOT REPRODUCED** - report is built at request time from committed evidence; live panels come only from live reads (errors shown as errors); verifier passed 141/141 against live chain on 2026-12-21 |
| N-12 | Secrets are committed or served | `.gitignore` excludes `testnet-keys/` and `.env*` except `.env.example`; `scripts/check-web.js` asserts `/api/report` contains no `private_key` / `secret_key`; `git ls-files` reviewed | **NOT REPRODUCED** - no key files tracked; `.env.example` holds only non-secret settings |
| N-13 | The dashboard can be made to read files outside `apps/web/public` | `scripts/check-web.js` traversal probes (`/../package.json`, `/%2e%2e/package.json`, `/..%2fpackage.json`, `/assets/..%2f..%2fpackage.json`) | **NOT REPRODUCED** - `resolveStatic` resolves and checks the prefix; all probes return 404 JSON |
| N-14 | The first-observation gap is an exploitable defect beyond the disclosed limitation | `unit.rs::first_observation_has_no_circuit_breaker`, `incident.rs::limitation_first_observation_has_no_circuit_breaker` | **NOT REPRODUCED as a hidden defect** - it is a real, confirmed limitation (F-11b): on the first observation the breaker has no baseline and only quorum, depth floor and LTV apply. It is tested, shown in `LIMITATIONS.md` §1.1 and the UI, and listed as High for production |
| N-15 | Gradual inflation is prevented | `incident.rs::limitation_sustained_gradual_inflation_passes_step_circuit_breaker` | **NOT REPRODUCED as prevention** - it is a real, confirmed limitation (F-11c): 26 steps of +20% pass the 25% breaker. Disclosed in README, UI and `LIMITATIONS.md`; not claimed as prevented |

---

## 3. NEEDS OWNER DECISION

| ID | Decision | Why it matters | Options | Default (no action) |
|---|---|---|---|---|
| OD-1 | **Repository visibility** | DoraHacks rules require a **public** GitHub/GitLab/Bitbucket repository; `gh repo view` reports `isPrivate: true` for `Agozie180/oracle-firewall`. The owner earlier instructed the repo must stay private. | (a) Make public before 2026-12-29 20:00 UTC (command in `HACKATHON_REQUIREMENTS.md` §4); (b) keep private and accept ineligibility | **Keep private** - no visibility change is made by this repository |
| OD-2 | Hosted demo link vs local run | Rules accept either a live link or clear run instructions. Local run is zero-dependency. | (a) Local only; (b) host behind a rate-limited reverse proxy (see F-08) | Local only |
| OD-3 | Optional demo video | Rules say video is optional. | (a) Record 2-4 min from `DEMO.md`; (b) skip | Skip |
| OD-4 | Evidence TTL renewal near the deadline | TTL extended to 60 days on 2026-12-21; verifier requires >= 30 days remaining. If verification happens after ~2027-01-20, or if testnet state changes, the verifier may fail honestly. | Re-run `node tools/extend-evidence-ttl.js` then `node tools/verify-evidence.js` and commit the refreshed report | Renew only if the verifier reports TTL < 30 days |
| OD-5 | Mainnet deployment / production use | This is an unaudited pre-audit prototype. | (a) Keep on testnet; (b) fund audit and production hardening per `IMPLEMENTATION_PLAN.md` §4 | Keep on testnet; not production-ready |

---

## 4. What was re-run for this audit

| Check | Command | Result |
|---|---|---|
| JS syntax | `node --check` on `apps/web/server.js`, `apps/web/lib/report.js`, `apps/web/lib/live.js`, `apps/web/public/app.js`, `scripts/check-web.js`, `scripts/check-readme.js`, `tools/*.js` | Passed on 2026-12-21 (all exit 0) |
| Dashboard offline checks | `node scripts/check-web.js` | 42/42 checks passed at audit time (71/71 after the 2026-12-22 re-audit) |
| README consistency | `node scripts/check-readme.js` | 227/227 checks passed at audit time (228/228 after the 2026-12-22 re-audit) |
| Rust workspace tests | `cargo test --workspace -- --test-threads=1` | Re-run 2026-12-21: **100 passed, 0 failed, 0 ignored** (replay suite 272 s); examples build exit 0. Same result as `evidence/test_report.json` from the recorded run |
| WASM build reproduction | `STELLAR_CLI_VERSION=30.1.0 cargo rustc -p <crate> --target wasm32v1-none --release --crate-type cdylib` | Exit 0 for all three crates; SHA-256 matches `artifacts/wasm/` and the manifest (`a68c7a56...`, `c13db70b...`, `b29c495a...`) |
| Live chain verification (local) | `node tools/verify-evidence.js` | 141/141 passed on 2026-12-21 (see `evidence/verification_report.json`) |
| GitHub Actions `ci` | Run 50817212235 on `main` (2026-12-21T14:01:43Z-14:09:33Z) | **Success**: all three jobs green - Evidence tooling syntax, Demo dashboard offline checks, Rust workspace tests (tests, examples build, WASM builds) |
| GitHub Actions `verify-evidence` | Run 50817361156 on `main` (`workflow_dispatch`, 2026-12-21T14:02:31Z-14:03:07Z) | **Success**: `VERIFIED: 141/141 checks passed` against live endpoints from GitHub's runner; report artifact uploaded (10,180 bytes) |

CI workflows `.github/workflows/ci.yml` and `.github/workflows/verify-evidence.yml` were added in this change set; both ran on GitHub on 2026-12-21 and passed (runs 50817212235 and 50817361156). The only annotations were non-failing Node.js 20 deprecation warnings for `actions/checkout@v4` and `actions/setup-node@v4`.

## 5. Audit verdict

- No critical or high-severity defect was found in the **contracts** that is exploitable within the disclosed model; the two high-severity production risks (single admin key, first-observation baseline) are architectural and disclosed.
- Five real defects in the new dashboard/README/CI work (F-01, F-02, F-03, F-12, F-13) and one informational defect (F-10) were found and fixed before commit, each with a regression check.
- Six confirmed behaviours/limitations (F-04 to F-09) are documented rather than changed because the deployed WASM and evidence pin the contract bytecode, or because they are deliberate design choices.
- Fifteen attack hypotheses were tested and **not reproduced**.
- The project remains an **unaudited testnet prototype**, not production-ready, and makes no claim that the original exploit would have been prevented. Both GitHub Actions workflows ran green on 2026-12-21 (runs 50817212235 and 50817361156, the latter re-verifying 141/141 checks live from GitHub's runner). The blocking submission item is the owner's repository-visibility decision (OD-1).
