# Demo Script

[Watch the demo on YouTube](https://youtu.be/h2cJSEkttzU) | [Open the dashboard](https://oracle-firewall.vercel.app/)

The recording introduces the testnet prototype, shows the incident replay and ends with the local price-history comparison and verification command. The longer script below is for a live presentation.

A 3-minute live walkthrough for judges, plus a 30-second "hero" check and a fallback if the network is unavailable. The dashboard is honest by construction: every panel is labelled **Recorded**, **Historical fixture**, **Live read** or **Not claimed**. Do not describe it as production-ready or say the original exploit would have been prevented.

Static captures of this exact local dashboard (four 1440 x 1000 screenshots and a five-frame incident-lab GIF, taken 2026-12-22 UTC) are committed under `docs/assets/` and shown at the top of the README. They are reference captures, not a substitute for running the live panel yourself.

## Before you start (2 minutes)

```bash
# From the repository root. Node >= 20, zero npm install for the dashboard.
node apps/web/server.js
# open http://127.0.0.1:4173

# Optional, in a second terminal: refresh the live verification report first
(cd tools && npm ci)   # only if tools/node_modules is missing
node tools/verify-evidence.js
```

- The dashboard needs outbound HTTPS to `soroban-testnet.stellar.org`, `horizon-testnet.stellar.org` and `horizon.stellar.org` for the live panel. Without network, run `LIVE_CHECKS=0 node apps/web/server.js`; recorded evidence still renders and the live panel says it is disabled.
- `PORT=4174 node apps/web/server.js` if 4173 is taken. Keep `HOST=127.0.0.1` unless you put a rate-limited reverse proxy in front (see `docs/FINAL_AUDIT.md` F-08).
- Open the browser console once: it should be clean. `node scripts/check-web.js` covers the dashboard HTTP contract and live-read coalescing offline (71 checks).

## 30-second hero check (what a judge should understand in 10 seconds)

1. **Headline**: "The oracle was right. The pool still wasn't safe."
2. **Four hero stats** (computed from the recorded run):
   - **141 / 141** independent verifier checks passed against live Stellar endpoints.
   - **126 / 126** assertions passed in the recorded testnet run (32/32 expected-vs-actual checks).
   - **112** testnet transactions landed (110 SUCCESS + 2 expected FAILED bypasses), plus one rejection that reverted at simulation.
   - **0 vs 150,000** USDC paid to the attacker: protected pool vs baseline pool.
3. **Honesty legend** ("Read this before the numbers"): point out that every fact is tagged Recorded, Historical fixture, Live read or Not claimed. "Not claimed" includes: no live oracle, no production readiness, no prevention of the original exploit, no affiliation with or endorsement by YieldBlox, Blend, Reflector or any oracle provider.

If those four things land, the rest of the demo is confirmation.

## 3-minute walkthrough

### 0:00-0:30 - The problem and the failed assumption

- Say: "On 2026-02-22 the USTRY price on a thin Stellar DEX market moved about 100x in fifteen minutes. YieldBlox DAO's Blend V2 pool accepted that price as collateral value and roughly 61.25M XLM and 1M USDC were borrowed; public estimates put the loss above $10M. The oracle reported the manipulated market faithfully. The failed assumption was that a fresh, signed price is a safe price to lend 70% against."
- Scroll to **Why** (`#signal`): the three signal cards (the 100.9x trace move, the 25% circuit breaker that rejects it, and the intervention) and the diff strip. The diff strip shows the protected pool's USDC left after the run (299,907.34564), the baseline pool's USDC left (50,000) and the attacker's USDC at the end (350,000, started with 200,000; the 150,000 gain came entirely from the baseline pool).
- Note the trace values are the published historical trace, labelled as a historical fixture where they appear in the lab.

### 0:30-1:30 - The incident lab

- In **Incident lab** (`#lab`), the first tab is **Attack path**. Keep **With firewall** selected. Walk the steps:
  - Attacker posts 100,000 USTRY in each pool.
  - A 150,000 USDC borrow at the honest price ($1.0574264) is rejected **code 15 (`InsufficientCollateral`)**: above the 70% LTV capacity, before the pool is called.
  - All three sources print **$106.7372830** (the public incident trace value).
  - The inflated-price borrow is rejected **code 12 (`CircuitBreaker`)**; the transaction exists on testnet and links to the explorer. Decoded from the hash-pinned raw RPC response: `accepted=false, code=12`, event `(fw, rejected)` with `data[3]=12`, zero events from the protected pool.
  - Honest prices restored: a 50,000 USDC borrow inside capacity is accepted, then repaid.
  - Final **Compare** step: the protected pool keeps its USDC; the attacker gets nothing from it.
- Switch the toggle to **Without firewall** on the same tab: the baseline pool pays out **150,000 USDC** to the attacker with operator authorization and no oracle or LTV checks; the pool's USDC falls from 200,000 to 50,000. For a controlled comparison, show [matched_price_history_control](../crates/oracle-firewall/tests/incident.rs).
- Briefly open the other two tabs:
  - **Forced liquidation**: a healthy position cannot be liquidated (rejected at simulation, code 17 `NotLiquidatable`); after XLM drops 24% to $0.1223104, a 20 USDC repayment seizes **171.6943122 XLM** (ceil formula), and the liquidator's XLM goes from 10,000 to 10,171.6943122.
  - **Outage, staleness & bypass**: registry maintenance -> rejected **code 103 (`OracleUnavailable`)**; recovery -> accepted; 301-second-old XLM against a 300 s testnet policy -> rejected **code 8 (`StaleObservation`)**; a direct call to the protected pool without the firewall -> transaction landed **FAILED** on-chain (authorisation); final firewall stats.
- Mention where the other failure classes are evidenced: a single compromised source (rejected code 11 `ConflictingSources`) is covered by `incident.rs::single_compromised_source_is_rejected_by_median_deviation_and_spread` and by the dataset evaluation, not by a separate lab tab.

### 1:30-2:00 - Invariants and the real incident

- Scroll to **Invariants** (`#invariants`): six cards - price quorum and freshness, outlier and spread rejection, circuit breaker vs last accepted price, borrow capacity and exposure, withdraw and liquidation math, fail closed and unbypassable. Mention the 15 state assertions re-read from the chain by the verifier.
- Scroll to **Real incident** (`#incident`): two mainnet transactions, ledgers 61,340,384 and 61,340,408, with live Horizon read lines. Read the attribution caveat aloud if there is time: the postmortems do not print the raw hashes; they were located from the incident source account in the incident window, and the second hash is cited in SLP-0006.

### 2:00-2:30 - Verifiable evidence

- Scroll to **Evidence** (`#evidence`): verification checks by group (141/141 in the recorded run), the live chain read panel (fetched at request time; read-only, no keys), the lifetime panel (60-day TTL extension, archive SHA-256, 20 extended ledger entries) and the evidence-file SHA-256 table.
- Switch to the terminal and run `node tools/verify-evidence.js`. It re-hashes local WASM against the chain, re-reads every transaction, decodes outcomes from the hash-pinned archive, re-reads SAC balances, stats, liquidity, TTLs and the mainnet transactions. Show the exit code 0 and the 141/141 summary.
- Say what the verifier does **not** prove: it checks the fixed manifest and live chain facts; it does not prove the tests came from the current tree (CI does that) and it trusts the public RPC/Horizon endpoints.

### 2:30-3:00 - Developer adoption and limits

- Scroll to **Integrate** (`#integrate`): guard pattern (pool risk functions callable only by the firewall), `borrow_checked` returns a Decision and emits `fw,rejected` with no funds moved, strict `borrow` reverts. Mention `docs/INTEGRATION.md` for the full guide and the Blend adapter sketch (design only, not built).
- Open [README section 11](../README.md#11-limitations) and describe the original deployment: single admin key, first observation has no breaker baseline, gradual inflation passes the single-step breaker, self-reported depth, colluding quorum, no audit, testnet only, replay not fork. Say: "This is an unaudited testnet prototype. It is not production-ready and we do not claim it would have prevented the original exploit."

## Fallback: offline or RPC trouble

- If the live panel shows an error, say so: the dashboard is designed to show the error rather than substitute recorded values. The recorded evidence, the lab, the incident section and the verifier's last report still render.
- Run `LIVE_CHECKS=0 node apps/web/server.js` to demonstrate offline mode: `/api/live` reports `disabled: true` and the live panel says so.
- `node scripts/check-web.js` and `node scripts/check-readme.js` are network-free and show the offline checks passing (dashboard behavior and README consistency).
- If the verifier fails because the evidence TTL is close to 30 days, run `node tools/extend-evidence-ttl.js` first (the recorded extension charged 25,012,362,111 stroops) and then re-run the verifier. If the testnet RPC is down, report that honestly; do not edit evidence by hand.

## Optional 2-4 minute recording outline

1. Title card: Oracle firewall - Stellar Hacks: Full Orbit.
2. 20 s: incident and failed assumption (use the hero and the **Why** signal cards / diff strip).
3. 70 s: incident lab - Attack path with/without firewall, Forced liquidation, Outage/staleness/bypass; codes 15, 12, 17, 103, 8.
4. 30 s: Real incident section and the attribution caveat.
5. 40 s: `node tools/verify-evidence.js` -> 141/141 in a terminal.
6. 30 s: integration pattern and limitations.
7. Close: "Testnet prototype, not audited, not production-ready; every claim has a command."

Keep the recording to the real UI and the real command output. Do not add simulated price tickers, fake live activity or implied protocol endorsements.

## Common questions

| Question | Answer |
|---|---|
| Is this a fork of the victim pool? | No. The four USTRY trace values are real historical values; the contracts, positions and balances are our own synthetic testnet contracts. The [mainnet archive checks](INCIDENT_ANALYSIS.md#mainnet-archive-checks) confirmed transaction-level changes. Full pool state remains unverified. |
| Is the baseline Blend V2? | No. It is our own `lending-pool` deployed with the operator as guard, so it performs no oracle or LTV checks. |
| Did you prevent the 2026 exploit? | No. We demonstrate that the same price trace is rejected before value moves when the firewall is in path. That is a mechanism replay, not a prevention claim. |
| Why not just use RedStone/Chainlink/Reflector? | They deliver prices; they do not decide whether a price is safe to lend against, and a quorum-wide bad print defeats outlier filters. See `docs/COMPETITIVE_ANALYSIS.md`. |
| Is it audited? | No. It is pre-audit and not production-ready. `docs/AUDIT.md` and `docs/FINAL_AUDIT.md` list the known risks. |
| Does the verifier still work after RPC prunes the transactions? | Yes, within the evidence lifetime: outcomes come from `evidence/rpc_archive.json` (hash-pinned, checked against Horizon), balances and TTLs are read live, and the verifier requires at least 30 days of TTL remaining. TTL was extended to 60 days of ledgers on 2026-12-22. |
