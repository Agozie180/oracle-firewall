'use strict';

// Offline consistency check. Only --record writes the review index.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const dir = path.join(root, 'evidence/review');
const read = name => fs.readFileSync(path.join(dir, name));
const json = name => JSON.parse(read(name));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const log = read('test_run.log').toString();
const tests = json('test_report.json');
const data = json('dataset_eval.json');
const live = json('verification_report.json');
const records = [...log.matchAll(/REVIEW_RECORD (\{.*\})/g)].map(m => JSON.parse(m[1]));
const counts = [...log.matchAll(/CASE_COUNTS (\{.*\})/g)].map(m => JSON.parse(m[1]));
const results = [...log.matchAll(/^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;/gm)];
assert.equal(tests.cargo_exit_code, 0);
assert.equal(results.length, tests.suites.length);
assert.ok(results.length > 0);
results.forEach((m, i) => assert.equal(Number(m[1]), tests.suites[i].passed));
const passed = results.reduce((n, m) => n + Number(m[1]), 0);
assert.deepEqual(tests.totals, {passed, failed: 0, ignored: 0});
assert.deepEqual(counts, tests.case_counts_from_tests);
assert.equal(counts.length, 2);
const cases = tests.case_accounting;
assert.equal(cases.dataset_eval_cases, data.dataset_derived_case_count.total);
assert.equal(cases.total_meaningful_generated_or_replayed_cases,
  cases.property_generated_cases + counts[0].cases + counts[1].cases + cases.dataset_eval_cases);
assert.equal(records.length, 5);
for (const label of ['duplicate', 'zero']) {
  const row = records.find(r => r.case === label);
  assert.equal(row.initialized, false);
  assert.equal(row.result, 'Err(Ok(InvalidOracleResponse))');
}
const exit = records.find(r => r.case === 'debt_free_exit');
assert.equal(exit.wallet_before_e7, exit.wallet_after_e7);
assert.equal(exit.collateral_after_e7, 0);
assert.equal(exit.debt_e7, 0);
for (const anchored of [false, true]) {
  const row = records.find(r => r.case === 'price_history' && r.anchored === anchored);
  const paid = anchored ? 0 : 150000 * 1e7;
  assert.equal(row.accepted, !anchored);
  assert.equal(row.code, anchored ? 12 : 0);
  assert.equal(row.pool_before_e7, 2000000 * 1e7);
  assert.equal(row.pool_before_e7 - row.pool_after_e7, paid);
  assert.equal(row.borrower_after_e7, paid);
  assert.equal(row.debt_after_e7, paid);
}
assert.equal(live.all_passed, true);
assert.ok(live.checks.length && live.checks.every(c => c.passed === true));
assert.equal(new Set(live.checks.map(c => c.id)).size, live.checks.length);
assert.deepEqual(live.summary, {checks_total: live.checks.length, checks_passed: live.checks.length, checks_failed: 0});
const files = ['test_run.log', 'test_report.json', 'dataset_eval.json', 'verification_report.json'];
const index = {
  local: {started_at_utc: tests.started_at_utc, passed, case_executions: cases.total_meaningful_generated_or_replayed_cases,
    units: 'USDC amounts ending in _e7 use 10,000,000 base units per token', records},
  historical_deployment: {verified_at_utc: live.verified_at_utc, checks: live.checks.length},
  sha256: Object.fromEntries(files.map(name => [name, sha(read(name))]))
};
if (process.argv[2] === '--record') {
  fs.writeFileSync(path.join(dir, 'records.json'), JSON.stringify(index, null, 2) + '\n');
}
assert.deepEqual(json('records.json'), index);
console.log('Review evidence matches the raw log, reports and recorded SHA-256 hashes.');
