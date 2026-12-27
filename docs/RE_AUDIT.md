# Re-Audit, End-to-End Retest, Breakage Analysis and Score

> **Historical audit.** Counts, publication status and owner decisions below describe the audited revision. As of 26 December 2026, the [public repository](https://github.com/Agozie180/oracle-firewall), [Vercel dashboard](https://oracle-firewall.vercel.app/) and [YouTube demo](https://youtu.be/h2cJSEkttzU) are available. See the [current review](REVIEW.md) and [mainnet archive findings](INCIDENT_ANALYSIS.md#mainnet-archive-checks) for subsequent evidence.

Audit window: **2026-12-21 14:20 UTC to 2026-12-22 10:10 UTC**. Scope: the repository at `785d6dd` (Rust contracts, pure risk core, tests, testnet evidence, verifier, dashboard, scripts, CI, documentation), re-read end to end, re-tested against the live Stellar testnet and mainnet Horizon, and attacked with the question: *what breaks it, what is the score, and what can be fixed without invalidating the pinned testnet evidence?*

This is an **internal self-audit**, not an independent security audit and not formal verification. It follows [`FINAL_AUDIT.md`](FINAL_AUDIT.md) and [`AUDIT.md`](AUDIT.md); earlier findings still stand unless this document says otherwise. No third-party protocol was targeted, no mainnet transaction was signed, and no secret is printed here.

## Post-audit deployment update (2026-12-22)

The earlier post-audit note about local source changes awaiting redeployment is superseded by a fresh testnet deployment and full E2E evidence cycle recorded on 2026-12-22. The current manifest pins the rebuilt registry and lending-pool WASM, and the current verifier report confirms all three local WASM hashes match the manifest and chain. The E2E run recorded 126/126 assertions, 32/32 expected-vs-actual checks, and 112 submitted transactions (plus one simulation-only rejection record). This establishes the current deployment/evidence relationship; it does not remove the design limitations or findings below. See `evidence/testnet_e2e.json`, `evidence/manifest.json`, `evidence/ttl_extension.json` and `evidence/verification_report.json` for the exact records.

## 0. Verdict at a glance

| Question | Answer |
|---|---|
| Are there new confirmed defects? | **Yes: 9 dashboard/server defects (N-01..N-09)**, all fixed in this pass with regression checks. No new arithmetic, accounting or access-control defect was found in the deployed contract source during this read-through. |
| Is the evidence still live and verifiable? | **Yes, at the latest recorded run.** `node tools/verify-evidence.js` -> **141 / 141 checks passed** on 2026-12-22T18:46:39.563Z; 20 / 20 storage entries live, minimum remaining TTL **59.95 days** at ledger 6,388,307. |
| Do the recorded tests still pass? | **Yes.** `cargo test --workspace -- --test-threads=1` -> **100 passed, 0 failed, 0 ignored** (9 suites, recorded run 455.7 s, 25,410 layered cases). Rust source was not changed in this pass. |
| Offline checks after fixes | `node scripts/check-web.js` -> **71 checks passed** (was 42 before this pass); `node scripts/check-readme.js` -> **229 checks passed** in the audited worktree. |
| Live browser run | Chromium via the in-app browser, console errors **0**; live read of 10 / 10 key transactions, both mainnet incident transactions `SUCCESS` on Horizon, 20 / 20 TTL entries. |
| Self-assessed hackathon score | **72 / 100** against the published DoraHacks rubric (Working product 22/30, Innovation 17/25, Market fit 17/25, Code quality 16/20). This is a self-score, not an official judging result. |
| GO / NO-GO | **GO** for a no-funds Stellar testnet prototype and evidence demo. **NO-GO** for production / mainnet / real funds. **NO-GO for DoraHacks submission as the repository stands**, because it is private and OD-1 (make it public) is an unresolved owner decision; submission deadline is **2026-12-29 20:00 UTC**. |

The biggest real-world limitations are not bugs in the code; they are the deployed design boundaries listed in section 3: a quorum-wide or gradual price drift can still pass, a tripped breaker has no automatic recovery, one admin key controls everything, and the firewall only protects pools that route through it. Do not claim the original February 2026 exploit would have been prevented.

---

## 1. What was re-run, with actual results

All commands were run in `C:\Users\USER\stellar-oracle-firewall` (Node v24.15.0, cargo/rustc 1.100.1, Windows). Results below are copied from this audit's output, not from earlier documents.

| Check | Command | Result |
|---|---|---|
| Independent evidence verifier | `node tools/verify-evidence.js` | Exit 0, `VERIFIED: 141/141 checks passed` at 2026-12-22T18:46:39.563Z. The report, generated after the fresh deployment and E2E cycle, records the current WASM hashes and live ledger values. |
| Informational verifier notes | (inside report) | Two `result_meta_bytes_equal_informational` checks read `false`; they are explicitly informational and do not gate. They vary with RPC response serialization and were `true` on 2026-12-21. The gating checks (envelope, result XDR, return values, events, state, balances, TTL, Horizon anchors) all passed. |
| Full Rust suite | `cargo test --workspace -- --test-threads=1` | Historical audit-window result: **100 passed / 0 failed / 0 ignored** (13 + 41 + 4 + 4 + 8 + 5 + 6 + 17 + 2). The audited worktree has additional changes and must be re-run before treating this as current verification. |
| Dashboard offline checks | `node scripts/check-web.js` | **71 / 71 passed** after fixes (was 42 / 42 before this pass). Includes static id cross-check, HTTP smoke tests, non-canonical path tests, manifest/verifier parity checks, and an offline fake-fetch test of live-read coalescing and forced-refresh cooldown. |
| README consistency | `node scripts/check-readme.js` | Audit run: **229 / 229 passed** (README values checked against current evidence). |
| WASM reproducibility | `STELLAR_CLI_VERSION=30.1.0 cargo rustc -p <crate> --target wasm32v1-none --release --crate-type cdylib` | Rebuilt all three contracts from the current source into `target/wasm32v1-none/release`; each rebuilt file's SHA-256 exactly matched its `artifacts/wasm/` counterpart. The 141-check verifier separately confirmed the artifact hashes against the manifest and live testnet. |
| Dashboard live probe (fresh server on 127.0.0.1:4199, 2026-12-22T10:06:50Z) | `GET /api/report`, `GET /api/live`, `?refresh=1` | `/api/report`: 200, 167,283 bytes, 0 `undefined`/`NaN`, 389 ms cold. `/api/live` fresh: **1,678 ms**, `cached:false`, RPC healthy, latest ledger 6,382,071, TTL ok, 10/10 key txs, both historical Horizon reads `SUCCESS` at ledgers 61,340,384 and 61,340,408 and testnet RPC `NOT_FOUND` (expected). Cached read: 7 ms. Three concurrent `?refresh=1`: **608 ms total, one outbound snapshot, all three `cached:false`**; immediate next forced refresh: 9 ms, `cached:true`. |
| Static headers / path canonicalization | `HEAD /`, `HEAD /app.js`, non-canonical paths | `HEAD /`: 200, `content-type: text/html; charset=utf-8`, `cache-control: no-cache`. `HEAD /app.js`: 200, `text/javascript; charset=utf-8`, `no-cache`. `/APP.JS`, `/app.js/`, `/Index.html`, `/Assets/logo.svg`, `/assets/` now all **404** (before the fix `/APP.JS` and `/app.js/` returned 200 on Windows). |
| Browser render | In-app Chromium during the original audit window | Historical observation: console errors 0; the then-recorded hero showed `141 / 141`, `125 / 125`, `112`, `0 vs 150,000`. It predates the current E2E evidence; current screenshots are regenerated from the local dashboard by `scripts/capture-demo.js`. |
| GitHub Actions (before this pass) | Remote runs on `68a5b12` / `785d6dd` | `ci` runs 50817212235 and 50818956743 green (all 3 jobs); `verify-evidence` run 50817361156 green from the GitHub runner (`VERIFIED: 141/141 checks passed`, artifact uploaded). Only non-failing Node 20 deprecation annotations. |
| GitHub Actions (after this pass) | `ci` run 51030733883 on commit `9f15c2b` | **Success**, all 3 jobs green (Rust workspace tests, Demo dashboard offline checks, Evidence tooling syntax), 2026-12-22T10:11:04Z to 10:12:53Z; only non-failing Node 20 deprecation annotations. A later documentation/screenshot commit triggers its own `ci` run; confirm it on the current HEAD before submitting. |

What was **not** repeated: `tools/e2e-testnet.js`. Re-running it would deploy new contracts, spend testnet fees and replace the manifest-pinned evidence and TTL extension. The recorded run is instead re-verified live on every verifier run (141 / 141 above).

---

## 2. New findings from this re-audit (all fixed)

Classification: **CONFIRMED** = observed in source, test output or browser/HTTP probe. All nine were safe to fix without touching contract source or the pinned evidence manifest.

| ID | Severity | Class | Status |
|---|---|---|---|
| N-01 | Low | CONFIRMED | FIXED |
| N-02 | Low | CONFIRMED | FIXED |
| N-03 | Low | CONFIRMED | FIXED |
| N-04 | Low (hosted exposure) | CONFIRMED | FIXED |
| N-05 | Low | CONFIRMED | FIXED |
| N-06 | Info | CONFIRMED | FIXED |
| N-07 | Info | CONFIRMED | FIXED |
| N-08 | Info | CONFIRMED | FIXED |
| N-09 | Low / Medium (judge-visible) | CONFIRMED | FIXED |

### N-01 - Dashboard p95 latency disagreed with the manifest (FIXED)

- **Location:** `apps/web/lib/report.js:549-555` (`pct()`), now line 551.
- **Evidence:** Before the fix, `/api/report` returned `p95_ms: 6024` while `evidence/manifest.json` and the README say `6017` (samples 112, p50 3497 matched). `pct()` used `ceil(p/100*n)-1`; `tools/build-manifest.js` uses the manifest convention `floor(p/100*(n-1))`.
- **Impact:** A judge comparing the dashboard with the manifest sees two different "measured" p95 values for the same 112 transactions. Small, but it is exactly the kind of mismatch the rubric treats as an unconfirmed claim.
- **Correction:** `pct()` now uses the same floor index as the manifest. `/api/report` returns `p95_ms: 6017`, `p50_ms: 3497`, `min 1236`, `max 6475`.
- **Regression check:** `check-web.js` compares dashboard latency `samples`, `p50_ms` (manifest `median_ms`) and `p95_ms` with `evidence/manifest.json`. Source: 71 / 71 checks passed after the fix.

### N-02 - Final firewall counters were hard-coded in the dashboard report (FIXED)

- **Location:** `apps/web/lib/report.js` failure-scenario `stats` array (was literal `Accepted 7 / Rejected 4 / Price syncs 3 / Last reject code 8`), now `report.js:117-124` and `:466-473`.
- **Evidence:** The "Final counters" step said the values were "re-read live from the firewall contract by the verifier", but `report.js` emitted literals. They happened to equal the current live values (`accepted 7, rejected 4, price_syncs 3, last_reject_code 8`), so no wrong number was displayed today.
- **Impact:** Latent evidence-drift bug: any future evidence refresh or verifier re-read that changed the counters would leave stale text on the scenario while the Evidence panel showed new values.
- **Correction:** `report.js` now reads `state.firewall_stats` from `evidence/verification_report.json` (`details.live`, falling back to `details.recorded`/phase record only if the check is absent) and populates the step from that object. The app's stats step uses the live object and explicitly says whether it matches the recorded phase counters (`app.js:479-501`).
- **Regression check:** `check-web.js` asserts the failure step equals `report.lab.firewall_stats`, that those equal the verifier's `state.firewall_stats.details.live`, and source-guards against reintroducing the literal block.

### N-03 - `HEAD` on static files omitted `content-type` and `cache-control` (FIXED)

- **Location:** `apps/web/server.js:155-172` (HEAD branch), vs `sendFile` and `sendJson`.
- **Evidence:** Pre-fix probe: `HEAD /` -> 200 with `content-type: null`, `cache-control: null`; only `content-length` and security headers were sent. `GET /` was correct.
- **Impact:** Caches, proxies, uptime monitors and strict clients that use `HEAD` see a header set that differs from `GET`; a monitor or judge checking content type gets nothing.
- **Correction:** HEAD now sends the same `content-type` (from the resolved file extension) and `cache-control: no-cache` as GET. Probe after fix: `text/html; charset=utf-8` / `no-cache` for `/`, `text/javascript; charset=utf-8` / `no-cache` for `/app.js`.
- **Regression check:** `check-web.js` asserts the HEAD headers for `/` and `/app.js`.

### N-04 - Unauthenticated `/api/live?refresh=1` had no single-flight or rate limit (FIXED)

- **Location:** `apps/web/lib/live.js:33-39`, `:216-276`.
- **Evidence:** Pre-fix, every `?refresh=1` request started its own parallel set of ~27 outbound RPC/Horizon fetches. The default bind is `127.0.0.1`, so this only matters if the demo is exposed, but a public demo behind a reverse proxy could be used to amplify traffic against the public Stellar RPC/Horizon endpoints.
- **Impact:** Low in local-only mode; Low/Medium if hosted without an external limiter. No data exposure (reads are read-only), but avoidable third-party load and slow tail latency under bursts.
- **Correction:** `checkLive()` now shares one in-flight promise across concurrent callers, caches the result, and enforces a 2,000 ms cooldown between explicit forced refreshes (returning the cached value with `cached:true`). The cooldown starts only on explicit forced calls, so pressing Refresh once right after initial page load is not swallowed. Normal reads still respect `LIVE_CACHE_MS` (default 20 s). Concurrent requests share exactly one read.
- **Regression check:** Offline fake-fetch test in `check-web.js` (no network): 3 concurrent reads -> one bounded set of outbound calls and one `checked_at_utc`; first forced refresh performs one fresh read; second forced refresh inside cooldown makes no outbound calls and returns `cached:true`; normal read in cache window makes no outbound calls. Live probe confirmed: 3 concurrent `?refresh=1` in 608 ms with one snapshot; next forced 9 ms cached.

### N-05 - Invariant phase pills always claimed "verified live" (FIXED)

- **Location:** `apps/web/public/app.js:806-824` (`renderInvariants` phase rows).
- **Evidence:** For `firewall_stats` and `pool_liquidity_usdc`, the code always emitted `<span class="pill pill-green">verified live</span>` regardless of whether the live re-read was present or equal to the recorded phase value.
- **Impact:** If `verification_report.json` were stale, partially regenerated or modified, the invariants panel would still assert "verified live" for those two rows even though the comparison was never made.
- **Correction:** Both rows compare the live re-read with the recorded phase values: `Number(live[k]) === Number(recorded[k])` for `accepted`, `rejected`, `price_syncs`, `last_reject_code`, and string equality for protected/baseline pool liquidity. Result is `verified live` only on a match; otherwise `live mismatch` (and the actual/expected text says what was found). The lab stats step uses the same comparison.
- **Regression check:** `check-web.js` source assertions for the comparison and mismatch text, plus `/api/report` parity assertions that `lab.firewall_stats` equals the verifier live object and that `lab.pool_liquidity_usdc` equals the recorded phase values.

### N-06 - Historical incident cards stayed "Live read pending..." forever on failure (FIXED)

- **Location:** `apps/web/public/app.js:1354-1375` (`updateHistLive`), pre-fix 1334-1353.
- **Evidence:** `if (!item) return;` left the original "Live read pending..." placeholder in place when `/api/live` failed, when the historical section failed, or when an item was absent from the response.
- **Impact:** A transient network failure looked like a permanently pending read, with no error shown inside the real-incident cards (the live panel itself did show the error).
- **Correction:** The placeholder now becomes one of: "Live read failed: ..." (top-level fetch failure), "Live read failed: ..." (historical section error), "Live read (...) did not return this transaction", or "Live read pending..." only while a read is genuinely in flight. The message always states that the recorded verification above is unaffected.
- **Regression check:** Source assertions in `check-web.js` for the failure and missing-item branches.

### N-07 - "721 days" in the metrics panel was hard-coded (FIXED)

- **Location:** `apps/web/public/app.js:1055-1059`, `:1091` (`renderMetrics`), pre-fix line 1067.
- **Evidence:** The dataset heading read `... XLM daily closes, 721 days ...` from a literal string whenever `d.stats.daily_move_bps` was truthy.
- **Impact:** Info only today (721 is correct: `dataset.dataset.days_with_all_three_venues`), but the same drift risk as N-02.
- **Correction:** Derive from `d.dataset.days_with_all_three_venues`; the heading renders `721 days` only when that value is present. Browser confirmed `XLM DAILY CLOSES, 721 DAYS`.
- **Regression check:** `check-web.js` asserts the literal `'721 days'` is gone and `days_with_all_three_venues` is used.

### N-08 - Non-canonical static paths resolved on Windows (`/APP.JS`, `/app.js/` -> 200) (FIXED)

- **Location:** `apps/web/server.js:83-111` (`resolveStatic`).
- **Evidence:** Pre-fix on Windows: `GET /APP.JS` -> 200, `GET /app.js/` -> 200 (NTFS is case-insensitive and `path.resolve` tolerated the trailing slash); `/assets/` and `/Assets/` -> 404. No file outside `apps/web/public` was reachable; traversal probes all returned 404 before and after.
- **Impact:** Info on its own (only serves the same static files), but URL canonicalization matters behind caches/proxies and for consistent behavior across Linux (case-sensitive) and Windows/macOS hosts.
- **Correction:** `resolveStatic` rejects trailing slash for file paths and walks real directory entries (`fs.readdirSync`) requiring exact case. Probe and tests: `/APP.JS`, `/app.js/`, `/Index.html`, `/Styles.css`, `/ASSETS/logo.svg`, `/Assets/Logo.svg`, `/assets/`, `/app.js//`, `/index.html/` all return `404 {"error":"not_found"}`; `/`, `/index.html`, `/app.js`, `/styles.css`, `/assets/logo.svg` still return 200.
- **Regression check:** `check-web.js` includes the nine non-canonical paths in its HTTP smoke test.

### N-09 - Dataset provenance rendered as `[object Object]` in the browser (FIXED)

- **Location:** `apps/web/public/app.js`, pre-fix line 1078 (note box at the end of `renderMetrics`). Found by the browser run, not by the earlier offline checks.
- **Evidence:** The rendered metrics panel contained the literal text `[object Object] · Classification: real = ...`. `esc(d.dataset || '')` was passed the provenance object `{path, days_total_in_file, days_with_all_three_venues, real_price_observations, first_date, last_date, fetched_at, venues}` from `evidence/dataset_eval.json`; `String(object)` is `[object Object]`.
- **Impact:** Low/Medium judge-facing defect: the visible provenance sentence was wrong and looked broken on the metrics panel, next to the clearest honesty section of the page.
- **Correction:** Render the object field by field (`app.js:1061-1075`, `:1098`). Browser now shows: `data/observations.json · 1,084 calendar days in file · 721 days with all three venues · 2,163 real price observations · 2024-12-29 to 2026-12-19 · fetched 2026-12-19 · venues coinbase, kraken, binance · Classification: ...`.
- **Regression check:** `check-web.js` source assertion against `esc(d.dataset || '')` and for `datasetSource`; browser re-run confirmed `document.body.innerText` does not contain `[object Object]`. (The initial page-load offline check could not see this class of bug; this is why the browser pass is part of the audit.)

No new contract defect was confirmed in this pass. The contract surface was re-read across `guard-core`, `oracle-registry`, `lending-pool` and `oracle-firewall` (including `clients.rs`), and the full Rust suite re-ran green. That is evidence, not a proof of absence.

---

## 3. What will break it (threats, failure modes and operating limits)

These are design boundaries and carried-over findings, not newly introduced bugs. Contract code is frozen because the WASM hashes and the 141-check evidence manifest pin the deployed bytecode; changing Rust source would require a new testnet deployment and new evidence. Items marked "frozen" are documented in [`LIMITATIONS.md`](LIMITATIONS.md) and [`FINAL_AUDIT.md`](FINAL_AUDIT.md).

### 3.1 Economic / oracle attacks

| # | Break vector | What happens | Status / control |
|---|---|---|---|
| B-1 | **All three publishers collude, or all three sources are wrong together** | Median, quorum, per-source deviation and cross-venue spread all pass because the bad print is the consensus. Only the single-step circuit breaker remains between the bad print and the pool. | Inherent limit of multi-source consensus without an external reference. Documented (`LIMITATIONS.md` §1-2, `THREAT_MODEL.md`). Do not claim "prevents oracle manipulation"; claim "stops a print that fails the configured risk checks". |
| B-2 | **Gradual drift ("boil the frog")** | Each sync moves <= 25% (the testnet `max_price_change_bps`), so every step passes and the breaker never trips. 26 steps of +20% reach about 125x (tested: A-3 / `adversarial.rs`). | Accepted limitation. Fix needs cumulative/time-window deviation, TWAP comparison or an external anchor, plus a fresh deployment. |
| B-3 | **First observation / empty state** | The first accepted price for an asset has no previous value to compare with; the breaker anchors on it. If the first print is already manipulated, later smaller moves look normal. | Deployment/bootstrap assumption: seed the first accepted price from a trusted baseline and verify it out of band. Check current `sync_price` bootstrap path when integrating. |
| B-4 | **Self-reported liquidity depth** | `min_liquidity_depth_e7` is supplied in publisher observations. A malicious or buggy registered publisher can report deep liquidity and pass the depth gate. | `max_deviation_bps` only compares the sources with each other; source registration is admin-controlled. Treated as a trusted-publisher input. |
| B-5 | **Thin-market manipulation is still real** | The firewall rejects uneconomic *steps*; it does not make a thin market liquid. An attacker who can push all three venues gradually and keep them there can still lend against the inflated value within policy caps. | Pool-wide debt caps (`max_total_debt_e7`, `max_ltv_bps`) and realistic per-asset limits are the remaining controls. |

### 3.2 Liveness and recovery

| # | Break vector | What happens | Status / control |
|---|---|---|---|
| B-6 | **Breaker latches after a genuine >25% move** | A real crash or repricing breaks the single-step cap. Every `sync_price` then fails with `CircuitBreaker` (code 12) until the admin raises `max_price_change_bps`, pauses and re-seeds, or the market grinds back within 25% of the last accepted price. No automatic time-based recovery exists. | Frozen contract behaviour, documented in `LIMITATIONS.md` §2. Risk operations fail closed (not at stale prices), but new borrows and price-dependent liquidations can stall until the admin acts. Admin key availability is part of the trust model. |
| B-7 | **Aged-out / stale observations** | If all observations for an asset are older than `max_staleness_secs`, guarded risk operations fail with `OracleUnavailable` (103); after fresh observations arrive they resume. `repay` remains open. | Intended fail-closed behaviour, tested (`flow.rs`, `policy.rs`). Outage is a liveness event, not a loss event. |
| B-8 | **Registry maintenance or an unregistered source** | Maintenance yields `OracleUnavailable` until fresh data returns. Publishing for an unregistered `source_id` panics (F-07); the transaction reverts and no state is written. | F-07 is an accepted low-severity robustness quirk (bad caller input aborts its own tx). No denial of service to other callers. |
| B-9 | **Pool-side rejection produces no attestation receipt** | When the firewall forwards to the pool and the pool rejects (for example insufficient liquidity), `borrow_checked` returns `Err(PoolRejected)` and the whole transaction reverts; there is no `(fw, rejected)` event and no counter increment. | F-04, frozen. No funds move; it is a telemetry gap for integrators. Plan for the next deployment: distinct return/event. |

### 3.3 Trust, configuration and integration

| # | Break vector | What happens | Status / control |
|---|---|---|---|
| B-10 | **Single admin key compromise** | One admin controls publisher registration, firewall policy (`max_price_change_bps`, `max_ltv_bps`, caps, pause), oracle address and pool guard. A stolen key owns the protection. | Known high-risk limitation (`LIMITATIONS.md`, A-1). Production needs role separation, multisig and timelocks on `set_policy`, `set_oracle`, `set_guard`, `set_paused`. `set_policy` is immediate today. |
| B-11 | **Pool not routed through the firewall, or guard changed** | The firewall only protects pool entry points whose guard is the firewall. Direct calls to a pool whose guard is an operator key (the baseline pool) skip risk checks entirely. Any integration must set `guard = firewall` and never expose a second path that calls the pool with pricing authority. | Architecture boundary; bypass transactions `direct_protected_pool_borrow_bypass` and `direct_protected_pool_withdraw_bypass` both land `FAILED` on-chain (testnet evidence), and the verifier checks them. |
| B-12 | **Liquidation when flags are disabled** | `liquidate` and `health` ignore `collateral_enabled` / `borrow_enabled` (F-05). A disabled asset's position can still be liquidated and reported. | Intentional wind-down behaviour so borrowers are not trapped; documented. Integrators must not treat flags as "unpriceable". |
| B-13 | **`last_reject_code` is not history** | `sync_price` and any accepted decision reset `Stats.last_reject_code` to 0 (F-06). Monitoring that reads only that field misses the prior rejection. | F-06, frozen. Use `(fw, rejected)` events and `Stats.rejected`. |
| B-14 | **Stale price used after a breaker trip** | The stored accepted price remains the last *accepted* value. Liquidations or risk views that trust it while a real market has moved far beyond 25% will be wrong until the admin resolves the breaker. Pausing blocks risk operations; `health` views still report against the stored price. | Operational limitation. Monitor price sync failures (`code 12`) and page the admin. No automatic stale-price circuit breaker beyond observation staleness. |
| B-15 | **Upgrade / migration drift** | Deployed WASM hashes are pinned by the evidence; any contract source edit invalidates the testnet deployment, the manifest, the 141 checks and the archive anchors. | Intentional. A new deployment needs a fresh `tools/e2e-testnet.js` run, `build-manifest.js`, `archive-rpc-evidence.js`, `extend-evidence-ttl.js` and verifier run. No in-contract upgrade path exists. |

### 3.4 Evidence, tooling and hosting

| # | Break vector | What happens | Status / control |
|---|---|---|---|
| B-16 | **TTL expiry / testnet RPC pruning** | At the audit window, the 20 ledger entries read by the verifier had been extended to ~60 days; the verifier requires >= 30 days remaining and fails if storage entries fall below the recorded post-extension TTL. Public testnet RPC prunes transaction history after ~120,960 ledgers (~7 days). | Historical audit-window observation: 58.89 days remaining. The later 2026-12-22 evidence cycle extended all 20 entries again to 60 days; its recorded transaction fee was 25,012,362,111 stroops (2,501.2362111 XLM), not a small fee. The latest verifier report records 59.95 days remaining at ledger 6,388,307. RPC pruning is covered by the manifest-pinned `rpc_archive.json` plus live Horizon confirmation; after pruning the RPC endpoint no longer serves old tx bodies, and the verifier checks archive hash + Horizon anchors. If TTL drops below 30 days, verification fails (fail-closed, not silent pass). |
| B-17 | **Public RPC / Horizon outage or API change** | Live checks report per-section `ok:false` with an error; recorded evidence remains displayed. `verify-evidence.js` exits non-zero if required live checks fail. The dashboard shows "Live read failed..." on historical cards. | Fail-closed by design. Not a data-loss event. |
| B-18 | **Manifest/evidence tampering** | All evidence files are SHA-256 pinned in `evidence/manifest.json`; `check-readme.js` pins README figures to evidence; `check-web.js` pins dashboard API values to manifest/verifier. The verifier trusts the committed manifest as its root. | Trust anchor is the git commit. Changing evidence without regenerating hashes and re-running the verifier breaks checks. If an attacker can rewrite the whole repo and manifest, no in-repo check can detect that. |
| B-19 | **Hosted demo exposure** | Default bind is `127.0.0.1`. If exposed, `/api/live` can trigger read-only RPC/Horizon calls (at most one in-flight read plus one forced refresh per 2 s after this fix), `/api/report` rebuilds/serves 167 KB of evidence, and there is no TLS/auth in the Node server. | Put a TLS-terminating, rate-limited reverse proxy in front if hosting; `DEMO.md` documents this. Reads are read-only and the server has no signing key. |
| B-20 | **Node/browser version drift** | `live.js` relies on global `fetch` and `AbortSignal.timeout` (Node >= 20); the UI uses modern DOM APIs and zero dependencies; CSP is `self` only. | CI pins Node 20 and the script uses built-ins only. Tested in Chromium; other browsers are not exercised. |

---

## 4. Score

### 4.1 DoraHacks rubric self-assessment

Official published weights (read 2026-12-21): Working product 30 / Innovation 25 / Market fit 25 / Code quality 20; "Claims the judges can't confirm count as not done". This is an internal estimate, not an official judge score.

| Criterion | Weight | Score | Why | What would raise it |
|---|---|---|---|---|
| **Working product** | 30 | **22** | Real testnet deployment with pinned WASM, 112 landed txs, 141/141 independent live verification, reproducible bytecode, live dashboard with read-only chain reads, browser-verified. Deductions: repository is **private** (not eligible for submission as-is under OD-1), no hosted public demo link, state-changing E2E is not a single idempotent re-run, contract gaps B-6/B-9/B-13 remain in frozen bytecode. | Resolve OD-1 (public repo), host the dashboard behind a rate-limited TLS proxy and link it, record the 2-4 minute demo video, tag the submission commit. |
| **Innovation** | 25 | **17** | In-path economic-invariant firewall (multi-source median/quorum/deviation + step circuit breaker + guarded pool entry points + attestable `borrow_checked`) applied to a real 2026 Stellar incident, with an honest negative-result section and incident lab. Deductions: components individually exist in other ecosystems; only a single-step breaker; no cumulative-drift/TWAP control; no Blend-compatible adapter implemented. | Implement cumulative/time-window drift control and a Blend oracle adapter on a fresh deployment; add comparative evaluation against a TWAP-adapter baseline. |
| **Market fit** | 25 | **17** | Targets a documented ~$10.2M-$10.86M Stellar lending loss (Feb 2026), SDF-aligned controls, explicit integration guide and threat model, addresses Stellar-specific thin-market oracle risk. Deductions: no design partner or live integration, no real user validation, operational burden (publisher registry, admin, TTL/rent) not yet productised. | One concrete integration pilot or adapter PR against a testnet Blend pool; operator runbook + monitoring; clear cost model. |
| **Code quality** | 20 | **16** | 4-crate workspace with pure `no_std` risk core; 100 passing test functions at audit time, 25,410 layered cases; pinned evidence and independent verifier; 71 offline dashboard checks and 229 README checks in the audited worktree; zero-dependency server; CI workflows and extensive documentation. Deductions: self-audit only (no external audit/formal verification/fuzzing), single admin key, frozen known gaps, some duplicated scenario prose in the dashboard report, browser coverage only Chromium. | External audit, property/fuzz campaigns beyond the current properties, multisig/timelock design, more dashboard tests in a real browser runner. |
| **Total** | 100 | **72** | **Eligibility still blocked by OD-1** regardless of this score. | Realistic ceiling with public repo + hosted demo + video: ~76-78 without changing contracts. |

Engineering readiness, separate from the rubric: **6.5 / 10 as an unaudited testnet prototype**; **2 / 10 as a production lending control** (single admin key, no external audit, latching breaker, no mainnet evidence). Do not deploy real funds against it as-is.

### 4.2 What this re-audit changed in the score

Before this pass, the nine N-findings would have cost roughly 3-4 rubric points in Working product and Code quality: a judge comparing the dashboard to the manifest would have caught the p95 mismatch (N-01), the hard-coded counters contradicting the "re-read live" label (N-02), and the visible `[object Object]` provenance text (N-09). They are now fixed with offline regressions, and the live browser run is clean. Eligibility is unchanged: the repository is still private by owner instruction.

---

## 5. Fix summary and verification

| File | Change | Tests |
|---|---|---|
| `apps/web/lib/report.js` | Manifest-consistent percentile; firewall stats from verifier `state.firewall_stats` instead of literals | `check-web.js` parity assertions |
| `apps/web/server.js` | HEAD static responses send `content-type` and `cache-control`; canonical, case-exact static resolution rejecting trailing slashes | `check-web.js` HEAD and 9 non-canonical path checks |
| `apps/web/lib/live.js` | Single-flight `inFlight` promise; 2 s forced-refresh cooldown started only on explicit refresh | `check-web.js` fake-fetch coalescing/cooldown test (no network) |
| `apps/web/public/app.js` | Live-vs-recorded comparisons for phase pills and stats step; historical-card failure/missing text; derived day count; field-by-field dataset provenance | `check-web.js` source assertions + `/api/report` checks; live browser run |
| `scripts/check-web.js` | 42 -> 71 assertions (new parity, HEAD, path, live-coalescing and source-regression checks) | `node scripts/check-web.js` -> 71 / 71 |
| `README.md`, `docs/DEMO.md` | Update offline check count and re-audit reference; README verifier timestamp checked against the report | Earlier run: 228 checks; audit run: 229 / 229 |
| `evidence/verification_report.json` | Current recorded run at 2026-12-22T18:46:39.563Z after fresh deployment, E2E capture, RPC archive and TTL extension | verifier exit 0, 141 / 141 |
| `docs/assets/screenshots/`, `docs/assets/incident-lab.gif`, `README.md`, docs | Current local dashboard captures: four 1440 x 1000 PNGs and a GIF generated from five captured incident-lab states. Capture command is `node scripts/capture-demo.js`. | Capture exited 0; `ffprobe` confirmed PNG dimensions and GIF 1080 x 750 / 20 encoded frames; `node scripts/check-readme.js` -> 229 / 229; `node scripts/check-web.js` -> 71 / 71. Pixel-level visual inspection was unavailable in this runtime. |

The statements above describing the audit-window state remain historical. They were superseded by the 2026-12-22 deployment and evidence cycle; current deployed behavior should be described only using the current manifest, E2E record and verifier report. A clean current-source WASM rebuild was separately run and all three hashes matched the committed artifacts; this does not substitute for the verifier's live chain checks.

## 6. Owner decisions and GO / NO-GO

| Decision | Status | Needed for |
|---|---|---|
| **OD-1** Repository visibility | **OPEN.** DoraHacks requires a public GitHub/GitLab/Bitbucket repo; the owner instructed the repo stay private. No visibility change has been made. | Eligibility. Command if approved: `gh repo edit Agozie180/oracle-firewall --visibility public --accept-visibility-change-consequences` |
| **OD-2** Submit on DoraHacks | **OPEN.** Deadline 2026-12-29 20:00 UTC. | Award consideration |
| **OD-3** Optional 2-4 minute demo video | OPEN; script in `DEMO.md` | Presentation |
| **OD-4** Hosted demo link | Optional; requires a rate-limited reverse proxy in front of `apps/web/server.js` | Working-product confidence |
| **OD-5** Mainnet / production use | **NO-GO** until an external audit, role separation/multisig and a fresh deployment resolve B-6, B-9, B-10, B-13. | Real funds |

| GO / NO-GO gate | Verdict |
|---|---|
| Testnet prototype + evidence demo (local dashboard, live verifier) | **GO** |
| DoraHacks submission as of 2026-12-22 | **NO-GO until OD-1 is resolved and the repo is made public; then GO for submission before 2026-12-29 20:00 UTC** |
| Production / mainnet / real funds | **NO-GO** |
| Claim that the original February 2026 exploit would have been prevented | **NO-GO** - the victim state is not recoverable and this is a mechanism replay, not a fork |
| Claim of zero false positives or universal manipulation prevention | **NO-GO** - the measured breaker cost at daily cadence is 1.248% (9 of 721 days), and B-1/B-2 remain open |

## 7. Reproduce this audit

```powershell
# from the repository root (Node 20+; PowerShell on Windows)
node tools/verify-evidence.js          # live testnet/mainnet read-only: expect 141/141
node scripts/check-web.js              # offline dashboard + fake-fetch live-coalescing checks: 71/71
node scripts/check-readme.js           # README vs evidence: 229/229
cargo test --workspace -- --test-threads=1   # full Rust suite: 100 passed

# dashboard
$env:PORT='4199'; $env:HOST='127.0.0.1'; node apps/web/server.js
# open http://127.0.0.1:4199/ in a browser; check console is clean
```

Run `node tools/extend-evidence-ttl.js` only if the live verifier reports fewer than 30 days of remaining TTL; inspect the simulated fee before submitting the extension. Before submitting, re-run `node tools/verify-evidence.js` within 24 hours of the deadline and confirm it still reports `VERIFIED: 141/141 checks passed`.
