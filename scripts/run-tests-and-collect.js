#!/usr/bin/env node
/**
 * Runs the full Rust test workspace and writes an aggregated, reproducible test
 * report to evidence/test_report.json.
 *
 * Usage (from the repository root):
 *
 *   node scripts/run-tests-and-collect.js
 *
 * The script does not decide whether the tests pass: it runs `cargo test`, keeps
 * the complete raw output in evidence/test_run.log, parses the real result
 * lines, and exits non-zero if cargo did.
 *
 * It also collects the machine-readable `CASE_COUNTS {json}` lines printed by
 * the contract replay tests (`tests/replay.rs`) so the number of generated
 * cases is measured from the run, not typed in by hand.
 */

'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const EVIDENCE = process.env.TEST_REPORT_DIR
  ? path.resolve(ROOT, process.env.TEST_REPORT_DIR)
  : path.join(ROOT, 'evidence');
const LOG_PATH = path.join(EVIDENCE, 'test_run.log');
const REPORT_PATH = path.join(EVIDENCE, 'test_report.json');

fs.mkdirSync(EVIDENCE, { recursive: true });

const startedAt = new Date();
const startedMs = Date.now();

const args = ['test', '--workspace', '--', '--nocapture', '--test-threads=1'];
console.log(`$ cargo ${args.join(' ')}`);

const child = spawn('cargo', args, {
  cwd: ROOT,
  env: process.env,
  shell: process.platform === 'win32',
  stdio: ['ignore', 'pipe', 'pipe'],
});

let buffer = '';
const logChunks = [];
const caseCounts = [];
const suites = [];
let currentSuite = null;

function handleLine(line) {
  logChunks.push(line + '\n');

  const running = line.match(/^\s*Running\s+(.+?)\s+\((.+?)\)\s*$/);
  if (running) {
    currentSuite = {
      binary: running[1].replace(/\\/g, '/'),
      executable: running[2].replace(/\\/g, '/'),
      passed: 0,
      failed: 0,
      ignored: 0,
      measured: 0,
      filtered_out: 0,
      result: 'unknown',
      duration_s: null,
    };
    suites.push(currentSuite);
    return;
  }
  const docTests = line.match(/^\s*Doc-tests\s+(.+?)\s*$/);
  if (docTests) {
    currentSuite = {
      binary: `doc-tests ${docTests[1]}`,
      executable: null,
      passed: 0,
      failed: 0,
      ignored: 0,
      measured: 0,
      filtered_out: 0,
      result: 'unknown',
      duration_s: null,
    };
    suites.push(currentSuite);
    return;
  }

  const result = line.match(
    /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out; finished in ([\d.]+)s/
  );
  if (result && currentSuite) {
    currentSuite.result = result[1];
    currentSuite.passed = Number(result[2]);
    currentSuite.failed = Number(result[3]);
    currentSuite.ignored = Number(result[4]);
    currentSuite.measured = Number(result[5]);
    currentSuite.filtered_out = Number(result[6]);
    currentSuite.duration_s = Number(result[7]);
    return;
  }

  const caseLine = line.match(/CASE_COUNTS\s+(\{.*\})\s*$/);
  if (caseLine) {
    try {
      caseCounts.push(JSON.parse(caseLine[1]));
    } catch (err) {
      console.error(`could not parse CASE_COUNTS line: ${err.message}`);
    }
  }
}

function onData(chunk) {
  const text = chunk.toString();
  buffer += text;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    buffer = buffer.slice(idx + 1);
    process.stdout.write(line + '\n');
    handleLine(line);
  }
}

child.stdout.on('data', onData);
child.stderr.on('data', onData);

child.on('error', (err) => {
  console.error(`failed to start cargo: ${err.message}`);
  process.exit(1);
});

