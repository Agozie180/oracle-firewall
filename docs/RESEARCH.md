# Research: Problem, Ecosystem, Prior Art and Go / No-Go

Research date: **2026-12-21**. This document records what was checked before and alongside the build, with the primary source for each claim. It is a research log, not marketing copy.

## How to read the claims

Every material statement in this repository's research and planning docs carries one of these labels:

| Label | Meaning |
|---|---|
| **VERIFIED FACT** | Read directly on 2026-12-21 in the linked primary source (official rules, protocol repository, official docs, on-chain data fetched by our own tools). |
| **REASONABLE INFERENCE** | Follows from verified facts plus stated assumptions, but was not itself directly observed. |
| **UNVERIFIED CLAIM** | Stated by a third party and not independently confirmed by us. Not relied on for any product claim. |
| **DESIGN ASSUMPTION** | A choice made for this prototype; true by construction or by our own policy, not a claim about the world. |
| **OPEN QUESTION** | Unknown or undecided; listed so it is not mistaken for settled. |

---

## 1. The circuit: Stellar Hacks: Full Orbit

- **VERIFIED FACT** - The hackathon runs on DoraHacks: <https://dorahacks.io/hackathon/stellar-hacks-full-orbit>, rules at <https://dorahacks.io/hackathon/stellar-hacks-full-orbit/rules>. Submissions opened **2026-12-14 16:00 UTC** and close **2026-12-29 20:00 UTC** (the countdown on the official page is the authoritative clock).
- **VERIFIED FACT** - Prize pool is **$10,000**: 1st $3,000, 2nd $2,000, 3rd $1,250, 4th $1,000, 5th $750, 6th-10th $400.
- **VERIFIED FACT** - Judging weights: **Working product 30**, **Innovation 25**, **Market fit 25**, **Code quality 20**. The rules state that *"claims the judges can't confirm count as not done"* and that ties are broken by higher Working product score.
- **VERIFIED FACT** - A submission needs a **public** GitHub/GitLab/Bitbucket repository, something running on Stellar **testnet or mainnet with contract IDs or transaction hashes**, and clear run instructions or a live link. A demo video is optional. Only work done during the submission period is scored, and the repository as at the deadline is what is judged.
- **VERIFIED FACT** - Rules prohibit secrets and malware, and disqualify fake or borrowed on-chain evidence, hidden or misleading judging content, and any project winning more than one prize.
- **VERIFIED FACT** - Hackathon tags include Blockchain, Soroban, Rust, DeFi, Payments, Stablecoins, AI Agents and ZK.

The detailed rule-to-evidence mapping is in [`HACKATHON_REQUIREMENTS.md`](HACKATHON_REQUIREMENTS.md).

**OPEN QUESTION (owner decision, blocking eligibility):** the official rules require the repository to be **public** by the deadline. The repository is currently **private** by the owner's earlier instruction. It must be made public (or the submission cannot be eligible) before 2026-12-29 20:00 UTC; this repository does not change visibility on its own.

---

## 2. The incident this project answers

Sources (all fetched 2026-12-21):

- BlockSec, *"YieldBlox DAO Incident on Stellar: Oracle Misconfiguration Enabled a $10M+ Drain"*, 2026-02-26 - <https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain>
- Olympix, *"YieldBlox Hack (Feb 2026): How $10.2M Was Lost"*, 2026-02 - <https://olympix.security/exploits/the-yieldblox-exploit-how-olympix-could-have-prevented-the-10m-loss>
- 0xdefence (0xEl1yahu), *"Stellar Oracle Manipulation Case Study (YieldBlox / Blend V2)"*, 2026-02-23, commit `ef5e332b35751175ed215e371a19ecdb071c144a` - <https://github.com/0xEl1yahu/0xdefence-stellar-oracle-manipulation>
- Stellar Protocol **SLP-0006**, created 2026-05-07, status Final - <https://github.com/stellar/stellar-protocol/blob/master/limits/slp-0006.md>

Findings:

