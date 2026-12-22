# Hackathon Requirements and Compliance

Event: **Stellar Hacks: Full Orbit** (DoraHacks). Rules checked on **2026-12-21** at <https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules> and <https://dorahacks.io/hackathon/stellar-hacks-full-orbit>; repository status, check counts and CI runs re-checked on **2026-12-22**. Claim labels follow [`RESEARCH.md`](RESEARCH.md).

## 1. Official rules (as read on 2026-12-21)

| Item | Rule | Label |
|---|---|---|
| Submission window | Opens 2026-12-14 16:00 UTC; closes **2026-12-29 20:00 UTC** (official countdown is the clock) | VERIFIED FACT |
| Prize pool | $10,000 total: 1st $3,000; 2nd $2,000; 3rd $1,250; 4th $1,000; 5th $750; 6th-10th $400 | VERIFIED FACT |
| Judging | Working product **30**, Innovation **25**, Market fit **25**, Code quality **20** | VERIFIED FACT |
| Evidence standard | *"Claims the judges can't confirm count as not done"*; ties go to higher Working product | VERIFIED FACT |
| Repository | Must be a **public** GitHub, GitLab or Bitbucket repository | VERIFIED FACT |
| On-chain proof | Something running on Stellar **testnet or mainnet** with contract IDs or transaction hashes | VERIFIED FACT |
| Instructions | Clear run instructions or a live link | VERIFIED FACT |
| Video | Optional | VERIFIED FACT |
| Timing | Only work done during the submission period is scored; repository as at the deadline is judged | VERIFIED FACT |
| Integrity | No secrets or malware; fake/borrowed on-chain evidence or hidden/misleading judging content disqualifies; one prize per project | VERIFIED FACT |

Deadline: **2026-12-29 20:00 UTC**. At the time of writing (2026-12-22) there are about seven days left. All commits in the repository were made between 2026-12-20 and 2026-12-22, inside the window:

```
c5294bc  2026-12-20T10:36:15+01:00  Oracle firewall: contracts, tests, real market data, local benchmarks
4e4437a  2026-12-21T08:11:16+01:00  Add live testnet E2E evidence, independent verifier, docs and README
dd21a86  2026-12-21T08:45:22+01:00  Extend live evidence lifetime to 60 days and anchor outcomes across RPC pruning
68a5b12  2026-12-21T15:01:30+01:00  Add judge-facing dashboard, full docs set, CI and consistency checks
785d6dd  2026-12-21T15:10:41+01:00  Record green GitHub Actions runs for ci and verify-evidence
9f15c2b  2026-12-22T11:10:45+01:00  Re-audit dashboard and server: fix N-01..N-09, add regressions and RE_AUDIT.md
```

A further commit dated 2026-12-22 adds README screenshots and the incident-lab GIF plus documentation corrections on top of these; run `git log` for its hash.

## 2. Compliance checklist

| Requirement | Status | Evidence |
|---|---|---|
| Public repository | **NOT MET - NEEDS OWNER DECISION** | `gh repo view` reports `isPrivate: true`, `visibility: PRIVATE` for `Agozie180/stellar-economic-invariant-firewall`. Rules require public. Do not change without owner approval. |
| Running on Stellar testnet | **MET** | 4 contracts deployed on testnet with contract IDs and 112 landed transactions; see `evidence/manifest.json`, `evidence/testnet_e2e.json`, README contract table. |
| Contract IDs or transaction hashes | **MET** | README tables; `evidence/manifest.json` (`deployed_contracts`, `key_transactions`, `historical_incident.verified_transactions`). |
| Clear run instructions | **MET** | README quick start: `node apps/web/server.js` for the dashboard, `node tools/verify-evidence.js` for live verification; `docs/METHODOLOGY.md` §7 for the full rebuild. |
| Live link | **NOT PROVIDED** | Optional alternative to run instructions. The dashboard runs locally with zero npm dependencies. Hosting is an owner decision. |
| Demo video | **NOT PROVIDED** (optional) | Script available in [`DEMO.md`](DEMO.md). |
| Work inside submission window | **MET** | Commit dates above; no earlier history in the repository. |
| No secrets committed | **MET (checked)** | `testnet-keys/` and `.env*` are gitignored (`.env.example` has no secrets); `scripts/check-web.js` asserts `/api/report` leaks no key material. Keys are testnet-only and have no value. |
| No borrowed/fake on-chain evidence | **MET** | Every testnet transaction is our own, from our own testnet keys and test SACs; the historical mainnet transactions are verified read-only on Horizon and explicitly labelled as third-party incident transactions with an attribution caveat. |
| No misleading judging content | **MET** | UI uses a four-state honesty legend (Recorded / Historical fixture / Live read / Not claimed); synthetic data is separated from real data in README, docs and the dataset evidence; limitations are prominent. |
| No third-party protocol targeting | **MET** | No mainnet transaction was submitted; no third-party contract was called; the only mainnet access is read-only Horizon queries. |
| No production-readiness claim | **MET** | README, `SECURITY.md`, `LIMITATIONS.md`, UI limitations, `FINAL_AUDIT.md` state it is an unaudited testnet prototype. |

