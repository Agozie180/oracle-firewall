# Competitive and Prior-Art Analysis

This analysis describes the original reference deployment. The [isolated review](LIMITATIONS.md) added optional two-signer controls and a fixed reference band. A separate Blend vault protects only its own position.

What already exists to stop the 2026-02-22 failure mode, what each approach does and does not cover, and where an in-path economic firewall fits. Labels follow [`RESEARCH.md`](RESEARCH.md). Sources were read on 2026-12-21; provider features change, so treat provider details as a snapshot of that date.

## 1. The failure mode being compared against

An oracle delivers a **fresh, correctly reported price** that is economically unsafe for a lending decision because it comes from a thin, manipulable market or has moved far beyond any sane step. The lending pool accepts it as collateral value and lets value leave. Any defence must answer one question at the moment of the borrow/withdraw/liquidation: *"Is this reading safe to act on under this pool's policy?"*

## 2. Landscape

| Approach | Examples | What it solves | What it does not solve at the borrow boundary | Relation to this project |
|---|---|---|---|---|
| **General-purpose oracle networks** | Reflector, RedStone, Chainlink Data Feeds, Pyth, Band, DIA | Getting signed, timely price data on-chain; multi-source aggregation; deviation-triggered updates; audited delivery contracts | A price feed's job is to report the market. The consumer still decides whether the value is safe to lend against. SEP-40 explicitly places staleness, multi-provider, TWAP and anomaly checks on the consumer. | **Upstream input.** A firewall consumes a normalised snapshot; it does not replace any provider. |
| **Oracle adapters / TWAP wrappers** | Blend's sample oracle aggregator; custom pool oracles; a TWAP over Reflector/RedStone | Smoothing and aggregating raw feeds before a pool reads them; reducing spot-price sensitivity | Typically focused on price formation. Policy checks such as per-pool LTV/exposure caps, attestable rejection receipts, pause and a reusable evidence harness are not the adapter's main job (and vary by implementation). | **Closest neighbour.** A firewall can sit behind or alongside an adapter; TWAP is a complementary control we do not yet implement. |
| **Lending-pool risk parameters** | Blend pool LTV, liquidation threshold, close factor, supply/borrow caps, pool status (active/on-ice/frozen) | Bounding loss per position and per pool; allowing an operator to freeze a pool | Static parameters do not inspect the price at use time. A 70% LTV cap is generous when the oracle says the collateral is worth 100x more than it is. | **Complement.** The firewall enforces LTV and exposure dynamically against a validated price; the pool keeps its accounting role. |
| **Off-chain monitoring & incident response** | Real-time alerting, incident leads, post-mortems, validator coordination (as happened after this incident) | Detecting an attack, containing accounts, coordinating disclosure and recovery | Detection and response happen after value has left; they are not an in-path rejection. | **Complement.** The firewall's on-chain events (`fw,rejected`, `fw,accepted`) are a clean signal for monitoring; we do not ship monitoring. |
| **Security assurance tooling** | Soroban Audit Bank, audit firms (e.g. OtterSec, Veridise, Certora, CoinFabrik and others listed by SDF), CoinFabrik Scout linter, Stellar Security Portal | Finding bugs before deployment; formal verification; linters | Assurance is not a runtime control; a linter cannot decide whether a 100x price move is economically safe. | **Complement.** This prototype has not been audited; `FINAL_AUDIT.md` lists what assurance is still needed. |
| **In-path economic firewall (this project)** | `guard-core` + `oracle-firewall` + `oracle-registry` + `lending-pool` reference | A deterministic, reusable policy gate in the call path: quorum, freshness, cross-source spread/deviation, single-step circuit breaker, liquidity floor, LTV, pool-wide debt cap, liquidation bounds; strict or attestable rejection; no state change on rejection | Not an oracle; no TWAP/cumulative drift; self-reported depth; single admin key; not audited; not yet a drop-in Blend adapter; not production-ready | - |

## 3. Provider snapshot (why "just use a better oracle" is not the whole answer)

All facts below are **VERIFIED FACT** from the Stellar Developers *"Oracle Providers"* page, the providers' own docs/changelogs, and SEP-40, fetched 2026-12-21.

| Provider | Stellar status | Interface | Manipulation-relevant properties |
|---|---|---|---|
| **Reflector** | Mainnet DEX, CEX/DEX and fiat feeds; used by Blend, OrbitCDP, DeFindex, Laina, EquitX, Slender, XOXNO | SEP-40 | Peer-to-peer node network; DEX feed reflects SDEX prices - the feed manipulated in the incident |
| **RedStone** | Mainnet since March 2026; 47+ feeds incl. USTRY, BENJI, CETES; audits by Veridise and Zenith | SEP-40 contract + per-asset MultiFeed | Push model; deviation threshold 0.01%-0.5%, heartbeat 12-24 h; multi-source aggregation off-chain; freshness enforced at read time |
| **Chainlink** | Data Feeds mainnet since 2026-09-29; Data Streams live | Single proxy with 32-byte `data_id`, 18 decimals; **not** SEP-40 | Decentralised data feeds; deviation threshold / 24 h heartbeat at launch; XOXNO listed as integration |
| **Pyth** | Mainnet + testnet verifier; audited by Zellic (2026-09-01 report) | Pull model; off-chain signed updates verified on-chain; subscription | First-party publisher data; consumer chooses when to pull and verify |
| **Band** | Mainnet + testnet | Band reference data (not SEP-40) | Cross-chain oracle on BandChain |
| **DIA** | Testnet contract | DIA oracle | Cross-chain price feeds |