child.on('close', (code) => {
  if (buffer.length > 0) {
    process.stdout.write(buffer);
    handleLine(buffer.replace(/\r$/, ''));
    buffer = '';
  }
  fs.writeFileSync(LOG_PATH, logChunks.join(''), 'utf8');

  const passed = suites.reduce((n, s) => n + s.passed, 0);
  const failed = suites.reduce((n, s) => n + s.failed, 0);
  const ignored = suites.reduce((n, s) => n + s.ignored, 0);

  // Property tests: 13 properties x 256 generated cases each (see
  // crates/guard-core/tests/properties.rs, CASES = 256). The suite result line
  // counts property *functions*, not generated cases.
  const propertyCasesPerProperty = 256;
  const propertyFunctions = 13;
  const propertyGeneratedCases = propertyCasesPerProperty * propertyFunctions;

  const replay = caseCounts.find((c) => c.suite === 'real_market_data_contract_replay');
  const randomized = caseCounts.find(
    (c) => c.suite === 'seeded_randomized_scenarios_preserve_invariants'
  );

  // Dataset evaluation is a separate example (not part of cargo test). Its
  // counts are read from the evidence file it wrote, never hardcoded here.
  let datasetEval = null;
  const datasetEvalPath = path.join(EVIDENCE, 'dataset_eval.json');
  if (fs.existsSync(datasetEvalPath)) {
    const doc = JSON.parse(fs.readFileSync(datasetEvalPath, 'utf8'));
    datasetEval = {
      path: path.relative(ROOT, datasetEvalPath).replace(/\\/g, '/'),
      generated_by: doc.generated_by || null,
      case_count: doc.dataset_derived_case_count || null,
      real_snapshot_checks: doc.real_snapshot_checks
        ? doc.real_snapshot_checks.fresh_state.cases +
          doc.real_snapshot_checks.stateful_daily_chain.cases
        : null,
      legit_operations: doc.legit_operations_on_real_prices
        ? doc.legit_operations_on_real_prices.expected_accept_cases
        : null,
      policy_boundary_operations: doc.dataset_derived_case_count
        ? doc.dataset_derived_case_count.policy_boundary_operations
        : null,
      unsafe_operations: doc.dataset_derived_case_count
        ? doc.dataset_derived_case_count.unsafe_operations
        : null,
    };
  }

  const generated = {
    rust_test_functions_passed: passed,
    rust_test_functions_failed: failed,
    property_generated_cases: propertyGeneratedCases,
    real_market_contract_replay_cases: replay ? replay.cases : 0,
    randomized_scenario_steps: randomized ? randomized.cases : 0,
    dataset_eval_cases: datasetEval && datasetEval.case_count ? datasetEval.case_count.total : 0,
  };
  generated.total_meaningful_generated_or_replayed_cases =
    generated.property_generated_cases +
    generated.real_market_contract_replay_cases +
    generated.randomized_scenario_steps +
    generated.dataset_eval_cases;

  const report = {
    generated_by: 'scripts/run-tests-and-collect.js',
    command: `cargo ${args.join(' ')}`,
    note:
      'The script runs the real test binaries and parses their result lines. ' +
      'Raw output is in test_run.log alongside this report. ' +
      'The testnet E2E suite is run separately by tools/e2e-testnet.js because it ' +
      'needs funded testnet accounts; its results live in evidence/testnet_e2e.json.',
    started_at_utc: startedAt.toISOString(),
    duration_seconds: Number(((Date.now() - startedMs) / 1000).toFixed(1)),
    cargo_exit_code: code,
    suites,
    totals: { passed, failed, ignored },
    case_counts_from_tests: caseCounts,
    case_accounting: {
      ...generated,
      property_test_detail: {
        properties: propertyFunctions,
        cases_per_property: propertyCasesPerProperty,
        source: 'crates/guard-core/tests/properties.rs',
      },
      real_market_replay_detail: replay || null,
      randomized_scenario_detail: randomized || null,
      dataset_eval_detail: datasetEval,
      caveats: [
        'The total counts case executions, not independent scenarios: property cases are random inputs, replay days repeat similar operations, and dataset evaluation cases are layered on the same 721 real days.',
        'Rust test functions are not added to the generated-case total; they are reported separately.',
        'No claim is made that every case is unique or adversarial; coverage and limitations are documented in docs/METHODOLOGY.md and docs/LIMITATIONS.md.',
        'The testnet E2E cases are not included in this total; see evidence/testnet_e2e.json.',
      ],
    },
  };

  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`\nwrote ${path.relative(ROOT, REPORT_PATH)} (cargo exit ${code})`);
  console.log(
    `test functions: ${passed} passed, ${failed} failed, ${ignored} ignored; ` +
      `generated/replayed cases: ${generated.total_meaningful_generated_or_replayed_cases}`
  );
  process.exit(code === 0 ? 0 : 1);
});