## 3. Judging rubric - where the evidence lives

### Working product (30 points)

| What judges likely check | Where to confirm it |
|---|---|
| Does it actually run? | `node apps/web/server.js` -> <http://127.0.0.1:4173> (zero dependencies, Node >= 20). `node scripts/check-web.js` runs 71 offline checks; `node scripts/check-readme.js` checks 228 README claims (ids, hashes, numbers, links) against the evidence files. |
| Does it exist on Stellar testnet? | 4 deployed contracts, 3 test SACs, 112 landed transactions; `node tools/verify-evidence.js` re-reads them live (recorded run: **141/141 checks**). |
| Does the core intervention work on-chain? | Protected borrow at the inflated USTRY price rejected with `code 12` (circuit breaker) and `code 15` (LTV) in real testnet transactions; the same borrow drains the baseline pool by 150,000 USDC; attacker USDC from the protected pool = **0**. |
| Can the claim be confirmed independently? | `node tools/verify-evidence.js` re-hashes WASM against chain, re-reads every recorded tx on RPC/Horizon, decodes key return values/events, re-reads SAC balances, firewall stats, pool liquidity, TTLs and mainnet historical transactions. |
| Is the demo usable in under 10 seconds? | Hero states the failure, failed assumption, intervention and protected-vs-unprotected result; incident lab lets the user switch scenario and protected/baseline path. |

### Innovation (25 points)

| What is new | Where to confirm it |
|---|---|
| In-path **economic firewall** between oracle and pool, rather than another oracle | `crates/guard-core` + `crates/oracle-firewall`; README architecture; `docs/ARCHITECTURE.md` |
| Combined policy in one deterministic check: quorum, freshness, cross-source spread/deviation, single-step circuit breaker, liquidity floor, LTV, pool-wide debt cap, liquidation bounds | `crates/guard-core/src/lib.rs`, `docs/INVARIANTS.md` |
| Two borrow modes: strict revert vs attestable on-chain rejection receipt (`borrow_checked` with `Decision` + event, no funds move) | `crates/oracle-firewall/src/lib.rs`; decoded on-chain events in `evidence/rpc_archive.json`; verifier `outcome.*` checks |
| Public, re-runnable evidence pipeline with a live verifier and month-long evidence lifetime | `tools/verify-evidence.js`, `tools/extend-evidence-ttl.js`, `tools/archive-rpc-evidence.js` |
| Incident-lab reconstruction and real-data evaluation separated from synthetic faults | `docs/INCIDENT_ANALYSIS.md`, `docs/METHODOLOGY.md`, `evidence/dataset_eval.json` |

### Market fit (25 points)

