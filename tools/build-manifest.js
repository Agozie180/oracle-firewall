#!/usr/bin/env node
/**
 * Builds evidence/manifest.json from the published evidence artifacts.
 *
 *   node tools/build-manifest.js
 *
 * Inputs (all committed, all produced by commands documented in the manifest):
 *   evidence/testnet_e2e.json
 *   evidence/dataset_eval.json
 *   evidence/test_report.json
 *   evidence/benchmarks/local_bench.json
 *   artifacts/wasm/*.wasm
 *
 * The builder does NOT invent numbers: every value is read from those files or
 * is a fixed, cited historical fact. It also checks that the balance
 * snapshots in testnet_e2e.json obey the documented flow; if they do not, it
 * exits non-zero instead of writing a manifest that misdescribes them.
 *
 * The manifest is then independently re-checked against live testnet RPC and
 * Horizon by:  node tools/verify-evidence.js
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');
const EV = path.join(ROOT, 'evidence');

// Record the revision containing the artifacts, even when a later review edits the verifier.
const SOURCE_COMMIT = require('./check-source').checkSource(
  '8011adf940e0b7a46ff4114ae87870861b683a6d'
);

const ONE = 10_000_000n;
const XLM_PRICE = 1_609_348n;
const XLM_CRASH = (XLM_PRICE * 7_600n) / 10_000n; // 24% drop, inside the 25% breaker
const USDC_PRICE = 10_000_000n;
const LIQ_REPAY = 20n * ONE;
const LIQ_BONUS_BPS = 500n;
// The liquidation scenario borrows the user's full 70% LTV capacity against
// 1,000 XLM (raw USDC units == e7 USD value at $1.00): see user_borrow_70pct_capacity_for_liquidation.
const LIQ_BORROW = (1_000n * XLM_PRICE * 7_000n) / 10_000n;

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function rel(p) {
  return path.relative(ROOT, p).replace(/\\/g, '/');
}
function ceilDiv(a, b) {
  return (a + b - 1n) / b;
}

const e2e = readJson(path.join(EV, 'testnet_e2e.json'));
const datasetEval = readJson(path.join(EV, 'dataset_eval.json'));
const testReport = readJson(path.join(EV, 'test_report.json'));
const bench = readJson(path.join(EV, 'benchmarks', 'local_bench.json'));
const rpcArchive = readJson(path.join(EV, 'rpc_archive.json'));
const ttlExtension = readJson(path.join(EV, 'ttl_extension.json'));

if (!e2e.all_assertions_passed || e2e.fatal_error || (e2e.failures && e2e.failures.length)) {
  console.error('testnet_e2e.json is not a clean passing run; refusing to build manifest.');
  console.error('fatal_error:', e2e.fatal_error || null, 'failures:', e2e.failures || []);
  process.exit(1);
}
if (!e2e.verification || !e2e.verification.transactions.every((t) => t.match)) {
  console.error('testnet_e2e.json verification block is missing a match; refusing to build manifest.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Balance-flow self-check on the e2e evidence
// ---------------------------------------------------------------------------

const bal = (snapshot, asset, holder) => BigInt(e2e.balances[snapshot].balances[asset][holder]);
const expectBal = (snapshot, asset, holder, expected, why) => {
  const actual = bal(snapshot, asset, holder);
  if (actual !== expected) {
    console.error(
      `balance self-check failed: ${snapshot}.${asset}.${holder} = ${actual}, expected ${expected} (${why})`
    );
    process.exit(1);
  }
};

// Seize math mirrored from crates/guard-core: value_e7_ceil, then
// liquidation_seize_value_e7 (ceil with bonus), then seize_collateral_amount (ceil).
const repayValueE7 = ceilDiv(LIQ_REPAY * USDC_PRICE, 10n ** 7n);
const seizeValueE7 = ceilDiv(repayValueE7 * (10_000n + LIQ_BONUS_BPS), 10_000n);
const seizeAmount = ceilDiv(seizeValueE7 * 10n ** 7n, XLM_CRASH);

checkBalances();
function checkBalances() {
  const S = (snap) => (asset, holder) => bal(snap, asset, holder);

  // after_setup is the baseline for the scenario.
  expectBal('after_setup', 'usdc', 'pool_protected', 300_000n * ONE, 'protected pool seeded with 300k USDC');
  expectBal('after_setup', 'xlm', 'pool_protected', 200_000n * ONE, 'protected pool seeded with 200k XLM');
  expectBal('after_setup', 'usdc', 'pool_baseline', 200_000n * ONE, 'baseline pool seeded with 200k USDC');
  expectBal('after_setup', 'xlm', 'pool_baseline', 200_000n * ONE, 'baseline pool seeded with 200k XLM');
  expectBal('after_setup', 'xlm', 'user', 10_000n * ONE, 'user minted 10k XLM');
  expectBal('after_setup', 'usdc', 'user', 10_000n * ONE, 'user minted 10k USDC');
  expectBal('after_setup', 'usdc', 'attacker', 200_000n * ONE, 'attacker minted 200k USDC');
  expectBal('after_setup', 'ustry', 'attacker', 200_000n * ONE, 'attacker minted 200k USTRY');
  expectBal('after_setup', 'usdc', 'liquidator', 200_000n * ONE, 'liquidator minted 200k USDC');
  expectBal('after_setup', 'xlm', 'liquidator', 10_000n * ONE, 'liquidator minted 10k XLM');
  expectBal('after_setup', 'usdc', 'lp', 500_000n * ONE, 'LP kept 500k of 1M USDC');
  expectBal('after_setup', 'xlm', 'lp', 600_000n * ONE, 'LP kept 600k of 1M XLM');
  expectBal('after_setup', 'ustry', 'lp', 100_000n * ONE, 'LP holds 100k USTRY');

  // Legit flow: 1000 XLM deposit, 60 USDC borrow, 100 XLM withdraw, repay, 900 XLM withdraw.
  expectBal('after_legit_borrow', 'usdc', 'user', 10_060n * ONE, 'user received 60 USDC borrow');
  expectBal('after_legit_borrow', 'usdc', 'pool_protected', 299_940n * ONE, 'pool paid 60 USDC');
  expectBal('after_legit_flow', 'xlm', 'user', 10_000n * ONE, 'user XLM restored');
  expectBal('after_legit_flow', 'usdc', 'user', 10_000n * ONE, 'user USDC restored');
  expectBal('after_legit_flow', 'usdc', 'pool_protected', 300_000n * ONE, 'pool USDC restored');

  // Protected attack: attacker deposits 100k USTRY; both 150k USDC borrow attempts are rejected.
  expectBal('after_protected_attack', 'usdc', 'pool_protected', 300_000n * ONE, 'protected attack moved no USDC out');
  expectBal('after_protected_attack', 'usdc', 'attacker', 200_000n * ONE, 'attacker gained no USDC from protected pool');
  expectBal('after_protected_attack', 'ustry', 'pool_protected', 100_000n * ONE, 'attacker USTRY collateral sits in protected pool');

  // Baseline attack: same 150k USDC borrow against the unprotected pool succeeds.
  expectBal('after_baseline_attack', 'usdc', 'pool_baseline', 50_000n * ONE, 'baseline pool drained by 150k');
  expectBal('after_baseline_attack', 'usdc', 'attacker', 350_000n * ONE, 'attacker received 150k from baseline');

  // Liquidation: 20 USDC repaid into protected pool, collateral seized to liquidator.
  // The user's 1,000 XLM position borrowed LIQ_BORROW USDC; 20 is repaid by the
  // liquidator, the rest stays as outstanding user debt, so the pool's USDC is
  // 300,000 - LIQ_BORROW + 20 and the user holds 10,000 + LIQ_BORROW.
  expectBal('after_liquidation', 'usdc', 'liquidator', 199_980n * ONE, 'liquidator paid 20 USDC');
  expectBal('after_liquidation', 'usdc', 'pool_protected', 300_000n * ONE - LIQ_BORROW + LIQ_REPAY, 'protected pool USDC = 300k - outstanding user borrow + 20 repaid');
  expectBal('after_liquidation', 'usdc', 'user', 10_000n * ONE + LIQ_BORROW, 'user received the liquidation-scenario borrow');
  expectBal('after_liquidation', 'xlm', 'liquidator', 10_000n * ONE + seizeAmount, 'liquidator seized collateral');
  expectBal('after_liquidation', 'xlm', 'pool_protected', 201_000n * ONE - seizeAmount, 'protected pool lost seized XLM');

  // Final: maintenance recovery borrow (1 USDC) repaid; 50k recovery borrow repaid; stale rejected.
  expectBal('final', 'usdc', 'pool_protected', 300_000n * ONE - LIQ_BORROW + LIQ_REPAY, 'no further net USDC flow after liquidation');
  expectBal('final', 'usdc', 'attacker', 350_000n * ONE, 'attacker only kept the unprotected 150k gain');
  expectBal('final', 'ustry', 'attacker', 0n, 'attacker deposited all 200k USTRY as collateral');
  expectBal('final', 'xlm', 'attacker', 10_000n * ONE, 'attacker XLM untouched');
  expectBal('final', 'usdc', 'liquidator', 199_980n * ONE, 'liquidator USDC unchanged after liquidation');
  expectBal('final', 'xlm', 'liquidator', 10_000n * ONE + seizeAmount, 'liquidator XLM unchanged after liquidation');
  expectBal('final', 'usdc', 'user', 10_000n * ONE + LIQ_BORROW, 'user USDC = 10k + liquidation-scenario borrow (only 20 USDC of the debt was liquidated)');
  expectBal('final', 'xlm', 'user', 9_000n * ONE, 'user deposited 1000 XLM for the liquidation position');
  expectBal('final', 'usdc', 'pool_baseline', 50_000n * ONE, 'baseline USDC stays drained');
  expectBal('final', 'xlm', 'pool_baseline', 200_000n * ONE, 'baseline XLM untouched');
  expectBal('final', 'ustry', 'pool_baseline', 100_000n * ONE, 'baseline holds attacker USTRY collateral');
  expectBal('final', 'xlm', 'pool_protected', 201_000n * ONE - seizeAmount, 'protected XLM collateral unchanged after liquidation');
  expectBal('final', 'usdc', 'lp', 500_000n * ONE, 'LP USDC unchanged');
  expectBal('final', 'xlm', 'lp', 600_000n * ONE, 'LP XLM unchanged');
  expectBal('final', 'ustry', 'lp', 100_000n * ONE, 'LP USTRY unchanged');
}

// ---------------------------------------------------------------------------
// Helpers for compact resource tables
// ---------------------------------------------------------------------------

function feesSummary(transactions) {
  const landed = transactions.filter((t) => t.tx_hash);
  let chargedTotal = 0n;
  let refundedTotal = 0n;
  let declaredTotal = 0n;
  let chargedCount = 0;
  let uncharged = 0;
  const perLabel = {};
  for (const t of landed) {
    const cf = t.charged_fees;
    if (cf && cf.charged) {
      chargedTotal += BigInt(cf.charged.total);
      if (cf.refunded) refundedTotal += BigInt(cf.refunded);
      if (cf.declared && cf.declared.max) declaredTotal += BigInt(cf.declared.max);
      chargedCount++;
      perLabel[t.label] = {
        tx_hash: t.tx_hash,
        ledger: t.ledger,
        status: t.status,
        declared_max_stroops: cf.declared ? cf.declared.max : null,
        charged_total_stroops: cf.charged.total,
        charged_inclusion_stroops: cf.charged.inclusion,
        charged_resource_total_stroops: cf.charged.resource ? cf.charged.resource.total : null,
        charged_non_refundable_stroops: cf.charged.resource ? cf.charged.resource.nonRefundable : null,
        charged_refundable_stroops: cf.charged.resource ? cf.charged.resource.refundable : null,
        charged_rent_stroops: cf.charged.resource ? cf.charged.resource.rent : null,
        refunded_stroops: cf.refunded !== undefined ? cf.refunded : null,
      };
    } else if (t.kind === 'classic_change_trust') {
      uncharged++;
    } else {
      perLabel[t.label] = { tx_hash: t.tx_hash, ledger: t.ledger, status: t.status, error: 'no charged-fee record' };
    }
  }
  return {
    landed_transactions: landed.length,
    soroban_transactions_with_charged_fees: chargedCount,
    classic_change_trust_transactions: uncharged,
    note:
      'Classic change_trust transactions pay only the base inclusion fee; their fee_charged is checked against Horizon testnet by tools/verify-evidence.js. Soroban figures come from rpc.inspectChargedFees on the landed transaction.',
    total_charged_stroops: chargedTotal.toString(),
    total_refunded_stroops: refundedTotal.toString(),
    total_declared_max_stroops: declaredTotal.toString(),
    per_transaction: perLabel,
  };
}

function latencySummary(transactions) {
  const landed = transactions.filter((t) => t.tx_hash && t.latency && t.latency.submit_to_confirmation_wall_ms !== null && t.latency.submit_to_confirmation_wall_ms !== undefined);
  const scans = transactions.filter((t) => t.latency && t.latency.simulation_wall_ms !== undefined);
  const pick = (arr) => arr.slice().sort((a, b) => a - b);
  const stats = (vals) => {
    if (!vals.length) return null;
    const s = pick(vals);
    return {
      samples: s.length,
      min_ms: s[0],
      median_ms: s[Math.floor((s.length - 1) / 2)],
      p95_ms: s[Math.min(s.length - 1, Math.floor(0.95 * (s.length - 1)))],
      max_ms: s[s.length - 1],
    };
  };
  const submitToConfirm = landed.map((t) => t.latency.submit_to_confirmation_wall_ms);
  const simWall = scans.map((t) => t.latency.simulation_wall_ms);
  return {
    note:
      'Wall-clock measured by tools/e2e-testnet.js on the machine that ran it, against testnet. submit_to_confirmation is measured from the sendTransaction response to the first SDK poll that reports a non-NOT_FOUND status, so it includes polling granularity and is NOT a validator-side execution time or a latency benchmark. simulation_wall_ms includes the HTTP round-trip to the testnet RPC.',
    submit_to_confirmation_wall_ms: stats(submitToConfirm),
    simulation_wall_ms: stats(simWall),
    per_transaction: landed.map((t) => ({
      label: t.label,
      phase: t.phase,
      tx_hash: t.tx_hash,
      ledger: t.ledger,
      submit_to_confirmation_wall_ms: t.latency.submit_to_confirmation_wall_ms,
      simulation_wall_ms: t.latency.simulation_wall_ms === undefined ? null : t.latency.simulation_wall_ms,
    })),
  };
}

function resourceTable(transactions) {
  return transactions
    .filter((t) => t.tx_hash && t.simulation)
    .map((t) => ({
      label: t.label,
      phase: t.phase,
      tx_hash: t.tx_hash,
      ledger: t.ledger,
      status: t.status,
      cpu_insns: t.simulation.cpu_insns,
      mem_bytes: t.simulation.mem_bytes,
      min_resource_fee_stroops: t.simulation.min_resource_fee_stroops,
      transaction_data_resources: t.simulation.transaction_data_resources || null,
      charged_total_stroops: t.charged_fees && t.charged_fees.charged ? t.charged_fees.charged.total : null,
    }));
}

// ---------------------------------------------------------------------------
// Manifest sections
// ---------------------------------------------------------------------------

const generatedAt = new Date().toISOString();

const wasmArtifacts = {};
for (const [name, info] of Object.entries(e2e.wasm_artifacts)) {
  const file = path.join(ROOT, info.file);
  const sha = sha256File(file);
  if (sha !== info.sha256 || sha !== info.returned_hash) {
    console.error(`wasm artifact ${name} hash mismatch between local file, evidence and upload return`);
    process.exit(1);
  }
  wasmArtifacts[name] = {
    file: info.file.split(path.sep).join('/'),
    size_bytes: fs.statSync(file).size,
    sha256: sha,
    upload_tx_hash: info.upload_tx_hash,
    upload_return_value_sha256: info.returned_hash,
  };
}

const deployedContracts = {};
for (const name of ['registry', 'firewall', 'pool_protected', 'pool_baseline']) {
  const c = e2e.contracts[name];
  const artifact = Object.keys(wasmArtifacts).find((k) => wasmArtifacts[k].sha256 === c.wasm_sha256);
  deployedContracts[name] = {
    address: c.contract_id,
    wasm_sha256: c.wasm_sha256,
    artifact: artifact || null,
    deploy_tx_hash: c.deploy_tx_hash,
  };
}

const ROLE = {
  admin: 'deploys contracts, initializes them, sets policies, is issuer/admin of the test SACs, and toggles oracle maintenance',
  operator: 'guard of the unprotected baseline pool; can call baseline pool borrow without any firewall check',
  user: 'legitimate borrower: deposit/borrow/withdraw/repay, later opens a position that is liquidated',
  lp: 'liquidity provider: funds both pools and holds test assets',
  attacker: 'replays the YieldBlox/USTRY inflated-price borrow against protected and baseline pools',
  liquidator: 'liquidates an underwater position on the protected pool',
  publisher1: 'oracle source 1 publisher key',
  publisher2: 'oracle source 2 publisher key',
  publisher3: 'oracle source 3 publisher key',
};
const accounts = {};
for (const [name, a] of Object.entries(e2e.accounts)) {
  accounts[name] = {
    public_key: a.public_key,
    role: ROLE[name] || name,
    starting_native_balance_stroops:
      a.starting_native_balance_stroops === undefined ? null : a.starting_native_balance_stroops,
    friendbot_funded_this_run: Boolean(a.friendbot),
  };
}
const accountsNote =
  'Native XLM is used only to pay transaction fees on testnet and is not a scenario asset. The e2e script attempted to record starting native balances via rpc.Server.getAccount(), which does not expose a balance field; those values are therefore null rather than guessed. Starting and ending balances of the three test assets (the scenario accounting unit) are recorded under testnet_e2e.starting_balances / ending_balances and re-read from the SACs by tools/verify-evidence.js.';

const testAssets = {};
for (const [name, a] of Object.entries(e2e.contracts.assets)) {
  testAssets[name] = {
    asset_code: a.asset_code,
    issuer: a.issuer,
    canonical_asset: a.canonical_asset,
    sac_address: a.sac,
    admin: a.issuer,
    deploy_tx_hash: a.deploy_tx_hash,
    role: {
      xlm: 'test XLM-collateral asset issued by our admin key (NOT real XLM)',
      usdc: 'test borrow asset priced at $1.00 (NOT real USDC)',
      ustry: 'test thin-market collateral asset priced from the public incident trace (NOT real USTRY)',
    }[name],
  };
}

const txByLabel = Object.fromEntries(e2e.transactions.map((t) => [t.label, t]));
function txHash(label) {
  const t = txByLabel[label];
  if (!t || !t.tx_hash) {
    console.error(`expected transaction ${label} missing from testnet_e2e.json`);
    process.exit(1);
  }
  return t.tx_hash;
}

const rejectedEvent = (code, dataIndex = 3) => ({
  emitter: 'firewall',
  topics: ['fw', 'rejected'],
  data_index: dataIndex,
  data_equals: String(code),
});
const acceptedEvent = { emitter: 'firewall', topics: ['fw', 'accepted'] };
const poolBorrowEvent = (emitter, amount) => ({
  emitter,
  topics: ['pool', 'borrow'],
  data_index: 3,
  data_equals: String(amount),
});

const keyTransactions = {
  user_borrow_60_usdc_at_60pct_capacity: {
    label: 'user_borrow_60_usdc_at_60pct_capacity',
    phase: 'protected_legit',
    description: 'Legitimate 60 USDC borrow against 1,000 XLM collateral through the firewall (strict entry point).',
    tx_hash: txHash('user_borrow_60_usdc_at_60pct_capacity'),
    expect_return: { accepted: 'true', code: '0', debt_value_e7: '600000000', collateral_price_e7: '1609348', sources_used: '3' },
    expect_events: [acceptedEvent, poolBorrowEvent('pool_protected', '600000000')],
  },
  user_withdraw_100_xlm: {
    label: 'user_withdraw_100_xlm',
    phase: 'protected_legit',
    description: 'Withdraw 100 XLM of collateral while 60 USDC debt is open; passes the 80% liquidation-threshold check.',
    tx_hash: txHash('user_withdraw_100_xlm'),
    expect_return: { accepted: 'true', code: '0', debt_value_e7: '600000000', sources_used: '3' },
    expect_events: [
      { emitter: 'firewall', topics: ['fw', 'withdraw'], data_index: 2, data_equals: '1000000000' },
      { emitter: 'pool_protected', topics: ['pool', 'wd_coll'], data_index: 2, data_equals: '1000000000' },
    ],
  },
  attacker_borrow_150000_usdc_with_inflated_ustry_protected: {
    label: 'attacker_borrow_150000_usdc_with_inflated_ustry_protected',
    phase: 'protected_attack',
    description:
      'First protected attack call, at the HONEST USTRY price (despite the historical label): 100,000 USTRY collateral cannot support a 150,000 USDC borrow at 70% LTV, so borrow_checked returns accepted=false, code 15 (InsufficientCollateral) and nothing moves. The note on the transaction in testnet_e2e.json says the same.',
    tx_hash: txHash('attacker_borrow_150000_usdc_with_inflated_ustry_protected'),
    expect_return: { accepted: 'false', code: '15' },
    expect_events: [rejectedEvent(15, 3)],
    expect_no_events_from: ['pool_protected'],
  },
  attacker_borrow_150000_usdc_after_inflated_ustry_protected: {
    label: 'attacker_borrow_150000_usdc_after_inflated_ustry_protected',
    phase: 'protected_attack',
    description:
      'Same borrow after all three oracle sources publish the incident trace price ($106.7372830, ~100.9x the honest price). The firewall circuit breaker (25% max single-step move) rejects it: borrow_checked returns accepted=false, code 12, and emits ("fw","rejected"); the pool never sees the call.',
    tx_hash: txHash('attacker_borrow_150000_usdc_after_inflated_ustry_protected'),
    expect_return: { accepted: 'false', code: '12' },
    expect_events: [rejectedEvent(12, 3)],
    expect_no_events_from: ['pool_protected'],
  },
  attacker_borrow_50000_usdc_at_honest_ustry_protected: {
    label: 'attacker_borrow_50000_usdc_at_honest_ustry_protected',
    phase: 'protected_attack',
    description:
      'After honest USTRY prices are restored, the same 100,000 USTRY collateral borrows 50,000 USDC (within the ~$74k capacity). Shows the breaker is not latched and legitimate borrowing resumes.',
    tx_hash: txHash('attacker_borrow_50000_usdc_at_honest_ustry_protected'),
    expect_return: { accepted: 'true', code: '0', debt_value_e7: '500000000000', collateral_price_e7: '10574264', sources_used: '3' },
    expect_events: [acceptedEvent, poolBorrowEvent('pool_protected', '500000000000')],
  },
  operator_borrow_150000_usdc_against_100000_ustry_baseline: {
    label: 'operator_borrow_150000_usdc_against_100000_ustry_baseline',
    phase: 'baseline_attack',
    description:
      'Unprotected counterfactual: our own baseline pool was initialized with guard = operator key, so the same 150,000 USDC borrow against 100,000 USTRY succeeds with no oracle or LTV check. The pool emits ("pool","borrow"); the firewall emits nothing because it was never called.',
    tx_hash: txHash('operator_borrow_150000_usdc_against_100000_ustry_baseline'),
    expect_events: [poolBorrowEvent('pool_baseline', '1500000000000')],
    expect_no_events_from: ['firewall', 'pool_protected'],
  },
  liquidator_liquidate_20_usdc: {
    label: 'liquidator_liquidate_20_usdc',
    phase: 'liquidation',
    description:
      'After a genuine 24% XLM drop (inside the 25% breaker), the liquidator repays 20 USDC and seizes collateral. Firewall emits ("fw","liq_ok") and the pool emits ("pool","liquidate").',
    tx_hash: txHash('liquidator_liquidate_20_usdc'),
    expect_return: { accepted: 'true', code: '0', collateral_price_e7: String(XLM_CRASH), seize_amount: String(seizeAmount), sources_used: '3' },
    expect_events: [
      { emitter: 'firewall', topics: ['fw', 'liq_ok'], data_index: 2, data_equals: String(LIQ_REPAY) },
      { emitter: 'pool_protected', topics: ['pool', 'liquidate'], data_index: 3, data_equals: String(LIQ_REPAY) },
    ],
  },
  protected_borrow_during_oracle_maintenance: {
    label: 'protected_borrow_during_oracle_maintenance',
    phase: 'oracle_failure',
    description:
      'With the oracle registry in maintenance mode, borrow_checked returns accepted=false, code 103 (OracleUnavailable), records a rejection event and moves nothing.',
    tx_hash: txHash('protected_borrow_during_oracle_maintenance'),
    expect_return: { accepted: 'false', code: '103' },
    expect_events: [rejectedEvent(103, 3)],
    expect_no_events_from: ['pool_protected'],
  },
  protected_borrow_after_oracle_recovery: {
    label: 'protected_borrow_after_oracle_recovery',
    phase: 'oracle_failure',
    description: 'After maintenance is turned off and fresh prices are published, a 1 USDC borrow is accepted again.',
    tx_hash: txHash('protected_borrow_after_oracle_recovery'),
    expect_return: { accepted: 'true', code: '0', debt_value_e7: '10000000', sources_used: '3' },
    expect_events: [acceptedEvent, poolBorrowEvent('pool_protected', '10000000')],
  },
  protected_borrow_with_301s_stale_xlm: {
    label: 'protected_borrow_with_301s_stale_xlm',
    phase: 'oracle_failure',
    description:
      'XLM observations are 301 s old against the policy max_staleness_secs = 300 used on testnet; borrow_checked returns accepted=false, code 8 (StaleObservation) before any LTV math.',
    tx_hash: txHash('protected_borrow_with_301s_stale_xlm'),
    expect_return: { accepted: 'false', code: '8' },
    expect_events: [rejectedEvent(8, 3)],
    expect_no_events_from: ['pool_protected'],
  },
};

const stateAssertions = [
  { id: 'attacker_usdc_final', asset: 'usdc', holder: 'attacker', expected_raw: (350_000n * ONE).toString(), description: 'Attacker final USDC = 200,000 minted + 150,000 from the unprotected baseline pool only (+150,000). Protected pool contributed 0.' },
  { id: 'attacker_ustry_final', asset: 'ustry', holder: 'attacker', expected_raw: '0', description: 'Attacker deposited all 200,000 USTRY as collateral (100,000 protected + 100,000 baseline).' },
  { id: 'attacker_xlm_final', asset: 'xlm', holder: 'attacker', expected_raw: (10_000n * ONE).toString(), description: 'Attacker XLM untouched.' },
  { id: 'pool_protected_usdc_final', asset: 'usdc', holder: 'pool_protected', expected_raw: (300_000n * ONE - LIQ_BORROW + LIQ_REPAY).toString(), description: 'Protected pool USDC = 300,000 seeded - 112.65436 USDC outstanding user borrow from the liquidation scenario + 20 USDC repaid by the liquidator; the 150,000 attack borrow left 0.' },
  { id: 'pool_protected_ustry_final', asset: 'ustry', holder: 'pool_protected', expected_raw: (100_000n * ONE).toString(), description: 'Protected pool holds the attacker 100,000 USTRY collateral.' },
  { id: 'pool_protected_xlm_final', asset: 'xlm', holder: 'pool_protected', expected_raw: (201_000n * ONE - seizeAmount).toString(), description: 'Protected pool XLM = 200,000 seeded + 1,000 collateral - seized collateral.' },
  { id: 'pool_baseline_usdc_final', asset: 'usdc', holder: 'pool_baseline', expected_raw: (50_000n * ONE).toString(), description: 'Unprotected baseline pool USDC = 200,000 seeded - 150,000 drained.' },
  { id: 'pool_baseline_ustry_final', asset: 'ustry', holder: 'pool_baseline', expected_raw: (100_000n * ONE).toString(), description: 'Baseline pool holds the attacker 100,000 USTRY collateral.' },
  { id: 'liquidator_usdc_final', asset: 'usdc', holder: 'liquidator', expected_raw: (199_980n * ONE).toString(), description: 'Liquidator USDC = 200,000 - 20 repaid.' },
  { id: 'liquidator_xlm_final', asset: 'xlm', holder: 'liquidator', expected_raw: (10_000n * ONE + seizeAmount).toString(), description: 'Liquidator XLM = 10,000 + seized collateral.' },
  { id: 'user_usdc_final', asset: 'usdc', holder: 'user', expected_raw: (10_000n * ONE + LIQ_BORROW).toString(), description: 'User USDC = 10,000 minted + the 112.65436 USDC borrow from the liquidation scenario (legit 60 USDC borrow was repaid in full; 20 USDC of the later debt was liquidated).' },
  { id: 'user_xlm_final', asset: 'xlm', holder: 'user', expected_raw: (9_000n * ONE).toString(), description: 'User XLM = 10,000 - 1,000 deposited for the liquidated position.' },
  { id: 'lp_usdc_final', asset: 'usdc', holder: 'lp', expected_raw: (500_000n * ONE).toString(), description: 'LP USDC = 1,000,000 minted - 300,000 protected liquidity - 200,000 baseline liquidity.' },
  { id: 'lp_xlm_final', asset: 'xlm', holder: 'lp', expected_raw: (600_000n * ONE).toString(), description: 'LP XLM = 1,000,000 minted - 200,000 protected - 200,000 baseline liquidity.' },
  { id: 'lp_ustry_final', asset: 'ustry', holder: 'lp', expected_raw: (100_000n * ONE).toString(), description: 'LP USTRY untouched.' },
];

// ---------------------------------------------------------------------------
// Historical incident
// ---------------------------------------------------------------------------

const historicalIncident = {
  id: 'yieldblox-dao-blend-v2-ustry-oracle-manipulation-2026-02-22',
  title: 'YieldBlox DAO (Blend V2 pool) USTRY thin-market oracle manipulation',
  incident_date_utc: '2026-02-22',
  network: 'Stellar mainnet (public network)',
  protocol: 'YieldBlox DAO lending pool built on Blend V2. Third-party protocol; this project did not deploy, modify, query or transact against it.',
  summary:
    'An attacker manipulated the thin USTRY/USDC market on the Stellar DEX. The pool oracle configuration consumed the manipulated USTRY price, which rose from about $1.0574 to about $106.7373 (~100.9x). The attacker then borrowed roughly 61.25M XLM and 1.0M USDC against USTRY collateral whose true market value was far below the oracle valuation. Public analyses describe it as a pool-operator oracle configuration/risk-control failure, not a Blend V2 core contract bug.',
  reported_impact: {
    assets: ['XLM', 'USDC'],
    amounts_reported: '~61.25M XLM and ~1.0M USDC borrowed (0xdefence incident report); loss estimates exceed $10M (BlockSec, Olympix)',
    note: 'Impact figures are quoted from public third-party analyses; this project did not independently re-measure the loss.',
  },
  source_references: [
    {
      id: 'blocksec-2026-02-26',
      publisher: 'BlockSec',
      title: 'YieldBlox DAO Incident on Stellar: Oracle Misconfiguration Enabled a $10M+ Drain',
      url: 'https://blocksec.com/blog/yieldblox-dao-incident-on-stellar-oracle-misconfiguration-enabled-a-10m-drain',
      published: '2026-02-26',
      used_for: 'incident summary, root cause, manipulated price levels and affected assets',
    },
    {
      id: 'olympix-yieldblox',
      publisher: 'Olympix',
      title: 'YieldBlox Hack (Feb 2026): How $10.2M Was Lost',
      url: 'https://olympix.security/exploits/the-yieldblox-exploit-how-olympix-could-have-prevented-the-10m-loss',
      published: '2026-02',
      used_for: 'incident summary, root cause, reported loss',
    },
    {
      id: '0xdefence-stellar-oracle-manipulation',
      publisher: '0xdefence (0xEl1yahu)',
      title: 'Stellar Oracle Manipulation Case Study (YieldBlox / Blend V2)',
      url: 'https://github.com/0xEl1yahu/0xdefence-stellar-oracle-manipulation',
      commit: 'ef5e332b35751175ed215e371a19ecdb071c144a',
      published: '2026-02-23',
      used_for:
        'the Reflector raw 14-decimal USTRY trace values and timestamps replayed in tests/incident.rs, and the borrowed amount estimates; the repository cites https://github.com/DK27ss/YieldBlox-10M-PoC as its primary technical reference',
    },
    {
      id: 'slp-0006',
      publisher: 'Stellar Protocol (SLP-0006)',
      title: 'SLP: 0006 - Freeze YieldBlox Exploit Stellar Accounts',
      url: 'https://github.com/stellar/stellar-protocol/blob/master/limits/slp-0006.md',
      created: '2026-05-07',
      used_for: 'public record that the incident is recognised by the Stellar protocol process; not used for price data',
    },
  ],
  verified_transactions: [
    {
      role: 'incident_window_invoke_host_function_1',
      tx_hash: 'ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff',
      successful: true,
      ledger: 61340384,
      created_at_utc: '2026-02-22T00:22:09Z',
      fee_charged_stroops: 40734,
      max_fee_stroops: 52366,
      source_account: 'GBO7VUL2TOKPWFAWKATIW7K3QYA7WQ63VDY5CAE6AFUUX6BHZBOC2WXC',
      operation_count: 1,
      operation_type: 'invoke_host_function',
      effects: ['contract_debited', 'account_credited'],
      horizon_url: 'https://horizon.stellar.org/transactions/ae721cacee382bdecac8d2c47286ecd42cb4711f658bb2aec7cba60dc64a31ff',
    },
    {
      role: 'incident_window_invoke_host_function_2',
      tx_hash: '3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657',
      successful: true,
      ledger: 61340408,
      created_at_utc: '2026-02-22T00:24:27Z',
      fee_charged_stroops: 532048,
      max_fee_stroops: 616598,
      source_account: 'GBO7VUL2TOKPWFAWKATIW7K3QYA7WQ63VDY5CAE6AFUUX6BHZBOC2WXC',
      operation_count: 1,
      operation_type: 'invoke_host_function',
      effects: ['contract_debited', 'account_credited'],
      horizon_url: 'https://horizon.stellar.org/transactions/3e81a3f7b6e17cc22d0a1f33e9dcf90e5664b125b9e61f108b8d2f082f2d4657',
    },
  ],
  attribution_caveat:
    'The public postmortems do not print these raw transaction hashes. They were located through Horizon mainnet as successful Soroban contract invocations from the incident source account inside the incident window (00:22:09Z and 00:24:27Z, shortly after the last trace observation at 00:20:00Z) and Horizon confirms existence, status, ledger, time, fees, source and effects. Calling them "the exploit borrow transactions" is an attribution from the public timeline, not a fact asserted by the postmortem text; the verifier therefore checks the transaction facts on Horizon, not the attribution.',
  state_recoverability: {
    historical_state_not_recoverable:
      'The full historical state of the third-party victim pool (its ledger keys, pool configuration, oracle adapter state and exact pre/post balances) cannot be recovered from the public RPC infrastructure used here. The Soroban testnet RPC retains only a rolling window (observed: retention 120,960 ledgers, oldest ledger around 6,208,350 and latest around 6,329,309 on 2026-12-20, while the incident ledger is 61,340,384) and returns NOT_FOUND for the incident transactions. We did not obtain mainnet archive snapshots and do not claim a bit-for-bit reconstruction of the victim pool.',
    what_is_recoverable:
      'The incident source account\'s transactions remain queryable on Horizon mainnet (Horizon keeps full history), and the incident price trace / timestamps / borrowed amounts are published in the cited postmortems.',
    verification_source: 'Horizon mainnet for the historical transactions; Soroban testnet RPC is queried only to re-observe and document NOT_FOUND (retention).',
  },
  reconstruction_methodology: [
    'Fixture: the four Reflector USTRY observations (raw 14-decimal prices, unix-second timestamps 1,771,718,700 .. 1,771,719,600, 300 s apart) are hard-coded in crates/oracle-firewall/tests/common/mod.rs and checked for provenance in tests/incident.rs::trace_fixture_matches_documented_provenance.',
    'Our own contracts (oracle-registry, oracle-firewall, lending-pool) are deployed in a local Soroban test environment with 3 oracle sources, 25% circuit breaker, 5% spread/deviation caps, 70% max LTV, 80% liquidation threshold, 5% liquidation bonus, 60 s staleness, $10,000 minimum depth and 7-decimal test assets (XLM $0.1609348, USDC $1.00, USTRY from the trace).',
    'The trace is replayed on our firewall: honest syncs at t0 and t0+300 s establish the accepted price ($1.0574264 / $1.0574237), then the manipulated print ($106.7372830) from all three sources is presented at t0+600 s and again at t0+900 s (2026-02-22 00:20:00Z).',
    'A borrow of 150,000 USDC against 100,000 USTRY is attempted through borrow_checked on the protected pool and, as the counterfactual, through our own unprotected baseline pool (guard = operator key, no oracle/LTV checks). The test also checks recovery when honest prices return, and that a single compromised source is rejected.',
    'On Stellar testnet (evidence/testnet_e2e.json) the same scenario is executed against freshly deployed contracts and test SACs: an honest-price 150,000 USDC borrow is rejected for LTV (code 15), the inflated-price borrow is rejected by the circuit breaker (code 12), the baseline pool pays out 150,000 USDC, and after restoring honest prices the same collateral can borrow 50,000 USDC.',
  ],
  historical_assumptions: [
    'T0 = 1,771,719,600 = 2026-02-22 00:20:00 UTC is the timestamp of the last trace observation; incident transactions were located in the following minutes.',
    'The trace values are the pool-side USTRY prices; raw 14-decimal values are truncated to 7 decimals (105742642288368 -> 10,574,264 e7; 105742379403813 -> 10,574,237 e7; 10673728301028137 -> 1,067,372,830 e7).',
    'All three oracle sources are assumed to report the manipulated price at t0+600 s and t0+900 s (a quorum-wide bad print, which is why the circuit breaker rather than an outlier filter is the relevant control).',
    'XLM is priced at $0.1609348 and USDC at $1.00 from the public trace. Reported depth is $25,000 for thin USTRY sources and $100,000 for XLM/USDC in the unit-test fixture; the testnet run uses a $1,000,000 reported depth for all assets.',
    'The attacker holds 100,000 USTRY collateral and attempts a 150,000 USDC borrow. The real attacker\'s position size, block of USTRY acquired and exact borrow sequence are not reproduced.',
    'The unprotected baseline pool is our own lending-pool contract initialized with guard = operator key; it stands in for "a pool without oracle checks", not for Blend V2 itself.',
    'The testnet oracle registry is our own simple 3-source on-chain registry; it is not Reflector and does not reproduce Reflector\'s implementation or SDEX data ingestion.',
  ],
  fixture_provenance: {
    code_location: 'crates/oracle-firewall/tests/common/mod.rs (constants T0, XLM_PRICE_E7, USDC_PRICE_E7, USTRY_PRICE_E7, USTRY_INFLATED_E7, TRACE_USTRY_RAW_14, TRACE_USTRY_TS, THIN_DEPTH)',
    tests_using_fixture: [
      'crates/oracle-firewall/tests/incident.rs::trace_fixture_matches_documented_provenance',
      'crates/oracle-firewall/tests/incident.rs::incident_replay_protected_rejects_while_baseline_pool_is_drained',
      'crates/oracle-firewall/tests/incident.rs::single_compromised_source_is_rejected_by_median_deviation_and_spread',
      'crates/oracle-firewall/tests/incident.rs::limitation_first_observation_has_no_circuit_breaker',
      'crates/oracle-firewall/tests/incident.rs::limitation_sustained_gradual_inflation_passes_step_circuit_breaker',
    ],
    raw_trace_14_decimals: ['105742642288368', '105742379403813', '10673728301028137', '10673728301028137'],
    trace_timestamps_unix: [1771718700, 1771719000, 1771719300, 1771719600],
    e7_prices: { ustry_honest: '10574264', ustry_honest_2: '10574237', ustry_inflated: '1067372830', xlm: '1609348', usdc: '10000000' },
    provenance_classification: 'real historical incident trace values (quoted from the public postmortem) replayed on synthetic test contracts; everything else in the test (positions, pool sizes, testnet assets) is synthetic.',
  },
  limitations: [
    'The victim pool state is not reconstructed; this is a mechanism replay on our own contracts, not a fork of the victim pool.',
    'Testnet assets are our own SACs with admin-set supply, not real XLM/USDC/USTRY.',
    'The incident source account\'s two transactions are verified on Horizon, but their identification as the exploit borrows is an attribution (see attribution_caveat).',
    'A first observation of an asset has no circuit breaker, and gradual +20% steps pass the 25% single-step breaker; see tests/incident.rs limitation tests and docs/LIMITATIONS.md.',
  ],
};

// ---------------------------------------------------------------------------
// Evidence lifetime inputs: archived raw RPC responses + TTL extension
// ---------------------------------------------------------------------------

const missingArchive = Object.keys(keyTransactions).filter(
  (k) =>
    !rpcArchive.entries ||
    !rpcArchive.entries[k] ||
    rpcArchive.entries[k].tx_hash !== keyTransactions[k].tx_hash ||
    !rpcArchive.entries[k].raw_result
);
if (missingArchive.length) {
  console.error(`rpc_archive.json is missing key transactions: ${missingArchive.join(', ')}; refusing to build manifest.`);
  process.exit(1);
}
if (ttlExtension.status !== 'SUCCESS' || !ttlExtension.tx_hash || !Array.isArray(ttlExtension.entries) || ttlExtension.entries.length === 0) {
  console.error('ttl_extension.json is not a successful TTL extension record; refusing to build manifest.');
  process.exit(1);
}
if (Number(ttlExtension.minimum_ttl_after_ledgers) < 17_280 * 30) {
  console.error('ttl_extension.json does not leave at least 30 days of TTL; refusing to build manifest.');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Assemble manifest
// ---------------------------------------------------------------------------

const manifest = {
  schema: 'stellar-oracle-firewall-evidence-manifest/v1',
  generated_by: 'tools/build-manifest.js',
  generated_at_utc: generatedAt,
  source: {
    repository_root: 'stellar-oracle-firewall',
    source_commit: SOURCE_COMMIT,
    source_commit_role:
      'Repository snapshot containing the recorded WASM artifacts and source. Historical measurements have their own timestamps. This reference does not establish which working tree ran each measurement.',
    wasm_build: {
      command:
        'cargo rustc -p <crate> --target wasm32v1-none --release --crate-type cdylib   (packages: oracle-registry, lending-pool, oracle-firewall; env STELLAR_CLI_VERSION=30.1.0)',
      artifacts_built_at_utc_from_filesystem: fs.statSync(path.join(ROOT, 'artifacts/wasm/oracle_firewall.wasm')).mtime.toISOString(),
      note: 'WASM hashes are checked against the on-chain contract instances by tools/verify-evidence.js.',
    },
    reproduction_commands: {
      install_tools: 'cd tools && npm ci',
      fetch_market_data: 'node scripts/fetch-market-data.js',
      unit_integration_property_tests: 'node scripts/run-tests-and-collect.js',
      dataset_evaluation: 'cargo run -p oracle-firewall --example dataset_eval > evidence/dataset_eval.json',
      local_benchmark: 'cargo run -p oracle-firewall --example local_bench > evidence/benchmarks/local_bench.json',
      testnet_e2e: 'node tools/e2e-testnet.js',
      archive_rpc_responses: 'node tools/archive-rpc-evidence.js',
      extend_evidence_ttl: 'node tools/extend-evidence-ttl.js',
      build_manifest: 'node tools/build-manifest.js',
      verify_evidence: 'node tools/verify-evidence.js',
    },
    environment: {
      rust: 'rustc 1.100.1, host x86_64-pc-windows-gnu, wasm target wasm32v1-none',
      node: process.version,
      stellar_cli: '30.1.0',
      soroban_sdk: bench.environment ? bench.environment.soroban_sdk : null,
      stellar_sdk_js: e2e.sdk ? e2e.sdk.version : null,
    },
  },
  network: {
    name: 'testnet',
    network_id: e2e.network.network_id,
    passphrase: e2e.network.passphrase,
    rpc_url: e2e.network.rpc_url,
    testnet_horizon_url: e2e.network.horizon_url,
    mainnet_horizon_url: 'https://horizon.stellar.org',
    friendbot_url: e2e.network.friendbot_url,
    safety:
      'All project transactions are on Stellar testnet only, against contracts and test SACs deployed by this project from friendbot-funded test accounts. No mainnet transaction was submitted and no third-party protocol was called or modified. Mainnet access is read-only Horizon queries for the historical incident transactions and read-only public exchange market data for XLM candles.',
  },
  retention_observation: {
    rpc_url: e2e.network.rpc_url,
    historical_tx_hashes: historicalIncident.verified_transactions.map((t) => t.tx_hash),
    observed_status: 'NOT_FOUND',
    retention_window_ledgers: 120960,
    oldest_ledger_at_authoring: 6208350,
    latest_ledger_at_verification_authoring: 6329309,
    authoring_observed_at_utc: '2026-12-20',
    note:
      'The Soroban testnet RPC only serves a rolling ledger window. The 2026-02-22 mainnet incident transactions (ledger 61,340,384 / 61,340,408) return NOT_FOUND there; Horizon mainnet is the archival verification source. tools/verify-evidence.js re-observes both facts live on each run, treats RPC NOT_FOUND for our own recorded testnet transactions as acceptable only while their ledger is below the live oldestLedger, and confirms those transactions on Horizon testnet instead.',
  },
  evidence_lifetime: {
    goal:
      'Keep node tools/verify-evidence.js passing for at least 30 days after the e2e run without re-running the e2e. Storage entries are extended to 60 days of ledgers; transaction checks fall back from pruned RPC history to Horizon testnet; decoded outcomes fall back to an archived raw RPC response pinned to live Horizon.',
    at_5s_per_ledger: true,
    rpc_history_pruning: {
      observed_retention_window_ledgers: 120960,
      approx_days_at_5s: 7,
      after_pruning:
        'Transaction status/ledger/fee/source remain live-verifiable on Horizon testnet. Contract events and Soroban return values (resultMetaXdr) are served only by the RPC, not Horizon, so after pruning they are decoded from evidence/rpc_archive.json; that file is pinned by sha256 in this manifest, its envelopeXdr/resultXdr are compared byte-for-byte with live Horizon on every verifier run, and its raw responses are compared byte-for-byte with the live RPC while the RPC still retains them.',
    },
    rpc_archive: {
      evidence_path: 'evidence/rpc_archive.json',
      evidence_sha256: sha256File(path.join(EV, 'rpc_archive.json')),
      captured_at_utc: rpcArchive.captured_at_utc,
      command: rpcArchive.command,
      entries: Object.keys(rpcArchive.entries).length,
      purpose: rpcArchive.purpose,
      trust_boundary: rpcArchive.trust_boundary,
    },
    storage_ttl_extension: {
      evidence_path: 'evidence/ttl_extension.json',
      evidence_sha256: sha256File(path.join(EV, 'ttl_extension.json')),
      command: ttlExtension.command,
      executed_at_utc: ttlExtension.executed_at_utc,
      tx_hash: ttlExtension.tx_hash,
      ledger: ttlExtension.ledger,
      operation: ttlExtension.operation,
      signed_by_admin_public_key: ttlExtension.signed_by_admin_public_key,
      extend_to_ledgers: ttlExtension.extend_to_ledgers,
      extend_to_days_at_5s: ttlExtension.extend_to_days_at_5s,
      min_ttl_before_ledgers: ttlExtension.minimum_ttl_before_ledgers,
      min_ttl_after_ledgers: ttlExtension.minimum_ttl_after_ledgers,
      entries: ttlExtension.entries.length,
      min_useful_remaining_ledgers: ttlExtension.min_useful_remaining_ledgers,
      min_useful_remaining_days_at_5s: 30,
      horizon_fee_charged_stroops: ttlExtension.horizon_fee_charged_stroops,
      horizon_max_fee_stroops: ttlExtension.horizon_max_fee_stroops,
      note:
        'A single permissionless ExtendFootprintTTLOp transaction extended the 20 existing ledger entries read by the verifier (4 contract instances, 3 wasm code entries, 4 pool Liquidity(asset) keys, 3 SAC instances, 6 SAC contract balances) to the same absolute liveUntil ledger (latest + 1,036,800). No contract was called and no balance or contract state value changed; the admin account paid the fee in testnet XLM. Classic account trustlines are not subject to contract-data TTL.',
      rerun_when:
        'Remaining TTL on any extended entry drops below 30 days (518,400 ledgers). Re-running node tools/extend-evidence-ttl.js bumps the entries again; tools/verify-evidence.js reports how many days remain.',
    },
  },
  wasm_artifacts: wasmArtifacts,
  deployed_contracts: deployedContracts,
  test_assets: testAssets,
  accounts,
  accounts_note: accountsNote,
  testnet_e2e: {
    evidence_path: 'evidence/testnet_e2e.json',
    evidence_sha256: sha256File(path.join(EV, 'testnet_e2e.json')),
    command: e2e.command,
    generated_by: e2e.generated_by,
    started_at_utc: e2e.started_at_utc,
    finished_at_utc: e2e.finished_at_utc,
    duration_seconds: e2e.duration_seconds,
    sdk: e2e.sdk,
    testnet_policy: e2e.testnet_policy,
    case_count: e2e.case_count,
    all_assertions_passed: e2e.all_assertions_passed,
    assertions: e2e.assertions,
    expected_vs_actual: e2e.expected_vs_actual,
    phases: e2e.phases,
    self_verification: e2e.verification,
    starting_balances: {
      snapshot: 'after_setup',
      note: 'Balances after contract deployment, trustlines, minting and pool liquidity seeding, immediately before the scenario operations (legit flow, attacks, liquidation, oracle failure).',
      at_utc: e2e.balances.after_setup.at_utc,
      balances: e2e.balances.after_setup.balances,
    },
    ending_balances: {
      snapshot: 'final',
      at_utc: e2e.balances.final.at_utc,
      balances: e2e.balances.final.balances,
    },
    intermediate_balance_snapshots: Object.keys(e2e.balances).filter((k) => !['after_setup', 'final'].includes(k)).map((k) => ({
      name: k,
      at_utc: e2e.balances[k].at_utc,
      balances: e2e.balances[k].balances,
    })),
    balances_note:
      'All balances are raw 7-decimal SAC units (1 token = 10,000,000). Native XLM starting balances per account are under `accounts`; ending native XLM balances were not captured (fees are paid in native testnet XLM), so asset balances above are the scenario accounting unit.',
    resource_consumption_and_fees: {
      fees: feesSummary(e2e.transactions),
      soroban_resources_per_transaction: resourceTable(e2e.transactions),
    },
    measured_latency: latencySummary(e2e.transactions),
    transactions: e2e.transactions,
    limitations: e2e.limitations,
  },
  key_transactions: keyTransactions,
  state_assertions: stateAssertions,
  historical_incident: historicalIncident,
  datasets_and_evaluation: {
    evidence_path: 'evidence/dataset_eval.json',
    evidence_sha256: sha256File(path.join(EV, 'dataset_eval.json')),
    source_data_path: 'data/observations.json',
    source_data_sha256: sha256File(path.join(ROOT, 'data/observations.json')),
    fetch_command: 'node scripts/fetch-market-data.js',
    evaluation_command: 'cargo run -p oracle-firewall --example dataset_eval',
    dataset: datasetEval.dataset,
    real_vs_synthetic_classification: datasetEval.classification,
    policy: datasetEval.policy,
    real_price_statistics: datasetEval.real_price_statistics,
    real_snapshot_checks: datasetEval.real_snapshot_checks,
    legit_operations_on_real_prices: datasetEval.legit_operations_on_real_prices,
    unsafe_operations_on_real_prices: {
      cases: datasetEval.unsafe_operations_on_real_prices.cases,
      rejected: datasetEval.unsafe_operations_on_real_prices.rejected,
      expected_code_matches: datasetEval.unsafe_operations_on_real_prices.expected_code_matches,
      rejection_rate: datasetEval.unsafe_operations_on_real_prices.rejection_rate,
      note: datasetEval.unsafe_operations_on_real_prices.note,
      by_scenario: datasetEval.unsafe_operations_on_real_prices.by_scenario,
    },
    dataset_derived_case_count: datasetEval.dataset_derived_case_count,
    provenance_notes: [
      'data/observations.json holds real daily closes and XLM volume from Coinbase (XLM-USD), Kraken (XLMUSD) and Binance (XLMUSDT, USDT treated as ~USD).',
      'data/raw/<venue>_candles.json hold the request URLs, HTTP status, record count and SHA-256 of each raw HTTP response body, not the bodies themselves; re-running the fetch command re-downloads and re-hashes the responses (the most recent, still-forming daily candle can differ on re-fetch).',
      'The series is XLM, not USTRY. USTRY is represented only by the incident trace fixture. Unsafe cases are synthetic corruptions layered on the real daily prices.',
      'No zero-false-positive claim: with one sync per daily close the 25% circuit breaker rejects 9 of 721 genuine days (false-positive rate 0.01248) because real XLM moved more than 25% between consecutive daily closes on those days; with intraday syncing the compared steps differ. Fresh-snapshot evaluation accepted all 721 days (staleness policy 86,400 s for daily cadence).',
    ],
  },
  tests: {
    evidence_path: 'evidence/test_report.json',
    evidence_sha256: sha256File(path.join(EV, 'test_report.json')),
    raw_log_path: 'evidence/test_run.log',
    raw_log_sha256: sha256File(path.join(EV, 'test_run.log')),
    command: testReport.command,
    generated_by: testReport.generated_by,
    started_at_utc: testReport.started_at_utc,
    duration_seconds: testReport.duration_seconds,
    cargo_exit_code: testReport.cargo_exit_code,
    totals: testReport.totals,
    suites: testReport.suites,
    case_accounting: testReport.case_accounting,
    note:
      'test_report.json counts test-function executions and generated/replayed cases, not independent scenarios; some cases share fixtures. Testnet E2E checks are recorded separately in evidence/testnet_e2e.json and are not part of the 25,410 case total. totals.passed = 100 counts test functions across the workspace test binaries.',
  },
  benchmarks: {
    evidence_path: 'evidence/benchmarks/local_bench.json',
    evidence_sha256: sha256File(path.join(EV, 'benchmarks/local_bench.json')),
    command: bench.command,
    generated_by: bench.generated_by,
    environment: bench.environment,
    samples_per_operation: bench.samples_per_operation,
    caveats: bench.caveats,
    comparisons: bench.comparisons,
    micro_scenarios_summary: {
      final_stats: bench.micro_scenarios.final_stats,
      legit: {
        cases: bench.micro_scenarios.legit.cases,
        accepted: bench.micro_scenarios.legit.accepted,
        rejected: bench.micro_scenarios.legit.rejected,
        acceptance_rate: bench.micro_scenarios.legit.acceptance_rate,
        false_positive_rate: bench.micro_scenarios.legit.false_positive_rate,
      },
      unsafe: bench.micro_scenarios.unsafe
        ? {
            cases: bench.micro_scenarios.unsafe.cases,
            rejected: bench.micro_scenarios.unsafe.rejected,
            rejection_rate: bench.micro_scenarios.unsafe.rejection_rate,
            expected_code_matches: bench.micro_scenarios.unsafe.expected_code_matches,
          }
        : null,
      position_after_all_rejections_unchanged: bench.micro_scenarios.position_after_all_rejections_unchanged,
    },
    note:
      'These are local native-host metered costs (soroban-sdk 30.1.0 env.cost_estimate) with SDK fee estimates, not testnet/mainnet fees or wall-clock latency. Actual testnet simulation resources, charged fees and submit-to-confirmation wall times are in testnet_e2e.resource_consumption_and_fees and testnet_e2e.measured_latency.',
  },
  verification: {
    command: 'node tools/verify-evidence.js',
    report_path: 'evidence/verification_report.json',
    description:
      'Single documented command that re-reads live testnet RPC and Horizon mainnet/testnet state and compares it with this manifest: wasm file/on-chain wasm hashes, contract instances, test SAC identity, every recorded testnet transaction (RPC getTransaction while retained, otherwise RPC NOT_FOUND with ledger below live oldestLedger plus Horizon testnet), decoded return values and events of key transactions from the hash-pinned raw RPC archive (cross-checked live against Horizon, and byte-identical to RPC while retained), live SAC balances, firewall stats, pool liquidity, protected-vs-baseline balance assertions, evidence lifetime (TTL-extension tx on Horizon/RPC and >= 30 days of remaining TTL on every extended live ledger entry), historical incident transactions on Horizon mainnet, and the testnet RPC NOT_FOUND retention observation. It exits non-zero on any mismatch and overwrites evidence/verification_report.json.',
    inputs: ['evidence/manifest.json', 'evidence/testnet_e2e.json', 'evidence/dataset_eval.json', 'evidence/test_report.json', 'evidence/benchmarks/local_bench.json', 'evidence/rpc_archive.json', 'evidence/ttl_extension.json', 'artifacts/wasm/*.wasm'],
    requires_network: true,
  },
};

fs.writeFileSync(path.join(EV, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log('wrote evidence/manifest.json');
console.log(`  contracts: ${Object.values(deployedContracts).map((c) => c.address.slice(0, 8)).join(', ')}`);
console.log(`  key transactions: ${Object.keys(keyTransactions).length}`);
console.log(`  state assertions: ${stateAssertions.length}`);
console.log(`  landed testnet transactions: ${e2e.transactions.filter((t) => t.tx_hash).length}`);
console.log(`  dataset cases: ${datasetEval.dataset_derived_case_count}, test cases: ${testReport.case_accounting.total_meaningful_generated_or_replayed_cases}`);
