#!/usr/bin/env node
'use strict';

/**
 * Consistency check between README.md and the committed evidence files.
 *
 *   node scripts/check-readme.js
 *
 * Guards against the class of defect found in the final audit (F-03): stale or
 * misspelled error names, outdated numbers, mojibake and broken relative links.
 * Every contract id, WASM hash, transaction hash and headline figure quoted in
 * the README is compared with the evidence it claims to come from.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const failures = [];
let passed = 0;

function ok(cond, label, detail) {
  if (cond) {
    passed += 1;
  } else {
    failures.push({ label, detail });
    console.error(`FAIL  ${label}${detail ? ` - ${JSON.stringify(detail).slice(0, 300)}` : ''}`);
  }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const readJson = (rel) => JSON.parse(read(rel));
const fmt = (n) => Number(n).toLocaleString('en-US');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));

const readme = read('README.md');
const manifest = readJson('evidence/manifest.json');
const verification = readJson('evidence/verification_report.json');
const dataset = readJson('evidence/dataset_eval.json');
const bench = readJson('evidence/benchmarks/local_bench.json');
const testReport = readJson('evidence/test_report.json');
const review = readJson('evidence/review/records.json');
const current = readJson('evidence/testnet-review/test_report.json');
const e2e = readJson('evidence/testnet_e2e.json');
const ttl = readJson('evidence/ttl_extension.json');

const has = (needle, label) => ok(readme.includes(needle), label || `README contains ${JSON.stringify(needle)}`, { needle });

// 1. Pure ASCII (no mojibake or replacement characters).
const nonAscii = [];
readme.split(/\r?\n/).forEach((line, i) => {
  for (const ch of line) {
    if (ch.codePointAt(0) > 0x7e) {
      nonAscii.push({ line: i + 1, char: ch, code: `U+${ch.codePointAt(0).toString(16).toUpperCase()}` });
      break;
    }
  }
});
ok(nonAscii.length === 0, 'README is pure ASCII (no mojibake or replacement characters)', { nonAscii });

// 2. Retired wrong identifiers must not reappear.
for (const bad of ['QuorumNotMet', 'SourceDeviation', 'PriceDeviation', 'ZeroPrice', 'SourceNotRegistered']) {
  ok(!readme.includes(bad), `README does not use the retired/wrong identifier ${bad}`);
}
for (const good of ['InsufficientSources', 'ConflictingSources', 'CircuitBreaker', 'NonPositivePrice']) {
  has(good);
}

// 3. Required narrative sections.
for (const heading of [
  '## 1. The problem',
  '## 2. The failed assumption',
  '## 3. The intervention',
  '## 4. Implementation',
  '## 5. Reconstruction',
  '## 6. Protected vs baseline',
  '## 7. Measured results',
  '## 8. Verifiable evidence',
  '## 9. Run the dashboard',
  '## 10. Developer integration',
  '## 11. Limitations',
  '## 12. Judging rubric map',
  '## 13. Repository map',
  '## 14. Reproduce everything',
  '## 15. Safety, scope and owner decisions',
]) {
  ok(readme.includes(heading), `README has section ${JSON.stringify(heading)}`);
}
for (const phrase of ['not production-ready', 'Unaudited prototype', 'Testnet only', '141 / 141 checks passed', 'node apps/web/server.js', 'node tools/verify-evidence.js']) {
  has(phrase);
}

// 4. Logo and required docs exist and are referenced.
ok(/src="docs\/assets\/logo\.svg"/.test(readme), 'README references the logo at docs/assets/logo.svg');
ok(exists('docs/assets/logo.svg'), 'docs/assets/logo.svg exists');
for (const doc of [
  'docs/RESEARCH.md', 'docs/HACKATHON_REQUIREMENTS.md', 'docs/INCIDENT_ANALYSIS.md',
  'docs/COMPETITIVE_ANALYSIS.md', 'docs/THREAT_MODEL.md', 'docs/ARCHITECTURE.md',
  'docs/INVARIANTS.md', 'docs/IMPLEMENTATION_PLAN.md', 'docs/METHODOLOGY.md',
  'docs/LIMITATIONS.md', 'docs/AUDIT.md', 'docs/FINAL_AUDIT.md', 'docs/INTEGRATION.md',
  'docs/DEMO.md', 'SECURITY.md', 'LICENSE', '.env.example',
]) {
  ok(exists(doc), `${doc} exists`);
  has(doc);
}

// 5. Every relative link / image target exists.
const targets = new Set();
for (const m of readme.matchAll(/\]\(([^)\s]+)\)/g)) targets.add(m[1]);
for (const m of readme.matchAll(/(?:src|href)="([^"]+)"/g)) targets.add(m[1]);
const broken = [];
for (const raw of targets) {
  if (/^(https?:|mailto:|#)/.test(raw)) continue;
  const clean = raw.split('#')[0];
  if (!clean) continue;
  if (!exists(clean)) broken.push(raw);
}
ok(broken.length === 0, 'every relative link and image target in README exists', { broken });

// 6. Contracts, WASM hashes, deploy txs, test assets.
for (const [name, c] of Object.entries(manifest.deployed_contracts)) {
  const deployed = e2e.contracts[name];
  ok(deployed.contract_id === c.address && deployed.deploy_tx_hash === c.deploy_tx_hash &&
    deployed.wasm_sha256 === c.wasm_sha256, `${name} matches the recorded deployment`);
  ok(readme.split(/\r?\n/).some(line => line.includes(c.address) && line.includes(c.deploy_tx_hash)),
    `${name} address and deployment hash share a row`);
  has(c.address, `README contains ${name} contract address`);
  has(c.wasm_sha256, `README contains ${name} wasm sha256`);
  has(c.deploy_tx_hash, `README contains ${name} deploy tx`);
}
for (const [name, w] of Object.entries(manifest.wasm_artifacts)) {
  has(w.sha256, `README contains ${name} artifact sha256`);
  has(w.upload_tx_hash, `README contains ${name} upload tx`);
}
for (const [name, a] of Object.entries(manifest.test_assets)) {
  const asset = e2e.contracts.assets[name];
  ok(asset.asset_code === a.asset_code && asset.sac === a.sac_address &&
    asset.issuer === a.issuer && asset.deploy_tx_hash === a.deploy_tx_hash, `${name} matches the E2E asset`);
  has([`Test ${name.toUpperCase()}`, ...[a.asset_code, a.sac_address, a.deploy_tx_hash].map(x => '`' + x + '`')].join(' | '),
    `${name} table row matches the manifest`);
  const mentions = readme.match(new RegExp('\\b[A-Z][A-Z0-9]{4}' + name.toUpperCase() + '\\b', 'g')) || [];
  ok(mentions.length >= 2 && mentions.every(code => code === a.asset_code), `${name} asset code is consistent throughout README`);
  has(a.sac_address, `README contains ${name} SAC address`);
  has(a.asset_code, `README contains ${name} asset code`);
  has(a.deploy_tx_hash, `README contains ${name} SAC deploy tx`);
}

// 7. Key testnet transactions, bypass txs, incident txs, TTL tx, archive hash.
for (const [label, t] of Object.entries(manifest.key_transactions)) {
  const tx = e2e.transactions.find(row => row.label === label);
  ok(tx && tx.tx_hash === t.tx_hash && readme.includes(t.tx_hash + '` | ' + fmt(tx.ledger) + ' |'),
    `${label} hash and ledger match the original run`);
  has(t.tx_hash, `README contains key tx ${label}`);
}
for (const p of ['direct_protected_pool_borrow_bypass', 'direct_protected_pool_withdraw_bypass']) {
  const tx = e2e.transactions.find((t) => t.label === p);
  ok(tx && tx.status === 'FAILED', `${p} is recorded FAILED in testnet_e2e.json`);
  if (tx) has(tx.tx_hash, `README contains bypass tx ${p}`);
}
for (const tx of manifest.historical_incident.verified_transactions) {
  has(tx.tx_hash, 'README contains mainnet incident tx');
}
has(ttl.tx_hash, 'README contains TTL extension tx');
has(verification.evidence_lifetime.rpc_archive_sha256, 'README contains rpc_archive sha256');

// 8. Headline verification / test / dataset / E2E figures.
const s = verification.summary;
has(verification.verified_at_utc, 'README contains the verifier timestamp of the committed report');
has(`${s.checks_passed} / ${s.checks_total}`, 'README contains the verifier pass ratio');
ok(s.checks_failed === 0, 'verification report has zero failed checks', s);
has(`${testReport.totals.passed} Rust test functions passed`, 'README contains the earlier test-function count');
has(`[${review.local.passed} tests passed](evidence/review/test_report.json)`, 'Historical review count matches review records');
ok(current.cargo_exit_code === 0 && current.totals.failed === 0 && current.totals.ignored === 0,
  'Current Rust report is successful with no ignored tests');
has(`tests-${current.totals.passed}_passing_`, 'Current test badge matches review records');
has(`| Current Rust workspace | ${current.totals.passed} tests passed, 0 failed.`, 'Current test summary matches review records');
has(`Tests: ${current.totals.passed} passing, ${fmt(current.case_accounting.total_meaningful_generated_or_replayed_cases)} cases`,
  'Test badge text matches workspace report');
const utcTime = iso => iso.slice(11, 19);
const utcDay = iso => new Date(iso).toLocaleDateString('en-GB', {day:'numeric', month:'long', timeZone:'UTC'});
has(`Original deployment, ${utcDay(e2e.started_at_utc)} ${e2e.started_at_utc.slice(0,4)}`);
has(`from ${utcTime(e2e.started_at_utc)} to ${utcTime(e2e.finished_at_utc)} UTC`);
for (const file of ['evidence/verification_report.json', 'evidence/review/verification_report.json',
  'evidence/testnet-review/original-verification.json']) {
  const r = readJson(file);
  ok(r.manifest_generated_at_utc === manifest.generated_at_utc && r.all_passed &&
    r.summary.checks_passed === review.historical_deployment.checks && r.summary.checks_failed === 0,
    `${file} verifies the original manifest`);
  const label = file === 'evidence/verification_report.json' ? 'original verifier' : utcDay(r.verified_at_utc) + ' recheck';
  const result = file === 'evidence/verification_report.json' ? ' passed ' + r.summary.checks_passed + '/' + r.summary.checks_total : '';
  has(`[${label}](${file})${result} at ${utcTime(r.verified_at_utc)} UTC`);
}
has(`The ${fmt(review.local.case_executions)} case executions`, 'Review case count matches the evidence table');
const checks = review.historical_deployment.checks;
has(`| Recorded Stellar testnet deployment | ${checks}/${checks} checks passed`, 'Live review count matches the evidence table');
has(fmt(testReport.case_accounting.total_meaningful_generated_or_replayed_cases), 'README contains the generated/replayed case total');
for (const part of ['3,328', '5,020', '1,200', '15,862']) has(part, `README contains case-count component ${part}`);
ok(dataset.legit_operations_on_real_prices.expected_accept_cases === 2163 && dataset.legit_operations_on_real_prices.expected_accept_rejected === 0, 'dataset legit expected-accept figures are 2163 / 0');
has(fmt(dataset.legit_operations_on_real_prices.expected_accept_cases), 'README contains legit accepted count');
has(fmt(dataset.unsafe_operations_on_real_prices.cases), 'README contains unsafe case count');
has(fmt(dataset.unsafe_operations_on_real_prices.expected_code_matches), 'README contains unsafe expected-code match count');
const chain = dataset.real_snapshot_checks.stateful_daily_chain;
has(`${chain.accepted} accepted, **${chain.rejected} rejected**`, 'README contains stateful daily chain counts');
has(`${(chain.false_positive_rate * 100).toFixed(3)}%`, 'README contains breaker false-positive rate');
for (const row of dataset.unsafe_operations_on_real_prices.by_scenario) {
  has(row.scenario, `README lists unsafe scenario ${row.scenario}`);
  has(`| ${row.expected_code} \``, `README lists expected code ${row.expected_code} for ${row.scenario}`);
}
const latency = manifest.testnet_e2e.measured_latency;
for (const k of ['min_ms', 'median_ms', 'p95_ms', 'max_ms']) {
  has(fmt(latency.submit_to_confirmation_wall_ms[k]), `README contains latency ${k} (${latency.submit_to_confirmation_wall_ms[k]})`);
}
has(`${latency.submit_to_confirmation_wall_ms.samples} samples`, 'README contains latency sample count');
has(fmt(latency.simulation_wall_ms.median_ms), 'README contains simulation median');
has(fmt(latency.simulation_wall_ms.p95_ms), 'README contains simulation p95');
const withFees = e2e.transactions.filter((t) => t.charged_fees && t.charged_fees.charged && t.charged_fees.charged.total);
const feeTotal = withFees.reduce((a, t) => a + Number(t.charged_fees.charged.total), 0);
ok(withFees.length === 102, 'e2e Soroban fee record count is 102', { count: withFees.length });
ok(feeTotal > 0, 'e2e Soroban charged fee total is positive', { feeTotal });
has(fmt(feeTotal), 'README contains the testnet Soroban fee total in stroops');
has((feeTotal / 1e7).toLocaleString('en-US', { minimumFractionDigits: 6, maximumFractionDigits: 6 }), 'README contains the testnet Soroban fee total in XLM');
has(`${e2e.case_count.submitted_transactions} submitted`, 'README contains submitted transaction count');
has(`${e2e.expected_vs_actual.length} / ${e2e.expected_vs_actual.length}`, 'README contains expected-vs-actual count');
has(`${e2e.assertions.length} / ${e2e.assertions.length}`, 'README contains assertion count');

// 9. Benchmarks.
for (const c of bench.comparisons) {
  has(fmt(c.median_instructions.baseline), `README contains ${c.operation} baseline instructions`);
  has(fmt(c.median_instructions.protected), `README contains ${c.operation} protected instructions`);
  has(fmt(c.median_fee_estimate_stroops.delta), `README contains ${c.operation} fee delta`);
  has(`${c.median_instructions.protected_over_baseline.toFixed(2)}x`, `README contains ${c.operation} instruction ratio`);
}
ok(bench.samples_per_operation === 15, 'benchmark samples per operation is 15');

// 10. Final balances quoted in section 6.
const fin = e2e.balances.final.balances;
const dec = (v) => {
  const s = (Number(v) / 1e7).toFixed(7).replace(/0+$/, '').replace(/\.$/, '');
  const [a, b] = s.split('.');
  return b ? `${Number(a).toLocaleString('en-US')}.${b}` : Number(a).toLocaleString('en-US');
};
for (const [asset, holder] of [['usdc', 'pool_protected'], ['usdc', 'pool_baseline'], ['usdc', 'attacker'], ['xlm', 'pool_protected'], ['xlm', 'liquidator'], ['usdc', 'user'], ['usdc', 'liquidator']]) {
  has(dec(fin[asset][holder]), `README contains final balance ${asset}/${holder} (${dec(fin[asset][holder])})`);
}
ok(dec(fin.xlm.pool_protected) === '200,828.3056878', 'protected pool final XLM is 200,828.3056878');

// 11. Testnet policy table and micro sanity matrix.
const policy = manifest.testnet_e2e.testnet_policy;
for (const key of ['min_sources', 'max_staleness_secs', 'max_spread_bps', 'max_deviation_bps', 'min_liquidity_depth_e7', 'max_price_change_bps', 'max_ltv_bps', 'liquidation_threshold_bps', 'liquidation_bonus_bps']) {
  ok(policy[key] !== undefined, `manifest testnet_policy has ${key}`, policy);
  if (policy[key] !== undefined) has(fmt(Number(policy[key])), `README contains testnet policy ${key} (${fmt(Number(policy[key]))})`);
}
const debtCapMatch = read('tools/e2e-testnet.js').match(/const DEBT_CAP = ([\d_]+)n \* E7;/);
const debtCap = debtCapMatch ? BigInt(debtCapMatch[1].replace(/_/g, '')) * 10000000n : null;
ok(debtCap !== null, 'tools/e2e-testnet.js defines DEBT_CAP in E7 units');
if (debtCap !== null) has(fmt(debtCap.toString()), `README contains the testnet debt cap (${fmt(debtCap.toString())})`);
ok(!readme.includes('5,000,000,000,000 ($500,000)'), 'README does not contain the retired wrong debt cap');
ok(!readme.includes('+8,153'), 'README does not contain the retired wrong fee-delta upper bound');
const micro = bench.micro_scenarios;
ok(micro.legit.accepted === 10 && micro.legit.cases === 10, 'micro legit matrix is 10/10 accepted');
ok(micro.unsafe.cases === 17 && micro.unsafe.rejected === 17 && micro.unsafe.code_matches_expected === 17, 'micro unsafe matrix is 17/17 rejected with expected code');
has('10/10 legitimate borrows accepted', 'README contains the micro legit result');
has('17/17 unsafe micro-scenarios rejected with the expected code', 'README contains the micro unsafe result');

if (failures.length) {
  console.error(`\nREADME check FAILED: ${failures.length} failed, ${passed} passed`);
  process.exit(1);
}
console.log(`README check OK: ${passed} checks passed (${readme.split(/\r?\n/).length} lines, ${targets.size} link/image targets)`);