| What judges likely check | Where to confirm it |
|---|---|
| Is the problem real? | 2026-02-22 YieldBlox/Blend V2 incident, ~$10M+ public loss estimates; SLP-0006 Final; SDF guidance explicitly recommends deviation guards, circuit breakers and multi-source consensus. |
| Who would use it? | Stellar lending pools and pool creators (Blend pools choose an immutable oracle at creation; the docs already permit oracle adapters); oracle integrators who want a reusable consumer-side guard. See `docs/COMPETITIVE_ANALYSIS.md`, `docs/INTEGRATION.md`. |
| Is it deployable / integrable? | Reference pool with guard pattern; SEP-40 adapter design guidance; testnet contracts already deployed. Not yet a drop-in Blend deployment - stated honestly. |
| Cost | Local host benchmark: +1.76x-3.42x CPU instructions, +1,153 to +8,173 stroops SDK fee estimate on non-strict paths; measured testnet fees 6.291829 XLM for 102 Soroban txs across the whole E2E including deployments. |

### Code quality (20 points)

| What judges likely check | Where to confirm it |
|---|---|
| Tests | 100 test functions, 0 failed; 25,410 generated/replayed cases; 112 landed testnet transactions; 141 live verifier checks. |
| Structure and readability | 4-crate Rust workspace with pure `no_std` core; zero-dependency Node tools and web app; pinned lockfiles. |
| Docs and honesty | `docs/RESEARCH.md`, `HACKATHON_REQUIREMENTS.md`, `INCIDENT_ANALYSIS.md`, `COMPETITIVE_ANALYSIS.md`, `THREAT_MODEL.md`, `ARCHITECTURE.md`, `INVARIANTS.md`, `IMPLEMENTATION_PLAN.md`, `METHODOLOGY.md`, `LIMITATIONS.md`, `AUDIT.md`, `FINAL_AUDIT.md`, `INTEGRATION.md`, `DEMO.md`, `SECURITY.md`, README. |
| CI and reproducibility | `.github/workflows/ci.yml` (offline tests, WASM builds, web and README checks), `.github/workflows/verify-evidence.yml` (manual/scheduled live verification). On GitHub: `ci` run 51030733883 on `9f15c2b` passed all three jobs on 2026-12-22 (after `ci` runs 50817212235 and 50818956743 passed on 2026-12-21); `verify-evidence` run 50817361156 passed 141/141 live checks from GitHub's runner on 2026-12-21. Each later push triggers its own `ci` run; confirm it on the current HEAD. |

## 4. Submission checklist for the owner

Before submitting on DoraHacks (all times UTC):

1. **Decide repository visibility.** Rules require public. If approved: `gh repo edit Agozie180/stellar-economic-invariant-firewall --visibility public --accept-visibility-change-consequences` (owner action; not run by this repository).
2. Confirm the final commit is pushed to `main` and the working tree is clean.
3. Run `node tools/verify-evidence.js` within 24 hours of submission and confirm it still exits 0. If evidence TTL is close to 30 days remaining, run `node tools/extend-evidence-ttl.js` first. Re-run the verifier and commit the refreshed report if changed.
4. Start `node apps/web/server.js` and confirm the dashboard loads, shows the hero, the incident lab and the live panel (requires network access to Stellar testnet RPC/Horizon and mainnet Horizon).
5. Optional: record a 2-4 minute demo video following [`DEMO.md`](DEMO.md).
6. Submit the repository URL (and a live link/video if available) on DoraHacks before **2026-12-29 20:00 UTC**.
7. Do not paste secrets, do not claim mainnet deployment, production readiness, or that the original exploit would have been prevented.

## 5. Owner decisions (NEEDS OWNER DECISION)

| ID | Decision | Options | Default if no decision |
|---|---|---|---|
| OD-1 | Repository visibility | (a) Make public before deadline to satisfy rules; (b) keep private and accept ineligibility | **Keep private** - the earlier instruction stands; do not change without approval |
| OD-2 | Hosted demo link | (a) Host the zero-dependency Node server publicly (must be rate-limited/reverse-proxied; `HOST=0.0.0.0` exposes `/api/live`); (b) local run only | Local run only; README gives the one-line command |
| OD-3 | Demo video | (a) Record optional video from `DEMO.md`; (b) skip | Skip |
| OD-4 | Evidence TTL renewal | Re-run `node tools/extend-evidence-ttl.js` if the verifier reports fewer than 30 days of TTL remaining (the 60-day extension from 2026-12-21 reaches the 30-day threshold around 2027-01-20) | Renew only if the verifier reports TTL below 30 days |
