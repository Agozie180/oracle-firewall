#!/usr/bin/env node
/**
 * Independent verifier for the published oracle-firewall evidence.
 *
 *   node tools/verify-evidence.js
 *
 * What it does (every value below is read back from live RPC / Horizon at the
 * moment you run it; nothing is assumed to pass):
 *
 *   1. Local files: sha256 of artifacts/wasm/*.wasm match the manifest and the
 *      upload records; evidence JSON files are internally consistent.
 *   2. Network: Soroban testnet RPC getHealth + getNetwork passphrase.
 *   3. Contract identity: for every deployed contract, the on-chain contract
 *      instance's Wasm hash equals the local artifact hash, and the actual
 *      on-chain Wasm bytes hash to that same sha256.
 *   4. Test asset identity: every test SAC is a Stellar Asset Contract whose
 *      on-chain name/decimals/admin match the manifest.
 *   5. Transactions: every recorded testnet transaction (deploys, uploads,
 *      calls, trustlines) is fetched from RPC getTransaction AND from Horizon
 *      testnet; status and ledger must match what the evidence records.
 *   6. Expected vs actual outcomes: return values (e.g. borrow_checked
 *      Decision.accepted=false, code=12) and contract events (e.g. firewall
 *      ("fw","rejected")) are decoded from the landed transaction itself.
 *   7. State: final SAC balances, firewall stats and pool liquidity are
 *      re-read from the chain and compared with the evidence, plus explicit
 *      protected-vs-baseline balance assertions.
 *   8. Historical incident: the original mainnet transactions are fetched from
 *      Horizon mainnet (status, ledger, fee, source). The testnet RPC is also
 *      asked for them and the observed NOT_FOUND (retention) is recorded.
 *
 * Exit code is 0 only if every check passes. A machine-readable report is
 * written to evidence/verification_report.json.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { rpc, scValToNative } = require('@stellar/stellar-sdk');

const ROOT = path.resolve(__dirname, '..');
const EVIDENCE = path.join(ROOT, 'evidence');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

const manifest = readJson(path.join(EVIDENCE, 'manifest.json'));
const e2e = readJson(path.join(EVIDENCE, 'testnet_e2e.json'));
const datasetEval = readJson(path.join(EVIDENCE, 'dataset_eval.json'));
const testReport = readJson(path.join(EVIDENCE, 'test_report.json'));
const localBench = readJson(path.join(EVIDENCE, 'benchmarks', 'local_bench.json'));

const RPC_URL = manifest.network.rpc_url;
const HORIZON_TESTNET = manifest.network.testnet_horizon_url;
const HORIZON_MAINNET = manifest.network.mainnet_horizon_url;
const server = new rpc.Server(RPC_URL, { allowHttp: false });

const checks = [];
let failures = 0;

// JSON serializer that renders BigInt as a decimal string (observed return
// values and event data can contain BigInt).
function safeJson(value, pretty) {
  const replacer = (k, v) => (typeof v === 'bigint' ? v.toString() : v);
  return pretty ? JSON.stringify(value, replacer, 2) : JSON.stringify(value, replacer);
}

function check(id, description, passed, details) {
  const ok = Boolean(passed);
  checks.push({ id, description, passed: ok, ...(details !== undefined ? { details } : {}) });
  if (!ok) {
    failures++;
    console.log(`FAIL  ${id} :: ${description}`);
    console.log(`      observed: ${safeJson(details).slice(0, 700)}`);
  } else {
    console.log(`ok    ${id}`);
  }
  return ok;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function big(v) {
  return BigInt(v);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, attempts = 4) {
  let lastErr = null;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { headers: { accept: 'application/json' } });
      if (res.status === 404) return { status: 404, body: null };
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return { status: res.status, body: await res.json() };
    } catch (err) {
      lastErr = err;
      await sleep(400 * i);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// 1. Local artifacts and evidence consistency
// ---------------------------------------------------------------------------

async function checkLocalArtifacts() {
  const seen = new Set();
  for (const [name, art] of Object.entries(manifest.wasm_artifacts)) {
    const file = path.join(ROOT, art.file);
    const buf = fs.readFileSync(file);
    const sha = sha256(buf);
    const upload = e2e.wasm_artifacts && e2e.wasm_artifacts[name];
    check(
      `wasm.local.${name}`,
      `local ${art.file} hashes to the manifest sha256, matches the recorded upload hash and size`,
      sha === art.sha256 && buf.length === art.size_bytes && upload && upload.sha256 === sha && upload.returned_hash === sha,
      { local_sha256: sha, manifest_sha256: art.sha256, size: buf.length, e2e_returned_hash: upload ? upload.returned_hash : null }
    );
    seen.add(art.sha256);
  }
  // Every deployed wasm contract must point at one of the hashed artifacts.
  for (const [name, c] of Object.entries(manifest.deployed_contracts)) {
    check(
      `manifest.contract.${name}`,
      `${name} address/wasm hash in manifest equals the e2e deployment record`,
      e2e.contracts[name] &&
        e2e.contracts[name].contract_id === c.address &&
        e2e.contracts[name].wasm_sha256 === c.wasm_sha256 &&
        seen.has(c.wasm_sha256),
      { manifest: c, e2e: e2e.contracts[name] }
    );
  }
  for (const [name, a] of Object.entries(manifest.test_assets)) {
    const rec = e2e.contracts.assets && e2e.contracts.assets[name];
    check(
      `manifest.asset.${name}`,
      `test asset ${name} (${a.asset_code}) SAC/issuer matches the e2e deployment record`,
      rec && rec.sac === a.sac_address && rec.issuer === a.issuer && rec.asset_code === a.asset_code && rec.deploy_tx_hash === a.deploy_tx_hash,
      { manifest: a, e2e: rec }
    );
  }
}

async function checkEvidenceFiles() {
  check(
    'evidence.e2e.assertions',
    'every expected-vs-actual check and assertion in evidence/testnet_e2e.json passed',
    e2e.all_assertions_passed === true &&
      !e2e.fatal_error &&
      (e2e.failures || []).length === 0 &&
      e2e.expected_vs_actual.every((c) => c.passed) &&
      e2e.assertions.every((a) => a.passed),
    {
      all_assertions_passed: e2e.all_assertions_passed,
      failures: e2e.failures || [],
      expected_vs_actual: e2e.expected_vs_actual.length,
      assertions: e2e.assertions.length,
    }
  );
  check(
    'evidence.e2e.verification',
    'all transactions recorded as submitted in testnet_e2e.json were re-checked by the e2e run itself',
    e2e.verification && e2e.verification.transactions.every((t) => t.match),
    { checked: e2e.verification ? e2e.verification.transactions.length : 0 }
  );
  check(
    'evidence.test_report',
    'cargo test exited 0 with zero failed test functions in evidence/test_report.json',
    testReport.cargo_exit_code === 0 && testReport.totals && testReport.totals.failed === 0 && testReport.totals.passed > 0,
    { totals: testReport.totals, cargo_exit_code: testReport.cargo_exit_code }
  );
  check(
    'evidence.test_log',
    'raw test log exists and contains no "test result: FAILED" line',
    fs.existsSync(path.join(EVIDENCE, 'test_run.log')) &&
      !/test result: FAILED/.test(fs.readFileSync(path.join(EVIDENCE, 'test_run.log'), 'utf8')),
    { log_bytes: fs.statSync(path.join(EVIDENCE, 'test_run.log')).size }
  );
  check(
    'evidence.dataset_eval',
    'dataset evaluation evidence exists and classifies real vs synthetic cases',
    datasetEval.dataset &&
      datasetEval.dataset.days_with_all_three_venues > 0 &&
      datasetEval.classification &&
      datasetEval.unsafe_operations_on_real_prices &&
      datasetEval.legit_operations_on_real_prices,
    {
      days: datasetEval.dataset && datasetEval.dataset.days_with_all_three_venues,
      unsafe: datasetEval.unsafe_operations_on_real_prices && datasetEval.unsafe_operations_on_real_prices.cases,
    }
  );
  // Files referenced by the manifest must be byte-identical to what was
  // hashed when the manifest was built (guards against editing evidence after
  // the fact without regenerating and re-verifying it).
  const hashed = [
    ['e2e', manifest.testnet_e2e.evidence_sha256, path.join(EVIDENCE, 'testnet_e2e.json')],
    ['dataset_eval', manifest.datasets_and_evaluation.evidence_sha256, path.join(EVIDENCE, 'dataset_eval.json')],
    ['observations', manifest.datasets_and_evaluation.source_data_sha256, path.join(ROOT, 'data', 'observations.json')],
    ['test_report', manifest.tests.evidence_sha256, path.join(EVIDENCE, 'test_report.json')],
    ['test_run_log', manifest.tests.raw_log_sha256, path.join(EVIDENCE, 'test_run.log')],
    ['local_bench', manifest.benchmarks.evidence_sha256, path.join(EVIDENCE, 'benchmarks', 'local_bench.json')],
  ];
  for (const [id, expected, file] of hashed) {
    const actual = fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
    check(`evidence.sha256.${id}`, `${path.relative(ROOT, file)} hashes to the sha256 recorded in the manifest`, actual !== null && actual === expected, {
      actual,
      expected,
    });
  }
  check(
    'evidence.local_bench',
    'local benchmark evidence exists with baseline/protected comparisons and caveats',
    Array.isArray(localBench.comparisons) &&
      localBench.comparisons.length > 0 &&
      Array.isArray(localBench.caveats) &&
      localBench.caveats.length > 0 &&
      localBench.operations &&
      Object.keys(localBench.operations).length > 0,
    { comparisons: localBench.comparisons && localBench.comparisons.length, caveats: localBench.caveats && localBench.caveats.length }
  );
}

// ---------------------------------------------------------------------------
// 2. Network identity
// ---------------------------------------------------------------------------

async function checkNetwork() {
  const health = await server.getHealth();
  check('rpc.health', 'testnet RPC reports healthy', health && health.status === 'healthy', health);
  const net = await server.getNetwork();
  check(
    'rpc.network',
    'testnet RPC serves the testnet network passphrase recorded in the manifest',
    net && net.passphrase === manifest.network.passphrase,
    { observed_passphrase: net && net.passphrase, expected: manifest.network.passphrase }
  );
  const latest = await server.getLatestLedger();
  check('rpc.latest_ledger', 'testnet RPC returns a latest ledger', Boolean(latest && latest.sequence > 0), {
    sequence: latest && latest.sequence,
    close_time_unix: latest && latest.closeTime,
  });
}

// ---------------------------------------------------------------------------
// 3. Contract identity (on-chain)
// ---------------------------------------------------------------------------

function wasmHashFromInstance(inst) {
  const ex = inst && inst.executable;
  if (ex === 'stellar_asset' || ex === 'contractExecutableStellarAsset') return { kind: 'stellar_asset' };
  if (ex && typeof ex === 'object') {
    if (ex.type === 'stellar_asset' || ex.type === 'contractExecutableStellarAsset') return { kind: 'stellar_asset' };
    if (typeof ex.wasm === 'string') return { kind: 'wasm', hash: ex.wasm };
    if (ex.wasm && ex.wasm.length !== undefined) return { kind: 'wasm', hash: Buffer.from(ex.wasm).toString('hex') };
    if (ex.wasmHash) {
      const w = ex.wasmHash.value !== undefined ? ex.wasmHash.value : ex.wasmHash;
      return { kind: 'wasm', hash: typeof w === 'string' ? w : Buffer.from(w).toString('hex') };
    }
  }
  return { kind: 'unknown', raw: ex };
}

async function checkContractIdentity() {
  for (const [name, c] of Object.entries(manifest.deployed_contracts)) {
    let inst;
    try {
      inst = await server.getContractInstance(c.address);
    } catch (err) {
      check(`chain.contract.${name}`, `${name} contract instance is readable on-chain`, false, { error: String(err && err.message) });
      continue;
    }
    const decoded = wasmHashFromInstance(inst);
    check(
      `chain.contract.${name}.wasm_hash`,
      `${name} on-chain contract instance points at the manifest wasm sha256`,
      decoded.kind === 'wasm' && decoded.hash === c.wasm_sha256,
      { observed: decoded, expected: c.wasm_sha256 }
    );
    // Fetch the actual on-chain wasm bytes and hash them.
    try {
      const bytes = await server.getContractWasmByHash(c.wasm_sha256, 'hex');
      const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      const local = fs.readFileSync(path.join(ROOT, manifest.wasm_artifacts[c.artifact].file));
      check(
        `chain.contract.${name}.wasm_bytes`,
        `${name} on-chain wasm bytes hash to the manifest sha256 and equal the local artifact`,
        sha256(buf) === c.wasm_sha256 && buf.length === local.length && buf.equals(local),
        { onchain_bytes: buf.length, onchain_sha256: sha256(buf), local_bytes: local.length }
      );
    } catch (err) {
      check(`chain.contract.${name}.wasm_bytes`, `${name} on-chain wasm bytes can be fetched`, false, { error: String(err && err.message) });
    }
  }
}

async function checkAssetIdentity() {
  for (const [name, a] of Object.entries(manifest.test_assets)) {
    let inst;
    try {
      inst = await server.getContractInstance(a.sac_address);
    } catch (err) {
      check(`chain.asset.${name}.instance`, `${name} test SAC instance is readable on-chain`, false, { error: String(err && err.message) });
      continue;
    }
    const decoded = wasmHashFromInstance(inst);
    check(
      `chain.asset.${name}.kind`,
      `${name} contract ${a.sac_address} is a Stellar Asset Contract (not a custom wasm contract)`,
      decoded.kind === 'stellar_asset',
      decoded
    );
    try {
      const nm = await server.queryContract(a.sac_address, 'name', {}, manifest.network.passphrase);
      const dec = await server.queryContract(a.sac_address, 'decimals', {}, manifest.network.passphrase);
      const adm = await server.queryContract(a.sac_address, 'admin', {}, manifest.network.passphrase);
      check(
        `chain.asset.${name}.metadata`,
        `${name} SAC name/decimals/admin match the manifest test asset`,
        nm.result === a.canonical_asset && Number(dec.result) === 7 && JSON.stringify(adm.result) === JSON.stringify(a.admin),
        { name: nm.result, decimals: dec.result, admin: adm.result, expected_name: a.canonical_asset, expected_admin: a.admin }
      );
    } catch (err) {
      check(`chain.asset.${name}.metadata`, `${name} SAC metadata can be read`, false, { error: String(err && err.message) });
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Transactions: RPC + Horizon
// ---------------------------------------------------------------------------

function decodeContractEvents(tx) {
  const out = [];
  const lists = (tx.events && tx.events.contractEventsXdr) || [];
  for (const lst of lists) {
    for (const ev of lst) {
      let cid = null;
      try {
        cid = JSON.parse(JSON.stringify(ev.contractId));
      } catch {
        cid = null;
      }
      const v0 = ev.body && ev.body.v0;
      if (!v0) continue;
      out.push({
        contract_id: cid,
        topics: (v0.topics || []).map((t) => scValToNative(t)),
        data: scValToNative(v0.data),
      });
    }
  }
  return out;
}

function emitterNames() {
  const map = new Map();
  for (const [name, c] of Object.entries(manifest.deployed_contracts)) map.set(c.address, name);
  for (const [name, a] of Object.entries(manifest.test_assets)) map.set(a.sac_address, `asset:${name}`);
  return map;
}

const txCache = new Map();
async function getTx(hash) {
  if (!txCache.has(hash)) txCache.set(hash, await server.getTransaction(hash));
  return txCache.get(hash);
}

async function checkTransactions() {
  const recorded = e2e.transactions;
  const submitted = recorded.filter((t) => t.tx_hash);
  let rpcOk = 0;
  let horizonOk = 0;
  const mismatches = [];
  const feeMismatches = [];
  for (const t of submitted) {
    let got;
    try {
      got = await getTx(t.tx_hash);
    } catch (err) {
      mismatches.push({ label: t.label, tx_hash: t.tx_hash, error: String(err && err.message) });
      continue;
    }
    const statusOk = got.status === t.status;
    const ledgerOk = got.ledger === t.ledger;
    if (statusOk && ledgerOk) rpcOk++;
    else mismatches.push({ label: t.label, tx_hash: t.tx_hash, recorded: { status: t.status, ledger: t.ledger }, observed: { status: got.status, ledger: got.ledger } });

    let horizonFee = null;
    try {
      const h = await fetchJson(`${HORIZON_TESTNET}/transactions/${t.tx_hash}`);
      const ok =
        h.status === 200 &&
        Boolean(h.body.successful) === (t.status === 'SUCCESS') &&
        Number(h.body.ledger) === Number(t.ledger);
      if (h.status === 200 && h.body) horizonFee = String(h.body.fee_charged);
      const recordedCharged = t.charged_fees && t.charged_fees.charged ? String(t.charged_fees.charged.total) : null;
      const isClassic = t.kind === 'classic_change_trust';
      const feeMatches = isClassic
        ? horizonFee !== null && /^[0-9]+$/.test(horizonFee) && Number(horizonFee) > 0
        : recordedCharged === null || horizonFee === null || recordedCharged === horizonFee;
      if (ok && feeMatches) horizonOk++;
      else
        mismatches.push({
          label: t.label,
          tx_hash: t.tx_hash,
          horizon: { status: h.status, successful: h.body && h.body.successful, ledger: h.body && h.body.ledger, fee_charged: horizonFee },
          recorded_charged_fee: recordedCharged,
          is_classic: isClassic,
        });
      if (t.kind !== 'classic_change_trust' && recordedCharged !== null && horizonFee !== null && recordedCharged !== horizonFee) {
        feeMismatches.push({ label: t.label, tx_hash: t.tx_hash, recorded_charged: recordedCharged, horizon_fee_charged: horizonFee });
      }
    } catch (err) {
      mismatches.push({ label: t.label, tx_hash: t.tx_hash, horizon_error: String(err && err.message) });
    }
  }
  check(
    'chain.transactions.rpc',
    `all ${submitted.length} recorded testnet transactions are SUCCESS/FAILED as recorded with the same ledger, per RPC getTransaction`,
    rpcOk === submitted.length,
    { submitted: submitted.length, rpc_ok: rpcOk, mismatches: mismatches.slice(0, 20) }
  );
  check(
    'chain.transactions.horizon',
    `all ${submitted.length} recorded testnet transactions are also confirmed by Horizon testnet with the recorded outcome and ledger, and Horizon's fee_charged agrees with the recorded charged fees`,
    horizonOk === submitted.length && feeMismatches.length === 0,
    { submitted: submitted.length, horizon_ok: horizonOk, fee_mismatches: feeMismatches.slice(0, 20), mismatches: mismatches.slice(0, 20) }
  );
  check(
    'chain.transactions.fees_recorded',
    'every recorded Soroban transaction has a charged-fee record from the run; classic trustline transactions are fee-checked via Horizon',
    submitted.every((t) => t.kind === 'classic_change_trust' || (t.charged_fees && (t.charged_fees.charged || t.charged_fees.error))),
    {
      soroban: submitted.filter((t) => t.kind !== 'classic_change_trust').length,
      classic: submitted.filter((t) => t.kind === 'classic_change_trust').length,
    }
  );
}

// ---------------------------------------------------------------------------
// 5. Key outcomes: return values and contract events decoded from chain
// ---------------------------------------------------------------------------

async function checkKeyOutcomes() {
  const names = emitterNames();
  for (const [key, spec] of Object.entries(manifest.key_transactions)) {
    let tx;
    try {
      tx = await getTx(spec.tx_hash);
    } catch (err) {
      check(`outcome.${key}.lookup`, `${key} transaction is retrievable from RPC`, false, { error: String(err && err.message) });
      continue;
    }
    check(`outcome.${key}.status`, `${key} (${spec.label}) landed SUCCESS`, tx.status === 'SUCCESS', { status: tx.status, ledger: tx.ledger });

    if (spec.expect_return) {
      let rv = null;
      try {
        rv = tx.returnValue ? scValToNative(tx.returnValue) : null;
      } catch (err) {
        rv = { decode_error: String(err && err.message) };
      }
      const matches =
        rv &&
        Object.entries(spec.expect_return).every(([k, v]) => rv[k] !== undefined && String(rv[k]) === String(v));
      check(
        `outcome.${key}.return_value`,
        `${key} on-chain return value matches ${JSON.stringify(spec.expect_return)}`,
        matches,
        { observed: rv, expected: spec.expect_return }
      );
    }

    const events = decodeContractEvents(tx);
    for (const exp of spec.expect_events || []) {
      const emitterAddr =
        exp.emitter === 'asset' ? manifest.test_assets[exp.asset].sac_address : manifest.deployed_contracts[exp.emitter].address;
      const found = events.find(
        (e) =>
          e.contract_id === emitterAddr &&
          exp.topics.every((tp, i) => String(e.topics[i]) === String(tp)) &&
          (exp.data_index === undefined || String(e.data[exp.data_index]) === String(exp.data_equals))
      );
      check(
        `outcome.${key}.event.${exp.emitter}.${exp.topics.join('.')}`,
        `${key} emitted (${exp.topics.join(',')}) from ${exp.emitter}${exp.data_index !== undefined ? ` with data[${exp.data_index}]==${exp.data_equals}` : ''}`,
        Boolean(found),
        { observed_events: events.map((e) => ({ emitter: names.get(e.contract_id) || e.contract_id, topics: e.topics, data: e.data })) }
      );
    }
    for (const noEmit of spec.expect_no_events_from || []) {
      const addr = manifest.deployed_contracts[noEmit].address;
      const leaked = events.filter((e) => e.contract_id === addr);
      check(
        `outcome.${key}.no_event.${noEmit}`,
        `${key} does not emit any event from ${noEmit} (it never passed through the firewall)`,
        leaked.length === 0,
        { emitter: noEmit, observed_events: leaked }
      );
    }
  }
}

// ---------------------------------------------------------------------------
// 6. Live state re-reads
// ---------------------------------------------------------------------------

function holderAddress(holder) {
  if (holder === 'pool_protected') return manifest.deployed_contracts.pool_protected.address;
  if (holder === 'pool_baseline') return manifest.deployed_contracts.pool_baseline.address;
  return manifest.accounts[holder].public_key;
}

async function readSacBalance(assetName, holder) {
  const sac = manifest.test_assets[assetName].sac_address;
  const res = await server.queryContract(sac, 'balance', { id: holderAddress(holder) }, manifest.network.passphrase);
  return BigInt(res.result);
}

async function checkLiveState() {
  // Re-read every final balance recorded in the e2e evidence.
  const finalRecorded = e2e.balances.final.balances;
  let total = 0;
  let ok = 0;
  const mismatches = [];
  for (const [assetName, byHolder] of Object.entries(finalRecorded)) {
    for (const [holder, recorded] of Object.entries(byHolder)) {
      total++;
      const live = await readSacBalance(assetName, holder);
      if (String(live) === String(recorded)) ok++;
      else mismatches.push({ asset: assetName, holder, recorded: String(recorded), live: String(live) });
    }
  }
  check(
    'state.balances.final',
    `all ${total} final test-asset balances re-read from the SACs equal the balances recorded in evidence/testnet_e2e.json`,
    ok === total,
    { checked: total, matched: ok, mismatches }
  );

  // Firewall stats re-read from contract storage via simulation.
  const liveStats = await server.queryContract(manifest.deployed_contracts.firewall.address, 'stats', {}, manifest.network.passphrase);
  const recStats = e2e.phases.firewall_stats;
  check(
    'state.firewall_stats',
    'firewall stats (accepted / rejected / last_reject_code / price_syncs) re-read on-chain equal the recorded stats and are non-trivial',
    String(liveStats.result.accepted) === String(recStats.accepted) &&
      String(liveStats.result.rejected) === String(recStats.rejected) &&
      String(liveStats.result.last_reject_code) === String(recStats.last_reject_code) &&
      String(liveStats.result.price_syncs) === String(recStats.price_syncs) &&
      Number(liveStats.result.rejected) > 0 &&
      Number(liveStats.result.accepted) > 0 &&
      Number(liveStats.result.price_syncs) > 0,
    { live: liveStats.result, recorded: recStats }
  );

  for (const pool of ['pool_protected', 'pool_baseline']) {
    const liveLiq = await server.queryContract(
      manifest.deployed_contracts[pool].address,
      'liquidity',
      { asset: manifest.test_assets.usdc.sac_address },
      manifest.network.passphrase
    );
    const recorded = e2e.phases.pool_liquidity_usdc[pool === 'pool_protected' ? 'protected' : 'baseline'];
    check(
      `state.${pool}.usdc_liquidity`,
      `${pool} USDC liquidity re-read on-chain equals the recorded value`,
      String(liveLiq.result) === String(recorded),
      { live: String(liveLiq.result), recorded: String(recorded) }
    );
  }

  // Protected vs unprotected outcome, derived from live balances + recorded setup.
  for (const a of manifest.state_assertions) {
    const live = await readSacBalance(a.asset, a.holder);
    check(`state.assert.${a.id}`, a.description, String(live) === String(a.expected_raw), {
      asset: a.asset,
      holder: a.holder,
      live: String(live),
      expected: String(a.expected_raw),
    });
  }
}

// ---------------------------------------------------------------------------
// 7. Historical incident (Horizon mainnet + testnet RPC retention observation)
// ---------------------------------------------------------------------------

async function checkHistorical() {
  const hist = manifest.historical_incident;
  for (const t of hist.verified_transactions) {
    let h;
    try {
      h = await fetchJson(`${HORIZON_MAINNET}/transactions/${t.tx_hash}`);
    } catch (err) {
      check(`historical.${t.role}.horizon`, `historical tx ${t.tx_hash} is verifiable on Horizon mainnet`, false, {
        error: String(err && err.message),
      });
      continue;
    }
    check(
      `historical.${t.role}.horizon`,
      `historical ${t.role} tx ${t.tx_hash.slice(0, 12)}… exists on Horizon mainnet with the recorded status/ledger/fee/source`,
      h.status === 200 &&
        h.body !== null &&
        Boolean(h.body.successful) === Boolean(t.successful) &&
        Number(h.body.ledger) === Number(t.ledger) &&
        String(h.body.fee_charged) === String(t.fee_charged_stroops) &&
        String(h.body.max_fee) === String(t.max_fee_stroops) &&
        h.body.source_account === t.source_account &&
        new Date(h.body.created_at).toISOString() === new Date(t.created_at_utc).toISOString(),
      {
        http_status: h.status,
        observed: h.body && {
          successful: h.body.successful,
          ledger: h.body.ledger,
          fee_charged: h.body.fee_charged,
          max_fee: h.body.max_fee,
          source_account: h.body.source_account,
          created_at: h.body.created_at,
        },
        expected: {
          successful: t.successful,
          ledger: t.ledger,
          fee_charged: t.fee_charged_stroops,
          max_fee: t.max_fee_stroops,
          source_account: t.source_account,
          created_at_utc: t.created_at_utc,
        },
      }
    );
    // Testnet RPC retention: documented observation, re-observed live.
    let rpcStatus;
    try {
      const got = await server.getTransaction(t.tx_hash);
      rpcStatus = got.status;
    } catch (err) {
      rpcStatus = `ERROR: ${String(err && err.message).slice(0, 120)}`;
    }
    check(
      `historical.${t.role}.testnet_rpc_retention`,
      `testnet RPC still reports NOT_FOUND for historical mainnet tx ${t.tx_hash.slice(0, 12)}… (retention window)`,
      rpcStatus === 'NOT_FOUND',
      { rpc_status: rpcStatus, rpc_url: RPC_URL, latest_ledger: manifest.retention_observation.latest_ledger_at_verification_authoring }
    );
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  console.log('Oracle firewall evidence verification');
  console.log(`  evidence: ${path.relative(process.cwd(), EVIDENCE) || EVIDENCE}`);
  console.log(`  rpc:      ${RPC_URL}`);
  console.log(`  horizon:  ${HORIZON_TESTNET} (testnet), ${HORIZON_MAINNET} (mainnet, historical txs)`);
  console.log('');

  const sections = [
    ['local artifacts', checkLocalArtifacts],
    ['evidence files', checkEvidenceFiles],
    ['network', checkNetwork],
    ['contract identity', checkContractIdentity],
    ['test asset identity', checkAssetIdentity],
    ['transactions', checkTransactions],
    ['key outcomes', checkKeyOutcomes],
    ['live state', checkLiveState],
    ['historical incident', checkHistorical],
  ];

  for (const [name, fn] of sections) {
    console.log(`-- ${name}`);
    try {
      await fn();
    } catch (err) {
      check(`section.${name.replace(/\s+/g, '_')}`, `section "${name}" completed without an exception`, false, {
        error: String(err && err.stack ? err.stack : err).slice(0, 800),
      });
    }
  }

  const report = {
    generated_by: 'tools/verify-evidence.js',
    command: 'node tools/verify-evidence.js',
    verified_at_utc: new Date().toISOString(),
    rpc_url: RPC_URL,
    horizon_testnet_url: HORIZON_TESTNET,
    horizon_mainnet_url: HORIZON_MAINNET,
    manifest_generated_at_utc: manifest.generated_at_utc,
    summary: {
      checks_total: checks.length,
      checks_passed: checks.length - failures,
      checks_failed: failures,
    },
    all_passed: failures === 0,
    checks,
    notes: [
      'Every check compares a value observed live from RPC/Horizon at verification time with the expectation recorded in evidence/manifest.json (which is generated from the evidence artifacts by tools/build-manifest.js).',
      'Testnet history is pruned by the RPC; historical mainnet transactions are therefore verified on Horizon mainnet, and the testnet RPC NOT_FOUND observation is itself re-checked.',
    ],
  };
  fs.writeFileSync(path.join(EVIDENCE, 'verification_report.json'), safeJson(report, true) + '\n');

  console.log('');
  console.log(`wrote evidence/verification_report.json`);
  if (failures === 0) {
    console.log(`VERIFIED: ${checks.length}/${checks.length} checks passed`);
  } else {
    console.log(`VERIFICATION FAILED: ${failures} of ${checks.length} checks failed`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('verifier crashed:', err);
  process.exit(1);
});
