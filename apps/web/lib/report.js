'use strict';

/**
 * Assembles the read-only data model served to the Oracle Firewall demo UI.
 *
 * Every value comes from a committed evidence file (or is computed directly
 * from one). Nothing here is a live chain read; live reads live in live.js
 * and the UI labels them separately. Scenario steps reference real evidence
 * transaction labels by name; if a label is missing, buildReport() throws so
 * a broken reference can never silently render as an empty step.
 *
 * Zero npm dependencies.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const EXPLORER_TESTNET = 'https://stellar.expert/explorer/testnet';
const EXPLORER_MAINNET = 'https://stellar.expert/explorer/public';

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const sha256File = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');

// Documented incident-trace fixture values (crates/oracle-firewall/tests/common/mod.rs):
// Reflector raw 14-decimal USTRY observations truncated to 7 decimals by guard-core.
const TRACE = {
  honest_first_e7: 10574264, // $1.0574264  (00:05:00Z observation)
  honest_last_e7: 10574237, // $1.0574237  (00:10:00Z observation, the breaker baseline)
  inflated_e7: 1067372830, // $106.7372830 (00:15:00Z and 00:20:00Z observations)
  raw14: ['105742642288368', '105742379403813', '10673728301028137', '10673728301028137'],
  timestamps: [1771718700, 1771719000, 1771719300, 1771719600],
};
TRACE.ratio = Number((TRACE.inflated_e7 / TRACE.honest_last_e7).toFixed(2));
TRACE.move_pct = Number((((TRACE.inflated_e7 / TRACE.honest_last_e7) - 1) * 100).toFixed(2));

const EVIDENCE_FILES = [
  'evidence/manifest.json',
  'evidence/testnet_e2e.json',
  'evidence/verification_report.json',
  'evidence/rpc_archive.json',
  'evidence/ttl_extension.json',
  'evidence/test_report.json',
  'evidence/test_run.log',
  'evidence/dataset_eval.json',
  'evidence/benchmarks/local_bench.json',
  'data/observations.json',
];

function buildReport() {
  const manifest = readJson('evidence/manifest.json');
  const e2e = readJson('evidence/testnet_e2e.json');
  const verification = readJson('evidence/verification_report.json');
  const ttl = readJson('evidence/ttl_extension.json');
  const testReport = readJson('evidence/test_report.json');
  const dataset = readJson('evidence/dataset_eval.json');
  const bench = readJson('evidence/benchmarks/local_bench.json');
  const archive = readJson('evidence/rpc_archive.json');

  const txByLabel = new Map(e2e.transactions.map((t) => [t.label, t]));
  const keyByLabel = manifest.key_transactions;

  function slimTx(t) {
    const chargedTotal = t.charged_fees && t.charged_fees.charged && t.charged_fees.charged.total;
    const feeStroops = chargedTotal != null && /^[0-9]+$/.test(String(chargedTotal)) ? String(chargedTotal) : null;
    return {
      label: t.label,
      phase: t.phase,
      outcome: t.outcome,
      status: t.status || null,
      tx_hash: t.tx_hash || null,
      ledger: t.ledger != null ? Number(t.ledger) : null,
      created_at_unix: t.created_at != null ? String(t.created_at) : null,
      created_at_utc: t.created_at != null ? new Date(Number(t.created_at) * 1000).toISOString() : null,
      fee_stroops: feeStroops,
      fee_xlm: feeStroops == null ? null : Number((Number(feeStroops) / 1e7).toFixed(7)),
      latency_ms: t.latency && t.latency.submit_to_confirmation_wall_ms != null ? Number(t.latency.submit_to_confirmation_wall_ms) : null,
      explorer: t.tx_hash ? `${EXPLORER_TESTNET}/tx/${t.tx_hash}` : null,
    };
  }

  const txs = Object.fromEntries(e2e.transactions.map((t) => [t.label, slimTx(t)]));

  // Decoded on-chain return values and events observed by the verifier from
  // the hash-pinned RPC archive (anchored to live Horizon envelope/result).
  const checks = verification.checks;
  const checkById = new Map(checks.map((c) => [c.id, c]));
  function observedOutcome(label) {
    const c = checkById.get(`outcome.${label}.return_value`);
    return c && c.details && c.details.observed ? c.details.observed : null;
  }
  function observedEvents(label) {
    const prefix = `outcome.${label}.event.`;
    const out = [];
    for (const c of checks) {
      if (c.id.startsWith(prefix) && c.details && Array.isArray(c.details.observed_events)) {
        for (const ev of c.details.observed_events) out.push(ev);
      }
    }
    return out;
  }
  function keyOutcome(label) {
    const spec = keyByLabel[label];
    if (!spec) return null;
    return {
      label,
      description: spec.description || null,
      tx_hash: spec.tx_hash,
      explorer: `${EXPLORER_TESTNET}/tx/${spec.tx_hash}`,
      expected: spec.expect_return || null,
      observed: observedOutcome(label),
      events: observedEvents(label),
    };
  }

  // Final counters are read live by the verifier. Use the verifier's own values
  // instead of duplicating them by hand, so a future evidence refresh cannot
  // leave the scenario text showing stale counters.
  const statsCheck = checkById.get('state.firewall_stats');
  const firewallStats =
    (statsCheck && statsCheck.details && (statsCheck.details.live || statsCheck.details.recorded)) ||
    e2e.phases.firewall_stats ||
    null;

  // -------------------------------------------------------------------------
  // Scenario definitions (all references validated against evidence)
  // -------------------------------------------------------------------------
  const txRefs = (pairs) =>
    pairs.map(([label, note]) => {
      if (!txByLabel.has(label)) throw new Error(`scenario references missing tx label: ${label}`);
      return { label, note };
    });

  const usdcSnapshot = (key) => [
    { asset: 'usdc', holder: 'pool_protected', label: 'Protected pool · USDC', tone: 'protected' },
    { asset: 'usdc', holder: 'pool_baseline', label: 'Baseline pool · USDC', tone: 'baseline' },
    { asset: 'usdc', holder: 'attacker', label: 'Attacker · USDC', tone: 'neutral' },
  ];

  const attack = {
    id: 'attack',
    label: 'Attack path',
    kicker: 'The same 100,000 USTRY collateral and the same 150,000 USDC borrow attempt, with and without the firewall.',
    intro:
      'Both pools run the same lending-pool WASM and our own testnet SACs. The protected pool can only be moved by the firewall contract; the baseline pool is guarded by an operator key and never reads a price. Switch the path to compare what happened to the money.',
    hasPaths: true,
    paths: [
      { id: 'protected', label: 'With firewall', hint: 'Protected pool' },
      { id: 'baseline', label: 'Without firewall', hint: 'Baseline pool (no oracle or LTV checks)' },
    ],
    steps: [
      {
        id: 'scene',
        path: 'shared',
        eyebrow: 'Set the scene',
        title: 'Two pools, one attacker, the same starting balances',
        body:
          'Our testnet run seeds the protected pool with 300,000 test USDC and the baseline pool with 200,000 test USDC. The attacker holds 200,000 test USDC and 200,000 test USTRY. Oracle prices start honest: XLM $0.1609348, USDC $1.00, USTRY $1.0574264.',
        metrics: [
          { label: 'Protected pool USDC', value: '300,000' },
          { label: 'Baseline pool USDC', value: '200,000' },
          { label: 'Attacker USDC', value: '200,000' },
        ],
        snapshot: 'after_legit_flow',
        snapshotCells: usdcSnapshot(),
      },
      {
        id: 'collateral',
        path: 'shared',
        eyebrow: 'Collateral deposit',
        title: 'Attacker posts 100,000 USTRY in each pool',
        body:
          'Depositing collateral is permissionless on purpose: it only makes a position safer. At the honest price the collateral is worth $105,742.64, which supports at most $74,019.85 of debt at the 70% LTV cap.',
        txs: txRefs([
          ['attacker_deposit_100000_ustry_protected', 'Protected pool · deposit via firewall'],
          ['attacker_deposit_100000_ustry_baseline', 'Baseline pool · deposit directly'],
        ]),
        metrics: [
          { label: 'Collateral value at honest price', value: '$105,742.64' },
          { label: '70% LTV capacity', value: '$74,019.85' },
          { label: 'Borrow requested', value: '150,000 USDC' },
        ],
      },
      {
        id: 'honest-reject',
        path: 'protected',
        eyebrow: 'Protected · honest price',
        title: 'A 150,000 USDC borrow is rejected: above LTV capacity (code 15)',
        body:
          'Before any manipulation, the attacker already asks for 150,000 USDC. borrow_checked returns accepted=false, code=15 InsufficientCollateral. The call lands as a successful transaction that emits (fw, rejected) from the firewall and nothing at all from the pool. (The evidence label contains the word “inflated” for historical reasons; the recorded note and price state show this call ran at the honest price.)',
        txs: txRefs([['attacker_borrow_150000_usdc_with_inflated_ustry_protected', 'First protected attack call · honest USTRY price']]),
        keyOutcome: 'attacker_borrow_150000_usdc_with_inflated_ustry_protected',
        outcome: {
          tone: 'blocked',
          heading: 'Rejected before the pool is called',
          code: 15,
          code_name: 'InsufficientCollateral',
          detail: 'The oracle prices were valid; the position simply cannot carry the debt. No balance, debt, price state or accepted counter changes.',
        },
      },
      {
        id: 'inflate',
        path: 'shared',
        eyebrow: 'Oracle manipulation',
        title: 'All three sources print $106.7372830, the price in the public incident trace',
        body:
          'The three publisher keys write the manipulated USTRY observation from the YieldBlox trace, about 100.9× the last honest price and a +9,994% step. USDC observations are refreshed so the second asset is fresh too. The registry cannot tell that a price is uneconomic; it only stores what its registered publishers sign.',
        txGroups: [
          {
            caption: 'Publish inflated USTRY · 3 sources',
            labels: ['publish_ustry_inflated_source_1', 'publish_ustry_inflated_source_2', 'publish_ustry_inflated_source_3'],
          },
          {
            caption: 'Refresh USDC · 3 sources',
            labels: ['publish_usdc_refresh_at_inflated_source_1', 'publish_usdc_refresh_at_inflated_source_2', 'publish_usdc_refresh_at_inflated_source_3'],
          },
        ],
        metrics: [
          { label: 'Last accepted USTRY', value: '$1.0574237' },
          { label: 'Manipulated print', value: '$106.7372830' },
          { label: 'Single-step move', value: '+9,994% (≈100.9×)' },
        ],
      },
      {
        id: 'inflated-reject',
        path: 'protected',
        eyebrow: 'Protected · manipulated price',
        title: 'The circuit breaker rejects the inflated-price borrow (code 12)',
        body:
          'Because all three sources agree, the median, spread and per-source deviation checks all pass. The firewall then compares the median with the last accepted USTRY price: a +9,994% single-step move breaks the ±25% cap. borrow_checked returns accepted=false, code=12 CircuitBreaker, emits (fw, rejected), and the pool receives no call and emits no event. The price state stays at the last accepted honest value.',
        txs: txRefs([['attacker_borrow_150000_usdc_after_inflated_ustry_protected', 'Inflated-price attempt on protected pool']]),
        keyOutcome: 'attacker_borrow_150000_usdc_after_inflated_ustry_protected',
        outcome: {
          tone: 'blocked',
          heading: 'Rejected by the circuit breaker · no funds move',
          code: 12,
          code_name: 'CircuitBreaker',
          detail: 'Decoded from the hash-pinned raw RPC response: accepted=false, code=12; event (fw, rejected) with data[3]=12; zero events from the protected pool.',
        },
        snapshot: 'after_protected_attack',
        snapshotCells: usdcSnapshot(),
      },
      {
        id: 'restore-borrow',
        path: 'protected',
        eyebrow: 'Protected · honest price restored',
        title: 'Borrowing resumes: 50,000 USDC accepted within capacity, then repaid',
        body:
          'When the three sources restore the honest USTRY price and USDC is refreshed, a 50,000 USDC borrow against the same collateral is accepted (code 0, 3 sources used) and then repaid in full. The breaker is a speed limit, not a latch: legitimate borrowing works again as soon as an honest price can be synced.',
        txs: txRefs([
          ['attacker_borrow_50000_usdc_at_honest_ustry_protected', 'Accepted · 50,000 USDC'],
          ['attacker_repay_50000_usdc', 'Repaid in full'],
        ]),
        keyOutcome: 'attacker_borrow_50000_usdc_at_honest_ustry_protected',
        outcome: {
          tone: 'accepted',
          heading: 'Accepted within the 70% LTV cap',
          code: 0,
          code_name: 'Accepted',
          detail: 'Decoded return value: accepted=true, code=0, debt_value_e7=500,000 USDC, collateral_price_e7=$1.0574264, 3 sources used.',
        },
      },
      {
        id: 'baseline-borrow',
        path: 'baseline',
        eyebrow: 'Baseline · no firewall in the path',
        title: 'The baseline pool pays out 150,000 USDC with no price or LTV check',
        body:
          'The baseline pool has the same bytecode, but its guard is an operator key and it never reads the oracle. The operator’s 150,000 USDC borrow against 100,000 USTRY succeeds: the pool emits (pool, borrow) for 150,000 USDC and the transaction lands SUCCESS. The baseline does not depend on the manipulated price at all — it models a pool with no risk gate, which is the counterfactual the firewall is meant to remove.',
        txs: txRefs([['operator_borrow_150000_usdc_against_100000_ustry_baseline', 'Baseline pool · unchecked borrow']]),
        keyOutcome: 'operator_borrow_150000_usdc_against_100000_ustry_baseline',
        outcome: {
          tone: 'drained',
          heading: 'Unchecked borrow lands: baseline pool loses 150,000 USDC',
          code: null,
          code_name: 'No firewall check',
          detail: 'Decoded events: (pool, borrow) from the baseline pool with data[3]=150,000 USDC; no event from the firewall. The pool’s USDC falls from 200,000 to 50,000.',
        },
        snapshot: 'after_baseline_attack',
        snapshotCells: usdcSnapshot(),
      },
      {
        id: 'compare',
        path: 'shared',
        eyebrow: 'After the attack',
        title: 'Protected pool: 300,000 USDC. Baseline pool: 50,000 USDC.',
        body:
          'The attacker’s USDC balance is 350,000: the original 200,000 plus 150,000 taken from the unprotected baseline pool only. The protected pool paid out 0 to the attacker and still holds the 100,000 USTRY posted as collateral. The later liquidation scenario changes the protected pool by an unrelated, legitimate 112.65436 USDC borrow (20 repaid), which is why the final snapshot reads 299,907.34564.',
        snapshot: 'after_baseline_attack',
        snapshotCells: usdcSnapshot(),
        compareRows: [
          ['usdc', 'pool_protected'],
          ['usdc', 'pool_baseline'],
          ['usdc', 'attacker'],
        ],
        phaseNotes: [{ key: 'pool_liquidity_usdc', note: 'Live pool liquidity(usdc) recorded at the end of the run' }],
      },
    ],
  };

  const liquidation = {
    id: 'liquidation',
    label: 'Forced liquidation',
    kicker: 'A genuine 24% XLM drop is accepted; liquidation pays only when the position is actually under water.',
    intro:
      'The breaker must allow real market moves. On testnet, a 24% XLM drop sits inside the 25% limit, is accepted, and makes a borrower’s position liquidatable. A healthy position cannot be liquidated.',
    steps: [
      {
        id: 'open',
        path: 'shared',
        eyebrow: 'Legitimate borrower',
        title: 'A user deposits 1,000 XLM and borrows at the 70% capacity boundary',
        body:
          'With XLM at $0.1609348, 1,000 XLM is worth $160.9348, so the 70% LTV capacity is 112.65436 USDC. The borrow is accepted through the firewall and the strict entry point.',
        txs: txRefs([
          ['user_deposit_1000_xlm_for_liquidation', 'Deposit 1,000 XLM'],
          ['user_borrow_70pct_capacity_for_liquidation', 'Borrow 112.65436 USDC'],
        ]),
        metrics: [
          { label: 'Collateral', value: '1,000 XLM' },
          { label: 'Collateral value', value: '$160.9348' },
          { label: 'Debt', value: '112.65436 USDC' },
        ],
      },
      {
        id: 'healthy-reject',
        path: 'shared',
        eyebrow: 'Liquidation guard',
        title: 'Trying to liquidate the healthy position fails simulation (code 17)',
        body:
          'The strict liquidate entry point reverts with NotLiquidatable (code 17) while the position is healthy. Because it reverts, no transaction was submitted and no hash exists — the evidence records the simulation failure rather than inventing a transaction.',
        phaseNotes: [{ key: 'unsafe_liquidation_while_healthy', note: 'Simulation-only rejection · no transaction was submitted' }],
        outcome: {
          tone: 'blocked',
          heading: 'Simulation rejects the healthy liquidation',
          code: 17,
          code_name: 'NotLiquidatable',
          detail: 'collateral × 80% = $128.75, debt = $112.65436 → the position is healthy; strict liquidate reverts before submission.',
        },
      },
      {
        id: 'crash',
        path: 'shared',
        eyebrow: 'Real move inside the breaker',
        title: 'XLM drops 24%: $0.1609348 → $0.1223104 and the sync is accepted',
        body:
          'The three sources publish the lower XLM price and the firewall accepts the sync because the move is below the 25% single-step limit. The position is now under water: 1,000 XLM × 80% = $97.85 < $112.65436 debt.',
        txs: txRefs([['sync_xlm_24pct_drop', 'sync_price(XLM) · accepted']]),
        metrics: [
          { label: 'Price before', value: '$0.1609348' },
          { label: 'Price after', value: '$0.1223104' },
          { label: 'Move', value: '−24.00% (limit ±25%)' },
        ],
      },
      {
        id: 'liquidate',
        path: 'shared',
        eyebrow: 'Liquidation executes',
        title: 'Liquidator repays 20 USDC and seizes 171.6943122 XLM',
        body:
          'The liquidator repays 20 USDC, reducing the user’s debt. The firewall computes the seize amount itself — ceil(20 × 1.05 / $0.1223104) = 171.6943122 XLM with the 5% bonus — and passes it to the pool. The liquidator cannot choose a larger amount. Events: (fw, liq_ok) and (pool, liquidate).',
        txs: txRefs([['liquidator_liquidate_20_usdc', 'Liquidate 20 USDC of debt']]),
        keyOutcome: 'liquidator_liquidate_20_usdc',
        outcome: {
          tone: 'accepted',
          heading: 'Accepted · collateral seized by the firewall’s formula',
          code: 0,
          code_name: 'Accepted',
          detail: 'Decoded: accepted=true, code=0, collateral_price_e7=$0.1223104, seize_amount=171.6943122 XLM, 3 sources used. Liquidator XLM: 10,000 → 10,171.6943122.',
        },
        snapshot: 'after_liquidation',
        snapshotCells: [
          { asset: 'xlm', holder: 'liquidator', label: 'Liquidator · XLM', tone: 'neutral' },
          { asset: 'xlm', holder: 'user', label: 'User · XLM', tone: 'neutral' },
          { asset: 'usdc', holder: 'user', label: 'User · USDC', tone: 'neutral' },
          { asset: 'usdc', holder: 'pool_protected', label: 'Protected pool · USDC', tone: 'protected' },
        ],
      },
    ],
  };

  const failure = {
    id: 'failure',
    label: 'Outage, staleness & bypass',
    kicker: 'Fail closed on oracle outage, stale observations and direct calls to the pool.',
    intro:
      'Protection is also about what happens when the oracle cannot answer or a caller tries to skip the guard. Every case below is recorded from real testnet transactions.',
    steps: [
      {
        id: 'maintenance',
        path: 'shared',
        eyebrow: 'Oracle outage',
        title: 'Registry maintenance → OracleUnavailable (code 103), nothing moves',
        body:
          'The registry admin turns on maintenance. get_snapshot fails closed, the firewall maps that to code 103 OracleUnavailable, emits (fw, rejected), and never calls the pool.',
        txs: txRefs([
          ['registry_set_maintenance_true', 'Registry maintenance ON'],
          ['protected_borrow_during_oracle_maintenance', 'borrow_checked → rejected'],
        ]),
        keyOutcome: 'protected_borrow_during_oracle_maintenance',
        outcome: {
          tone: 'blocked',
          heading: 'Rejected · OracleUnavailable',
          code: 103,
          code_name: 'OracleUnavailable',
          detail: 'Decoded: accepted=false, code=103. No events from the protected pool.',
        },
      },
      {
        id: 'recovery',
        path: 'shared',
        eyebrow: 'Recovery',
        title: 'Maintenance off and fresh prices → a 1 USDC borrow is accepted',
        body:
          'After maintenance ends and the three sources republish fresh XLM, USDC and USTRY observations, borrowing works again (then the 1 USDC is repaid). Fail-closed does not mean stuck closed.',
        txs: txRefs([
          ['registry_set_maintenance_false', 'Registry maintenance OFF'],
          ['protected_borrow_after_oracle_recovery', 'borrow_checked → accepted'],
          ['attacker_repay_1_usdc_after_recovery', 'Repay 1 USDC'],
        ]),
        keyOutcome: 'protected_borrow_after_oracle_recovery',
        outcome: {
          tone: 'accepted',
          heading: 'Accepted after recovery',
          code: 0,
          code_name: 'Accepted',
          detail: 'Decoded: accepted=true, code=0, debt_value_e7=1 USDC, 3 sources used.',
        },
      },
      {
        id: 'stale',
        path: 'shared',
        eyebrow: 'Stale observations',
        title: '301-second-old XLM against a 300 s testnet policy → StaleObservation (code 8)',
        body:
          'The testnet run uses a 300 s staleness window so three sequential publisher transactions fit inside it (unit and replay tests cover the 60 s production default). Observations aged 301 s lose quorum and the borrow is rejected before any LTV math.',
        txs: txRefs([['protected_borrow_with_301s_stale_xlm', 'borrow_checked → rejected']]),
        keyOutcome: 'protected_borrow_with_301s_stale_xlm',
        outcome: {
          tone: 'blocked',
          heading: 'Rejected · StaleObservation',
          code: 8,
          code_name: 'StaleObservation',
          detail: 'Decoded: accepted=false, code=8. No events from the protected pool. This was the last recorded rejection (last_reject_code = 8).',
        },
      },
      {
        id: 'bypass',
        path: 'shared',
        eyebrow: 'Access control',
        title: 'Calling the protected pool directly fails on-chain (authorisation)',
        body:
          'The pool only accepts borrow, withdraw_collateral and liquidate from its guard — the firewall contract. Direct calls by the attacker’s key fail authorisation on-chain: the transactions land with status FAILED, and neither the firewall nor the pool emits an event.',
        txs: txRefs([
          ['direct_protected_pool_borrow_bypass', 'Direct pool.borrow → FAILED'],
          ['direct_protected_pool_withdraw_bypass', 'Direct pool.withdraw_collateral → FAILED'],
        ]),
        phaseNotes: [
          { key: 'direct_protected_pool_borrow_bypass', note: 'Landed with status FAILED · auth rejected' },
          { key: 'direct_protected_pool_withdraw_bypass', note: 'Landed with status FAILED · auth rejected' },
        ],
      },
      {
        id: 'stats',
        path: 'shared',
        eyebrow: 'Final counters',
        title: 'Firewall stats at the end of the run',
        body:
          'These counters were re-read live from the firewall contract by the verifier. They are not edited by hand: stats() on-chain must equal the recorded values.',
        stats: firewallStats
          ? [
              { label: 'Accepted decisions', value: String(firewallStats.accepted) },
              { label: 'Rejected decisions', value: String(firewallStats.rejected) },
              { label: 'Price syncs', value: String(firewallStats.price_syncs) },
              { label: 'Last reject code', value: String(firewallStats.last_reject_code) },
            ]
          : [],
        snapshot: 'after_liquidation',
        snapshotCells: [
          { asset: 'usdc', holder: 'pool_protected', label: 'Protected pool · USDC', tone: 'protected' },
          { asset: 'usdc', holder: 'pool_baseline', label: 'Baseline pool · USDC', tone: 'baseline' },
          { asset: 'xlm', holder: 'liquidator', label: 'Liquidator · XLM', tone: 'neutral' },
        ],
      },
    ],
  };

  // Attach resolved tx summaries to scenario steps so the client does not
  // need a second lookup table (it still gets the full txs map).
  function resolveScenario(scn) {
    return {
      ...scn,
      steps: scn.steps.map((step) => ({
        ...step,
        txs: step.txs || null,
        txGroups: step.txGroups
          ? step.txGroups.map((group) => {
              for (const label of group.labels) {
                if (!txByLabel.has(label)) throw new Error(`scenario group references missing label: ${label}`);
              }
              return { caption: group.caption, labels: group.labels };
            })
          : null,
        phaseNotes: step.phaseNotes
          ? step.phaseNotes.map((n) => {
              if (!(n.key in e2e.phases)) throw new Error(`scenario references missing phase: ${n.key}`);
              return { ...n, phase: e2e.phases[n.key] };
            })
          : null,
        key: step.keyOutcome ? keyOutcome(step.keyOutcome) : null,
      })),
    };
  }

  const scenarios = [attack, liquidation, failure].map(resolveScenario);

  // -------------------------------------------------------------------------
  // Verification report (recorded) grouped for display
  // -------------------------------------------------------------------------
  const groups = new Map();
  for (const c of checks) {
    const group = c.id.split('.')[0] || 'other';
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push({
      id: c.id,
      description: c.description,
      passed: Boolean(c.passed),
    });
  }
  const verificationGroups = [...groups.entries()].map(([id, items]) => ({
    id,
    total: items.length,
    passed: items.filter((i) => i.passed).length,
    items,
  }));
  const ttlCheck = checkById.get('lifetime.storage_ttl');
  const stateCheck = checkById.get('state.balances.final');
  const txRpcCheck = checkById.get('chain.transactions.rpc');

  // -------------------------------------------------------------------------
  // Testnet fee / latency summary (computed from the 112 landed transactions)
  // -------------------------------------------------------------------------
  const landed = e2e.transactions.filter((t) => t.tx_hash);
  const latencies = landed
    .map((t) => (t.latency && t.latency.submit_to_confirmation_wall_ms != null ? Number(t.latency.submit_to_confirmation_wall_ms) : null))
    .filter((v) => v != null)
    .sort((a, b) => a - b);
  // Same nearest-rank definition as tools/build-manifest.js so the dashboard
  // can never show a percentile that differs from the committed manifest.
  const pct = (arr, p) => {
    if (!arr.length) return null;
    const idx = Math.min(arr.length - 1, Math.max(0, Math.floor((p / 100) * (arr.length - 1))));
    return arr[idx];
  };
  const sorobanTxs = e2e.transactions.filter((t) => t.charged_fees && t.charged_fees.charged && t.charged_fees.charged.total != null);
  const sorobanFees = sorobanTxs.reduce((sum, t) => sum + Number(t.charged_fees.charged.total), 0);
  const classicTxs = landed.filter((t) => !(t.charged_fees && t.charged_fees.charged && t.charged_fees.charged.total != null));
  const fees = {
    recorded_entries: e2e.transactions.length,
    landed: landed.length,
    successful: e2e.transactions.filter((t) => t.status === 'SUCCESS').length,
    failed: e2e.transactions.filter((t) => t.status === 'FAILED').length,
    simulation_only: e2e.transactions.filter((t) => t.outcome === 'simulation_failed').length,
    soroban_charged_count: sorobanTxs.length,
    soroban_fee_stroops: String(sorobanFees),
    soroban_fee_xlm: Number((sorobanFees / 1e7).toFixed(7)),
    classic_count: classicTxs.length,
    latency: {
      samples: latencies.length,
      p50_ms: pct(latencies, 50),
      p95_ms: pct(latencies, 95),
      min_ms: latencies.length ? latencies[0] : null,
      max_ms: latencies.length ? latencies[latencies.length - 1] : null,
    },
    note:
      'Charged fees and latency are from the 2026-12-20 Stellar testnet run. Latency is wall-clock from submission to the first SDK poll that sees a ledger (SDK polling loop included), not validator execution time and not a mainnet claim.',
  };

  const benchComparisons = (bench.comparisons || []).map((c) => ({
    operation: c.operation,
    baseline_operation: c.baseline_operation,
    protected_operation: c.protected_operation,
    note: c.note || null,
    instructions_baseline: c.median_instructions.baseline,
    instructions_protected: c.median_instructions.protected,
    instructions_ratio: Number(c.median_instructions.protected_over_baseline.toFixed(2)),
    fee_baseline: c.median_fee_estimate_stroops.baseline,
    fee_protected: c.median_fee_estimate_stroops.protected,
    fee_delta: c.median_fee_estimate_stroops.delta,
    mem_baseline: c.median_mem_bytes.baseline,
    mem_protected: c.median_mem_bytes.protected,
  }));

  const unsafeScenarios = dataset.unsafe_operations_on_real_prices.by_scenario.map((s) => ({
    scenario: s.scenario,
    category: s.category,
    cases: s.cases,
    rejected: s.rejected,
    expected_code: s.expected_code,
    matched: s.expected_code_matches,
  }));

  const stateful = dataset.real_snapshot_checks.stateful_daily_chain;

  const report = {
    generated_at_utc: new Date().toISOString(),
    event: {
      name: 'Stellar Hacks: Full Orbit',
      label: 'Hackathon prototype · Stellar testnet',
    },
    network: {
      name: manifest.network.name,
      passphrase: manifest.network.passphrase,
      rpc_url: manifest.network.rpc_url,
      horizon_testnet_url: manifest.network.testnet_horizon_url,
      horizon_mainnet_url: manifest.network.mainnet_horizon_url,
      safety: manifest.network.safety,
    },
    source: {
      commit: manifest.source.source_commit,
      commit_role: manifest.source.source_commit_role,
      environment: manifest.source.environment,
      generated_by: manifest.generated_by,
      generated_at_utc: manifest.generated_at_utc,
    },
    overview: {
      trace: TRACE,
      incident: {
        id: manifest.historical_incident.id,
        title: manifest.historical_incident.title,
        incident_date_utc: manifest.historical_incident.incident_date_utc,
        network: manifest.historical_incident.network,
        protocol: manifest.historical_incident.protocol,
        summary: manifest.historical_incident.summary,
        reported_impact: manifest.historical_incident.reported_impact,
        verified_transactions: manifest.historical_incident.verified_transactions,
        attribution_caveat: manifest.historical_incident.attribution_caveat || null,
        historical_assumptions: manifest.historical_incident.historical_assumptions,
        source_references: manifest.historical_incident.source_references,
      },
    },
    contracts: {
      deployed: manifest.deployed_contracts,
      assets: manifest.test_assets,
      accounts: manifest.accounts,
    },
    lab: {
      run: {
        started_at_utc: e2e.started_at_utc,
        finished_at_utc: e2e.finished_at_utc,
        duration_seconds: e2e.duration_seconds,
        generated_by: e2e.generated_by,
        command: e2e.command,
        sdk: e2e.sdk,
        testnet_policy: e2e.testnet_policy,
        case_count: e2e.case_count,
        all_assertions_passed: e2e.all_assertions_passed,
        assertions_total: e2e.assertions.length,
        assertions_passed: e2e.assertions.filter((a) => a.passed).length,
        expected_vs_actual_total: e2e.expected_vs_actual.length,
        expected_vs_actual_passed: e2e.expected_vs_actual.filter((a) => a.passed).length,
        limitations: e2e.limitations,
        network: e2e.network,
      },
      txs,
      balances: e2e.balances,
      phases: e2e.phases,
      scenarios,
      expected_vs_actual: e2e.expected_vs_actual,
      state_assertions: manifest.state_assertions,
      state_checked_at_utc: stateCheck ? verification.verified_at_utc : null,
      firewall_stats: (() => {
        const c = checkById.get('state.firewall_stats');
        return c && c.details && c.details.live ? c.details.live : null;
      })(),
      pool_liquidity_usdc: {
        protected: (() => {
          const c = checkById.get('state.pool_protected.usdc_liquidity');
          return c && c.details ? c.details.live : null;
        })(),
        baseline: (() => {
          const c = checkById.get('state.pool_baseline.usdc_liquidity');
          return c && c.details ? c.details.live : null;
        })(),
      },
      historical: manifest.historical_incident.verified_transactions,
    },
    metrics: {
      fees,
      tests: {
        totals: testReport.totals,
        cases: testReport.case_accounting || testReport.case_counts_from_tests,
        suites: (testReport.suites || [])
          .filter((s) => (s.passed || 0) + (s.failed || 0) > 0)
          .map((s) => ({ name: s.name || s.binary || s.test_binary, binary: s.binary, passed: s.passed, failed: s.failed })),
        duration_seconds: testReport.duration_seconds,
        started_at_utc: testReport.started_at_utc,
      },
      dataset: {
        dataset: dataset.dataset,
        classification: dataset.classification,
        count: dataset.dataset_derived_case_count,
        stats: dataset.real_price_statistics,
        legit: {
          expected_accept_cases: dataset.legit_operations_on_real_prices.expected_accept_cases,
          expected_accept_rejected: dataset.legit_operations_on_real_prices.expected_accept_rejected,
          boundary_cases_expected_rejected_by_policy: dataset.legit_operations_on_real_prices.boundary_cases_expected_rejected_by_policy,
          boundary_cases_matched: dataset.legit_operations_on_real_prices.boundary_cases_matched,
          note: dataset.legit_operations_on_real_prices.note,
        },
        fresh: dataset.real_snapshot_checks.fresh_state,
        stateful: {
          cases: stateful.cases,
          accepted: stateful.accepted,
          rejected: stateful.rejected,
          false_positive_rate: stateful.false_positive_rate,
          rejected_days: stateful.rejected_days.map((d) => ({ date: d.date, move_bps: d.move_bps, last_accepted_price_e7: d.last_accepted_price_e7, today_median_price_e7: d.today_median_price_e7 })),
          interpretation: stateful.interpretation,
        },
        unsafe_scenarios: unsafeScenarios,
        policy: dataset.policy,
      },
      bench: {
        environment: bench.environment,
        samples_per_operation: bench.samples_per_operation,
        caveats: bench.caveats,
        comparisons: benchComparisons,
        micro: {
          purpose: bench.micro_scenarios.purpose,
          legit_cases: bench.micro_scenarios.legit.cases,
          legit_accepted: bench.micro_scenarios.legit.accepted,
          legit_acceptance_rate: bench.micro_scenarios.legit.acceptance_rate,
          unsafe_cases: bench.micro_scenarios.unsafe.cases,
          unsafe_rejected: bench.micro_scenarios.unsafe.rejected,
          unsafe_expected_code_matches: bench.micro_scenarios.unsafe.code_matches_expected,
          final_stats: bench.micro_scenarios.final_stats,
          position_after_all_rejections_unchanged: bench.micro_scenarios.position_after_all_rejections_unchanged,
        },
      },
    },
    verification: {
      command: verification.command,
      verified_at_utc: verification.verified_at_utc,
      report_generated_by: verification.generated_by,
      summary: verification.summary,
      all_passed: verification.all_passed,
      groups: verificationGroups,
      notes: verification.notes,
      lifetime: verification.evidence_lifetime,
      rpc_retention: ttlCheck && ttlCheck.details ? {
        min_remaining_days: ttlCheck.details.min_remaining_days_at_5s,
        min_remaining_ledgers: ttlCheck.details.min_remaining_ledgers,
        entries_present: ttlCheck.details.present,
        entries_checked: ttlCheck.details.checked,
        latest_ledger: ttlCheck.details.latest_ledger,
      } : null,
      rpc_sources: txRpcCheck && txRpcCheck.details ? txRpcCheck.details : null,
      check_total: checks.length,
      check_passed: checks.filter((c) => c.passed).length,
    },
    evidence: {
      lifetime_record: {
        goal: manifest.evidence_lifetime.goal,
        rpc_history_pruning: manifest.evidence_lifetime.rpc_history_pruning,
        rpc_archive: manifest.evidence_lifetime.rpc_archive,
        ttl_extension: {
          tx_hash: ttl.tx_hash,
          status: ttl.status,
          ledger: ttl.ledger,
          executed_at_utc: ttl.executed_at_utc,
          extend_to_days_at_5s: ttl.extend_to_days_at_5s,
          extend_to_ledgers: ttl.extend_to_ledgers,
          min_ttl_before_ledgers: ttl.minimum_ttl_before_ledgers,
          min_ttl_after_ledgers: ttl.minimum_ttl_after_ledgers,
          horizon_fee_charged_stroops: ttl.horizon_fee_charged_stroops,
          explorer: `${EXPLORER_TESTNET}/tx/${ttl.tx_hash}`,
          entries: ttl.entries.map((e) => ({
            label: e.label,
            live_until_ledger_before: e.live_until_ledger_before,
            live_until_ledger_after: e.live_until_ledger_after,
            ttl_ledgers_before: e.ttl_ledgers_before,
            ttl_ledgers_after: e.ttl_ledgers_after,
            ttl_days_at_5s_after: e.ttl_days_at_5s_after,
          })),
        },
      },
      archive: {
        entries: Array.isArray(archive.entries)
          ? archive.entries.length
          : archive.entries && typeof archive.entries === 'object'
            ? Object.keys(archive.entries).length
            : archive.responses
              ? archive.responses.length
              : null,
        captured_at_utc: archive.captured_at_utc || null,
      },
      files: EVIDENCE_FILES.map((rel) => {
        const abs = path.join(ROOT, rel);
        const stat = fs.statSync(abs);
        return { path: rel, bytes: stat.size, sha256: sha256File(rel) };
      }),
    },
  };
  return report;
}

let cache = { at: 0, value: null };
function getReport({ maxAgeMs = 4000 } = {}) {
  if (cache.value && Date.now() - cache.at < maxAgeMs) return cache.value;
  const value = buildReport();
  cache = { at: Date.now(), value };
  return value;
}
function clearReportCache() {
  cache = { at: 0, value: null };
}

module.exports = { buildReport, getReport, clearReportCache, ROOT };