**REASONABLE INFERENCE:** More providers and better delivery reduce the chance of a stale or mis-scaled print, and a pool that reads a diversified or TWAP source is safer than one reading a single thin-market spot feed. But every provider's output is still a *price*, not a *lending-safety decision*. If a pool's oracle is configured to read a thin market, or if a quorum-wide bad print arrives (as in the incident trace, where all sources agree at the inflated value), the consumer-side controls - circuit breaker, exposure cap, pause - are what remain. That is the layer this project supplies.

## 4. Why not just build an oracle adapter with a TWAP?

**VERIFIED FACT (Blend docs):** Blend pool creators may deploy an oracle adapter that aggregates feeds or imposes a TWAP; the pool's oracle is fixed at creation. A TWAP adapter is a strong, complementary defence, and a production version of this project should probably offer one.

**REASONABLE INFERENCE - what a firewall adds beyond a plain TWAP adapter:**

1. **Explicit policy per asset and per pool**, validated at configuration time (`validate_policy`), rather than one smoothing rule for everything.
2. **A circuit breaker against the last accepted price** that rejects a 100x single-step jump outright instead of averaging into it.
3. **Pool-wide exposure caps and LTV checks** computed from the validated price in the same call that moves funds.
4. **Attestable rejection receipts** (`borrow_checked` emits `("fw","rejected", …)` and increments `Stats.rejected` without moving funds), giving blocked attacks a verifiable transaction hash.
5. **An evidence harness** that re-checks live chain state, so a judge or integrator can confirm the claims with one command.

**What a TWAP adapter does better than this prototype:** smoothing over time and resisting transient spikes. **What this prototype does better:** failing closed on a single-step jump, enforcing LTV/exposure at the boundary, and producing on-chain receipts. They are complements.

## 5. Positioning

- **Category:** consumer-side / in-path economic risk control for Soroban lending pools.
- **Not:** an oracle, a DEX, a lending market, a monitoring service, an audit firm, or a production security product.
- **Who would integrate it:** (a) a Stellar lending pool or pool creator that wants a configurable guard on oracle-derived risk decisions; (b) an oracle adapter that wants a reusable policy layer and evidence harness; (c) a protocol risk team that wants on-chain rejection telemetry.
- **Why a pool would choose it:** it is small (one pure-logic crate + one contract), deterministic, tested across real and synthetic market data, live-verified on testnet, and fail-closed on every oracle/policy error. It does not require replacing the oracle provider.
- **Why a pool might not (yet):** no external audit, no TWAP/cumulative-drift control, self-reported depth, single admin key, no ready-made Blend V2 adapter, and a measured 1.248% false-positive rate on daily-cadence real XLM data from the 25% breaker. See `LIMITATIONS.md`.

## 6. Honest gaps versus alternatives

| Gap | Compared with | Consequence | Mitigation / next step |
|---|---|---|---|
| No TWAP or cumulative-drift check | TWAP oracle adapters | Sustained gradual inflation (e.g. 26 x +20%) passes the single-step breaker | Add TWAP comparison and multi-step drift limits (future work; limitation test exists) |
| Self-reported liquidity depth | On-chain DEX liquidity or an independent depth oracle | A publisher can overstate depth | Integrate an independent depth source; policy floor still rejects low reported depth |
| Single admin key | Multisig/DAO-governed pools | Admin compromise can change policy/oracle/guard | Role separation, multisig, timelocks before production |
| No external audit/formal verification | Audited protocol components | Unknown bugs may remain | Commission audit / formal verification of `guard-core` arithmetic and state transitions |
| Not a drop-in Blend pool | Native pool risk module | Integration requires a guard-pattern pool or a Blend-compatible adapter | Adapter design in `INTEGRATION.md`; reference pool demonstrates the guard pattern |
| No monitoring/alerting product | Incident-response platforms | Rejections are on-chain events but nobody is paged | Index `fw,rejected` events in an alerting pipeline |
| Public dashboard | Hosted oracle dashboards | [Open the dashboard](https://oracle-firewall.vercel.app/) | Recorded evidence remains available locally during outages. |

## 7. Conclusion

The market does not lack price feeds, and the ecosystem already knows TWAPs, deviation guards and circuit breakers are good practice. What was missing in the 2026-02-22 configuration was an **enforced, reusable, verifiable consumer-side gate** that fails closed when the price is not economically safe. Oracle firewall targets that narrow gap, complements rather than competes with oracle providers and adapters, and states plainly where it is still weak.