- **VERIFIED FACT (SLP-0006, 0xdefence, BlockSec, Olympix)** - On **2026-02-22** an attacker manipulated the price feed for **USTRY** (Etherfuse's tokenised short-term US Treasury product) used by the Stellar DEX **Reflector** oracle, and used the inflated price against **YieldBlox DAO's Blend V2** lending pool.
- **VERIFIED FACT (0xdefence trace, BlockSec, Olympix)** - The USTRY price moved from roughly **$1.0574** to roughly **$106.7373** (about **100.9x**, +9,994%). Our own manifest reconstructs the four raw Reflector observations at 14 decimals (`105742642288368`, `105742379403813`, `10673728301028137`, `10673728301028137`) at `t0`, `t0+300`, `t0+600`, `t0+900` seconds with `t0 = 2026-02-22 00:20:00 UTC`.
- **VERIFIED FACT (SLP-0006, quoting the Script3 incident report)** - The attacker borrowed about **61.3M XLM** and **1.01M USDC** against inflated USTRY collateral; SLP-0006 links the exploiter's borrow transaction `3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657`. The pool was placed on ice and validators quarantined attacker accounts at the overlay layer; SLP-0006 says the quarantine locked roughly **48M XLM**.
- **VERIFIED FACT (0xdefence, BlockSec, Olympix)** - Borrowed amounts are estimated at about **61.25M XLM and 1.0M USDC**; loss estimates range from **$10.2M** (Olympix) to **$10.86M** (BlockSec headline "$10M+"). These are third-party estimates; we did not re-measure them.
- **VERIFIED FACT (BlockSec, Olympix)** - Public analyses attribute the failure to **oracle configuration / risk controls at the pool level** (the pool accepted a spot price from a thin market as collateral valuation), not to a bug in Blend V2's core contracts.
- **VERIFIED FACT (our own Horizon queries, re-checked by `tools/verify-evidence.js`)** - Two successful `invoke_host_function` transactions from the incident source account exist on mainnet: `ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff` (ledger 61,340,384, 00:22:09Z) and `3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657` (ledger 61,340,408, 00:24:27Z). **Attribution caveat:** the postmortems do not print these raw hashes; they were located through Horizon as successful invocations from the incident source account in the minutes after the last trace observation. Calling them the exploit borrows is an attribution from the public timeline, and the verifier checks only the on-chain facts.
- **REASONABLE INFERENCE** - The oracle "told the truth" about the manipulated market: the failure was not a wrong number in isolation, but the absence of an economic sanity layer between the oracle reading and the lending decision.
- **OPEN QUESTION** - The exact configuration of the victim pool (oracle adapter, parameters, ledger keys, pre/post balances) is not public in the sources we read and cannot be recovered from the public RPC (the incident ledger 61,340,384 predates the testnet RPC window and mainnet archive snapshots were not obtained). We do not claim a state-level fork.

The full timeline and what our reconstruction does and does not reproduce is in [`INCIDENT_ANALYSIS.md`](INCIDENT_ANALYSIS.md).

---

## 3. The ecosystem: Stellar oracle providers and standards

Primary source: Stellar Developers documentation, *"Oracle Providers"* (fetched 2026-12-21) - <https://developers.stellar.org/docs/data/oracles/oracle-providers>.

- **VERIFIED FACT** - **Reflector** is a set of Soroban contracts fed by a peer-to-peer network of data-provider nodes. Its public feeds include Stellar DEX prices, external CEX/DEX prices and fiat FX rates, and are SEP-40 compatible. The DEX feed is the one SLP-0006 says was manipulated in the incident. Reflector lists Blend, OrbitCDP, DeFindex, Laina, EquitX, Slender and XOXNO among integrations.
- **VERIFIED FACT** - **RedStone** launched on Stellar mainnet in March 2026 and uses a push model: relayers write signed, multi-source aggregated prices when a feed moves beyond a deviation threshold (0.01%-0.5%) or at least once per heartbeat (typically 12-24 hours). Feeds are available as a SEP-40 contract and as per-asset MultiFeed contracts. The Stellar docs list XLM, BTC, ETH, USDC, EURC, PYUSD, USDT0, USDe/sUSDe and tokenised assets including **USTRY**, BENJI, CETES, TESOURO and others. The contracts were audited by Veridise and Zenith (links on the Stellar docs page). The docs state that freshness is enforced at read time.
- **VERIFIED FACT** - **Band** has mainnet and testnet contracts on Stellar (BandChain-based, `get_reference_data`-style interface, not SEP-40).
- **VERIFIED FACT** - **DIA** has a testnet oracle contract on Stellar.
- **VERIFIED FACT** - **Pyth** uses a pull model: signed updates are fetched off-chain and verified on-chain through Pyth's verifier contract; receiving feeds requires a subscription; the Stellar contracts were audited by Zellic (report linked from the Stellar docs page).
- **VERIFIED FACT** - **Chainlink Data Feeds** went live on Stellar on 2026-09-29 (Chainlink changelog - <https://docs.chain.link/changelog/data-feeds-expands-to-stellar-24429>). A single proxy contract serves every feed, selected by a 32-byte `data_id`; the proxy is **not** SEP-40 compatible; answers are returned at 18 decimals. Chainlink Data Streams is also live. The Stellar docs list XOXNO as an integration.
- **VERIFIED FACT (SEP-40, status Draft, created 2023-02-17, updated 2023-05-13)** - The Oracle Consumer Interface defines `PriceFeedTrait` (`base`, `assets`, `decimals`, `resolution`, `price`, `prices`, `lastprice`) returning `PriceData { price: i128, timestamp: u64 }`. Its consumer best practices explicitly recommend: **staleness checks, multiple providers, TWAP, anomaly safeguards, avoiding illiquid assets, delays against flash loans, checking ownership/auth**, and using a **proxy oracle contract** when the consumer is non-upgradeable or templated. It notes that implementations exist, with Reflector named.
- **REASONABLE INFERENCE** - A richer oracle-provider market (six providers, multiple interface styles) does not by itself remove the consumer-side failure mode of the incident. Every provider returns *a price and a timestamp*; none of the Stellar interfaces promises that the price is economically safe to lend 70% against. That decision still belongs to the pool's risk layer.
- **REASONABLE INFERENCE** - Because interfaces diverge (SEP-40, Chainlink `data_id`, Pyth pull, Band reference data), a firewall that consumes a normalised snapshot is most naturally paired with a SEP-40 adapter or a multi-provider aggregator.

---

## 4. Protocol constraints: how Blend pools use oracles

Primary sources (fetched 2026-12-21):

- Blend docs, *"Selecting an Oracle"* - <https://docs.blend.capital/pool-creators/selecting-an-oracle.md>
- Blend docs, *"Setting up a pool"* - <https://docs.blend.capital/pool-creators/tutorial-setting-up-a-pool>
- Blend sample oracle aggregator - <https://github.com/blend-capital/oracle-aggregator>

- **VERIFIED FACT** - Blend pool docs state that the oracle **cannot be changed after a pool is created**, and that a single oracle contract serves all assets in the pool.
- **VERIFIED FACT** - The oracle must implement SEP-40 `lastprice` and `decimals`; the pool always calls it with `Asset::Stellar(contract_address)` for the asset.
- **VERIFIED FACT** - Blend's docs explicitly allow an **oracle adapter** in front of raw feeds to aggregate multiple sources or apply a TWAP, and discuss spot vs TWAP (GM-TWAP) and aggregating sources.
- **VERIFIED FACT** - Pool deployment goes through a Pool Factory with `(admin, name, salt, oracle, backstop_take_rate, max_positions, min_collateral)`; pools have statuses including active, on-ice and frozen, and the admin can be transferred.
- **DESIGN ASSUMPTION / REASONABLE INFERENCE** - An immutable oracle slot means a pool creator who wants protection must choose it **at pool creation**. A firewall therefore has two realistic integration shapes: (a) a pool created with the firewall-aware adapter/oracle as its oracle, or (b) a pool/wrapper that routes borrow/withdraw/liquidate through the firewall as guard, as our reference `lending-pool` does. We did not deploy or modify any Blend pool; integration guidance is in [`INTEGRATION.md`](INTEGRATION.md).
- **OPEN QUESTION** - Whether Blend's actual pool contract would call a firewall-contract oracle on every risk operation with enough information (LTV, exposure, liquidation) for the firewall to apply full policy. Our reference pool uses a guard pattern instead; a production adapter design is future work.

---

## 5. What security practice expects (SDF guidance)

Primary source (fetched 2026-12-21): Stellar Development Foundation, *"Stellar DeFi Security Standards and Best Practices"* (Justin Rice) - <https://stellar.org/blog/ecosystem/stellar-defi-security-standards-and-best-practices>.

- **VERIFIED FACT** - The SDF guidance tells pre-audit projects to say so unmistakably and not market themselves as production-ready.
- **VERIFIED FACT** - On economic risk it recommends stress testing, concentration limits, liquidation simulations, **oracle manipulation modelling**, parameter-change review with timelocks, and capital buffers.
- **VERIFIED FACT** - On oracle risk it recommends **"price deviation guards, time-weighted averages, multi-source consensus, and circuit breakers"** and says *"trust no single price feed for liquidation decisions if you can avoid it."*
- **VERIFIED FACT** - It recommends real-time monitoring and alerting, an incident lead, a preliminary report within 48 hours, a full post-mortem, and user transparency/risk pages.
- **VERIFIED FACT** - It recommends disclosing privileged roles and using multisig/hardware keys, timelocks, scoped emergency powers, and a bug bounty/disclosure policy.

How this project maps to that guidance:

| Guidance | This prototype | Status |
|---|---|---|
| Price deviation guards / multi-source consensus / circuit breakers | Median of 3 sources, spread and per-source deviation caps, 25% single-step breaker | Implemented and tested |
| Oracle manipulation modelling | YieldBlox trace replay on our own contracts; synthetic fault overlays on 721 real days | Implemented |
| Say pre-audit / not production-ready | README, `SECURITY.md`, `LIMITATIONS.md`, UI limitations | Implemented |
| Time-weighted averages | Not implemented | **Gap** - listed in `LIMITATIONS.md`, future work |
| Multisig / timelocks / role separation | Single admin key | **Gap** - documented accepted risk |
| Monitoring/alerting, incident runbook | Not implemented | **Gap** - out of scope for the prototype |
| Disclosure policy | `SECURITY.md` | Implemented |
| External audit / formal verification | Not performed | **Gap** - stated everywhere |

---

## 6. Security tooling in the Stellar ecosystem

- **VERIFIED FACT** - SDF runs a **Soroban Audit Bank** that co-funds audits - <https://stellar.org/grants-and-funding/soroban-audit-bank>. Certora, one of the audit firms, describes auditing Soroban contracts - <https://certora.com/blog/auditing-smart-contracts-stellar>.
- **VERIFIED FACT** - **CoinFabrik Scout** is an open-source static analysis / linter tool for Soroban contracts - <https://github.com/coinfabrik/scout-soroban>.
- **VERIFIED FACT** - The **Stellar Security Portal** curates Soroban audit reports and vulnerabilities - <https://stellarsecurityportal.com>.
- **UNVERIFIED CLAIM** - A secondhand ecosystem listing says Scout 0.3.17 added SDK 28 support in September 2026 and that the Audit Bank accepts Scout and Certora formal verification. We did not confirm these version/acceptance details from a primary source and do not rely on them.
- **DESIGN ASSUMPTION** - We did not run an external audit or a linter in this build. The internal review is in [`AUDIT.md`](AUDIT.md) and the adversarial final audit is in [`FINAL_AUDIT.md`](FINAL_AUDIT.md). Running Scout or another Soroban linter in CI is a sensible next step, not a claim of this submission.

---

## 7. Prior art and adjacent defences (what already exists)

- **VERIFIED FACT** - Oracle-provider safeguards already exist in various forms: RedStone's deviation-threshold/heartbeat push updates and multi-source aggregation; Pyth's first-party signed data; Chainlink's decentralised data feeds. SEP-40 itself recommends TWAPs, multiple providers and anomaly checks on the consumer side.
- **VERIFIED FACT** - Blend explicitly supports oracle adapters that aggregate feeds or impose a TWAP, and its docs discuss GM-TWAP vs spot oracles.
- **VERIFIED FACT** - SDF's security guidance recommends deviation guards, TWAPs, multi-source consensus and circuit breakers, and describes monitoring and incident response.
- **REASONABLE INFERENCE** - The incident happened despite these practices being known because the pool operator selected a configuration that consumed a thin-market spot price, and the immutable-oracle design meant the protection had to be chosen at pool creation. The gap is therefore less "nobody knows about TWAPs" and more "there is no reusable, testable, on-chain guard that sits between any price source and the lending decision, and no public evidence harness for it."
- **OPEN QUESTION** - We have not found a public, audited, production Stellar contract that is specifically an in-path oracle firewall with published adversarial/economic test evidence. This is a statement about our search, not a claim that none exists. A fuller comparison is in [`COMPETITIVE_ANALYSIS.md`](COMPETITIVE_ANALYSIS.md).

---

## 8. Go / No-Go

| Question | Answer | Basis |
|---|---|---|
| Is the problem real and recent enough for this circuit? | **GO** | 2026-02-22 incident, SLP-0006 Final, public loss estimates $10M+ |
| Can a testnet prototype be built and verified inside the submission window? | **GO** | 4 crates, 100 tests, live testnet E2E and 141/141 live verifier checks already exist |
| Is the scope honest for a hackathon prototype? | **GO, with explicit limits** | No external audit, no TWAP, single admin key, synthetic replay not a fork - all disclosed |
| Can judges confirm the core claims without trusting us? | **GO** | One command re-reads live testnet RPC/Horizon state; contract IDs and tx hashes are public |
| Is the repository eligible as it stands? | **NO-GO until owner decision** | Rules require a **public** repository; it is currently private by the owner's instruction |
| Is it production-ready? | **NO** | Pre-audit prototype; not deployed to mainnet; not production-ready |

Overall: **GO for a testnet hackathon submission that states its limits; NO-GO for any production or "prevents the exploit" claim.** The only blocking eligibility item is the repository visibility decision.

---

## 9. Open questions

1. Repository visibility: public (rules requirement) vs private (owner instruction) - owner decision needed before 2026-12-29 20:00 UTC.
2. Should the demo be hosted at a public URL, or is the local run command plus repository enough? (Rules accept either a live link or clear run instructions; video is optional.)
3. Which provider adapter should be built first for a real integration: SEP-40 (Reflector/RedStone), Chainlink `data_id`, or Pyth pull?
4. How would the firewall's accepted-price state and policy be bootstrapped safely for a newly listed thin-market asset (first-observation problem)?
5. Whether a production version should move policy checks into a Blend-compatible oracle adapter or remain a guard contract in front of a pool.
