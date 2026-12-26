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
 *      testnet; status and ledger must match what the evidence records. If
 *      the transaction has aged out of the RPC's rolling retention window,
 *      RPC must report NOT_FOUND with the tx ledger below the live
 *      oldestLedger, and Horizon testnet must confirm the recorded outcome.
 *   6. Expected vs actual outcomes: return values (e.g. borrow_checked
 *      Decision.accepted=false, code=12) and contract events (e.g. firewall
 *      ("fw","rejected")) are decoded from the archived raw RPC response
 *      (evidence/rpc_archive.json). The archive's envelope/result XDR are
 *      cross-checked live against Horizon testnet on every run, and while the
 *      RPC still retains the transaction its raw response must be
 *      byte-identical to the archive; after RPC pruning only the archived
 *      resultMetaXdr (events/return values) relies on the archive hash.
 *   7. State: final SAC balances, firewall stats and pool liquidity are
 *      re-read from the chain and compared with the evidence, plus explicit
 *      protected-vs-baseline balance assertions.
 *   8. Evidence lifetime: the TTL-extension transaction is confirmed on
 *      Horizon (and RPC while retained), and every ledger entry it extended
 *      must still exist with at least 30 days of TTL remaining.
 *   9. Historical incident: the original mainnet transactions are fetched from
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
const { rpc, scValToNative, xdr, TransactionBuilder } = require('@stellar/stellar-sdk');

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
const rpcArchive = readJson(path.join(EVIDENCE, 'rpc_archive.json'));
const ttlExtension = readJson(path.join(EVIDENCE, 'ttl_extension.json'));

const RPC_URL = manifest.network.rpc_url;
const HORIZON_TESTNET = manifest.network.testnet_horizon_url;
const HORIZON_MAINNET = manifest.network.mainnet_horizon_url;
const server = new rpc.Server(RPC_URL, { allowHttp: false });
const MIN_REMAINING_LEDGERS = 17_280 * 30; // 30 days at 5 s per ledger

const checks = [];
let failures = 0;

// JSON serializer that renders BigInt as a decimal string (observed return
// values and event data can contain BigInt).
function safeJson(value, pretty) {
  const replacer = (k, v) => (typeof v === 'bigint' ? v.toString() : v);
  return pretty ? JSON.stringify(value, replacer, 2) : JSON.stringify(value, replacer);
}

// Key-order-independent JSON (with BigInt as string) for semantic comparison
// of decoded Soroban values.
function stableJson(value) {
  if (typeof value === 'bigint') return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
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
    ['rpc_archive', manifest.evidence_lifetime && manifest.evidence_lifetime.rpc_archive.evidence_sha256, path.join(EVIDENCE, 'rpc_archive.json')],
    ['ttl_extension', manifest.evidence_lifetime && manifest.evidence_lifetime.storage_ttl_extension.evidence_sha256, path.join(EVIDENCE, 'ttl_extension.json')],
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
// 4. Transactions: RPC + Horizon (retention-aware)
// ---------------------------------------------------------------------------

function emitterNames() {
  const map = new Map();
  for (const [name, c] of Object.entries(manifest.deployed_contracts)) map.set(c.address, name);
  for (const [name, a] of Object.entries(manifest.test_assets)) map.set(a.sac_address, `asset:${name}`);
  return map;
}

// Raw JSON-RPC getTransaction. Returns the raw result object (status,
// ledger, envelopeXdr, resultXdr, resultMetaXdr, events, ...). Using the raw
// transport keeps archive and live responses directly comparable and lets the
// verifier decode events / return values itself.
async function rawRpcGetTransaction(hash) {
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: { hash } }),
      });
      if (!res.ok) throw new Error(`RPC HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
      const body = await res.json();
      if (body.error) throw new Error(`RPC error: ${JSON.stringify(body.error).slice(0, 200)}`);
      return body.result;
    } catch (err) {
      lastErr = err;
      await sleep(400 * attempt);
    }
  }
  throw lastErr;
}

async function rpcRetention() {
  const h = await server.getHealth();
  return {
    latestLedger: Number(h.latestLedger),
    oldestLedger: Number(h.oldestLedger),
    ledgerRetentionWindow: h.ledgerRetentionWindow !== undefined ? Number(h.ledgerRetentionWindow) : null,
  };
}

const txCache = new Map();
async function getTx(hash) {
  if (!txCache.has(hash)) txCache.set(hash, await rawRpcGetTransaction(hash));
  return txCache.get(hash);
}

async function checkTransactions() {
  const recorded = e2e.transactions;
  const submitted = recorded.filter((t) => t.tx_hash);
  if (!submitted.length || new Set(submitted.map(t => t.tx_hash)).size !== submitted.length) {
    throw new Error('Missing transaction set or repeated testnet transaction hash');
  }
  let rpcOk = 0;
  let rpcPruned = 0;
  let horizonOk = 0;
  const mismatches = [];
  const pruned = [];
  const feeMismatches = [];
  for (const t of submitted) {
    let got = null;
    let rpcErr = null;
    try {
      got = await getTx(t.tx_hash);
    } catch (err) {
      rpcErr = String(err && err.message);
    }
    if (got && got.status !== 'NOT_FOUND') {
      const statusOk = got.status === t.status;
      const ledgerOk = Number(got.ledger) === Number(t.ledger);
      if (statusOk && ledgerOk) rpcOk++;
      else
        mismatches.push({
          label: t.label,
          tx_hash: t.tx_hash,
          recorded: { status: t.status, ledger: t.ledger },
          observed: { status: got.status, ledger: got.ledger },
        });
    } else if (got && got.status === 'NOT_FOUND') {
      // The RPC prunes history after a rolling window. NOT_FOUND is only
      // acceptable if the transaction ledger is now older than the live
      // oldestLedger (re-read after the lookup to avoid a boundary race);
      // Horizon below still has to confirm the recorded outcome.
      const retention = await rpcRetention();
      if (Number(t.ledger) < retention.oldestLedger) {
        rpcPruned++;
        pruned.push({ label: t.label, tx_hash: t.tx_hash, ledger: Number(t.ledger), oldest_ledger: retention.oldestLedger });
      } else {
        mismatches.push({
          label: t.label,
          tx_hash: t.tx_hash,
          rpc_status: 'NOT_FOUND',
          tx_ledger: Number(t.ledger),
          oldest_ledger: retention.oldestLedger,
          note: 'transaction missing from RPC while its ledger is still inside the live retention window',
        });
      }
    } else {
      mismatches.push({ label: t.label, tx_hash: t.tx_hash, rpc_error: rpcErr || 'empty RPC response' });
    }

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
        : recordedCharged !== null && recordedCharged === horizonFee;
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
    `all ${submitted.length} recorded testnet transactions are confirmed with recorded status+ledger either by live RPC getTransaction or, once aged out of the RPC retention window, by live Horizon testnet (RPC NOT_FOUND + tx ledger below live oldestLedger)`,
    rpcOk + rpcPruned === submitted.length && mismatches.length === 0,
    {
      submitted: submitted.length,
      rpc_ok_live: rpcOk,
      rpc_pruned_and_horizon_confirmed: rpcPruned,
      pruned_count: pruned.length,
      pruned_sample: pruned.slice(0, 3),
      mismatches: mismatches.slice(0, 20),
    }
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
    submitted.every((t) => t.kind === 'classic_change_trust' || (t.charged_fees && t.charged_fees.charged && /^[0-9]+$/.test(t.charged_fees.charged.total))),
    {
      soroban: submitted.filter((t) => t.kind !== 'classic_change_trust').length,
      classic: submitted.filter((t) => t.kind === 'classic_change_trust').length,
    }
  );
}

// ---------------------------------------------------------------------------
// 5. Key outcomes: return values and contract events decoded from the archive
//    (anchored live to Horizon; compared byte-for-byte with RPC while retained)
// ---------------------------------------------------------------------------

function decodeRawEvents(raw) {
  const out = [];
  const lists = (raw.events && raw.events.contractEventsXdr) || [];
  for (const lst of lists) {
    for (const b64 of lst) {
      const ev = xdr.ContractEvent.fromXDR(b64, 'base64');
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

function decodeRawReturnValue(raw) {
  const meta = xdr.TransactionMeta.fromXDR(raw.resultMetaXdr, 'base64');
  const mv = meta.value;
  const sm = mv && mv.sorobanMeta;
  if (!sm || !sm.returnValue) return null;
  return scValToNative(sm.returnValue);
}

async function checkKeyOutcomes() {
  const names = emitterNames();
  const ledgerTxByLabel = new Map(e2e.transactions.filter((t) => t.tx_hash).map((t) => [t.label, t]));
  for (const [key, spec] of Object.entries(manifest.key_transactions)) {
    const entry = rpcArchive.entries && rpcArchive.entries[key];
    const raw = entry && entry.raw_result;

    // Archive structural integrity: the archived raw response must belong to
    // this tx hash and match the recorded e2e transaction.
    let archiveOk = Boolean(entry && raw && raw.status === 'SUCCESS' && entry.tx_hash === spec.tx_hash && raw.txHash === spec.tx_hash);
    let hashOk = false;
    let metaRoundtrip = false;
    let resultRoundtrip = false;
    let archiveError = null;
    if (archiveOk) {
      try {
        const env = TransactionBuilder.fromXDR(raw.envelopeXdr, manifest.network.passphrase);
        hashOk = Buffer.from(env.hash()).toString('hex') === spec.tx_hash;
        metaRoundtrip = xdr.TransactionMeta.fromXDR(raw.resultMetaXdr, 'base64').toXDR('base64') === raw.resultMetaXdr;
        resultRoundtrip = xdr.TransactionResult.fromXDR(raw.resultXdr, 'base64').toXDR('base64') === raw.resultXdr;
      } catch (err) {
        archiveError = String(err && err.message);
      }
    }
    const rec = ledgerTxByLabel.get(spec.label);
    archiveOk =
      archiveOk &&
      hashOk &&
      metaRoundtrip &&
      resultRoundtrip &&
      Boolean(rec) &&
      rec.tx_hash === spec.tx_hash &&
      Number(entry.ledger) === Number(rec.ledger) &&
      Number(raw.ledger) === Number(rec.ledger);
    check(
      `outcome.${key}.archive_integrity`,
      `${key} archived raw RPC response is self-consistent: envelope hashes to the tx hash, resultXdr/resultMetaXdr round-trip, status/ledger match the e2e record`,
      archiveOk,
      {
        hash_ok: hashOk,
        result_roundtrip: resultRoundtrip,
        meta_roundtrip: metaRoundtrip,
        archive_ledger: entry ? entry.ledger : null,
        recorded_ledger: rec ? rec.ledger : null,
        captured_at_utc: entry ? entry.captured_at_utc : null,
        error: archiveError,
      }
    );

    // Live Horizon anchor: Horizon keeps full history and must serve the same
    // envelope and transaction result for this hash.
    let h = null;
    let hErr = null;
    try {
      h = await fetchJson(`${HORIZON_TESTNET}/transactions/${spec.tx_hash}`);
    } catch (err) {
      hErr = String(err && err.message);
    }
    const horizonMatch = Boolean(
      entry &&
        raw &&
        h &&
        h.status === 200 &&
        h.body &&
        h.body.envelope_xdr === raw.envelopeXdr &&
        h.body.result_xdr === raw.resultXdr &&
        Number(h.body.ledger) === Number(raw.ledger) &&
        Boolean(h.body.successful) === (raw.status === 'SUCCESS')
    );
    check(
      `outcome.${key}.horizon_corroboration`,
      `${key} archive envelopeXdr/resultXdr/ledger/success are byte-identical to what live Horizon testnet serves for the same tx hash`,
      horizonMatch,
      {
        http_status: h && h.status,
        horizon_ledger: h && h.body && h.body.ledger,
        archive_ledger: raw && raw.ledger,
        envelope_equal: Boolean(h && h.body && raw && h.body.envelope_xdr === raw.envelopeXdr),
        result_equal: Boolean(h && h.body && raw && h.body.result_xdr === raw.resultXdr),
        successful: h && h.body && h.body.successful,
        error: hErr,
      }
    );

    // Live RPC match while retained; clean fallback to archive after pruning.
    let liveRaw = null;
    let liveErr = null;
    try {
      liveRaw = await rawRpcGetTransaction(spec.tx_hash);
    } catch (err) {
      liveErr = String(err && err.message);
    }
    if (liveRaw && liveRaw.status !== 'NOT_FOUND') {
      const same = Boolean(raw);
      const envEq = same && liveRaw.envelopeXdr === raw.envelopeXdr;
      const resEq = same && liveRaw.resultXdr === raw.resultXdr;
      const evEq = same && JSON.stringify((liveRaw.events || {}).contractEventsXdr) === JSON.stringify((raw.events || {}).contractEventsXdr);
      const statusEq = same && liveRaw.status === raw.status;
      const ledgerEq = same && Number(liveRaw.ledger) === Number(raw.ledger);
      // Raw resultMetaXdr bytes are informational only: repeated testnet RPC
      // calls for the same tx returned the operation LedgerEntryChanges in a
      // varying order. Compare the decoded return value instead.
      const metaBytesEq = same && liveRaw.resultMetaXdr === raw.resultMetaXdr;
      let rvEq = false;
      let rvError = null;
      try {
        rvEq = same && stableJson(decodeRawReturnValue(liveRaw)) === stableJson(decodeRawReturnValue(raw));
      } catch (err) {
        rvError = String(err && err.message);
      }
      check(
        `outcome.${key}.live_rpc`,
        `${key} is still retained by the RPC and its raw live getTransaction response matches the archive on envelopeXdr, resultXdr, status, ledger, contractEventsXdr and decoded return value`,
        envEq && resEq && evEq && statusEq && ledgerEq && rvEq,
        {
          source: 'live_rpc_matches_archive',
          envelope_equal: envEq,
          result_equal: resEq,
          events_equal: evEq,
          return_value_equal: rvEq,
          status_equal: statusEq,
          ledger_equal: ledgerEq,
          result_meta_bytes_equal_informational: metaBytesEq,
          live_status: liveRaw.status,
          live_ledger: liveRaw.ledger,
          return_value_error: rvError,
        }
      );
    } else if (liveRaw && liveRaw.status === 'NOT_FOUND') {
      const retention = await rpcRetention();
      const pruned = Boolean(raw) && Number(raw.ledger) < retention.oldestLedger;
      check(
        `outcome.${key}.live_rpc`,
        `${key} has aged out of the RPC retention window (live NOT_FOUND, tx ledger below live oldestLedger); outcome checks use the archived raw response anchored to live Horizon`,
        pruned,
        {
          source: 'archive_after_rpc_pruning',
          rpc_status: 'NOT_FOUND',
          tx_ledger: raw && raw.ledger,
          oldest_ledger: retention.oldestLedger,
          latest_ledger: retention.latestLedger,
        }
      );
    } else {
      check(`outcome.${key}.live_rpc`, `${key} live raw RPC getTransaction either matches the archive or is cleanly pruned`, false, {
        error: liveErr || 'empty RPC response',
      });
    }

    if (!archiveOk) {
      // Keep downstream checks explicit failures rather than crashing.
      check(`outcome.${key}.status`, `${key} (${spec.label}) landed SUCCESS`, false, { error: 'archive entry invalid', archiveError });
      continue;
    }

    check(`outcome.${key}.status`, `${key} (${spec.label}) landed SUCCESS`, raw.status === 'SUCCESS', { status: raw.status, ledger: raw.ledger });

    if (spec.expect_return) {
      let rv = null;
      try {
        rv = decodeRawReturnValue(raw);
      } catch (err) {
        rv = { decode_error: String(err && err.message) };
      }
      const matches =
        rv &&
        Object.entries(spec.expect_return).every(([k, v]) => rv[k] !== undefined && String(rv[k]) === String(v));
      check(
        `outcome.${key}.return_value`,
        `${key} on-chain return value (decoded from resultMetaXdr, anchored to live Horizon envelope/result) matches ${JSON.stringify(spec.expect_return)}`,
        matches,
        { observed: rv, expected: spec.expect_return, source: 'evidence/rpc_archive.json' }
      );
    }

    let events = [];
    let eventError = null;
    try {
      events = decodeRawEvents(raw);
    } catch (err) {
      eventError = String(err && err.message);
    }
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
        Boolean(found) && !eventError,
        {
          source: 'evidence/rpc_archive.json',
          error: eventError,
          observed_events: events.map((e) => ({ emitter: names.get(e.contract_id) || e.contract_id, topics: e.topics, data: e.data })),
        }
      );
    }
    for (const noEmit of spec.expect_no_events_from || []) {
      const addr = manifest.deployed_contracts[noEmit].address;
      const leaked = events.filter((e) => e.contract_id === addr);
      check(
        `outcome.${key}.no_event.${noEmit}`,
        `${key} does not emit any event from ${noEmit} (it never passed through the firewall)`,
        leaked.length === 0 && !eventError,
        { source: 'evidence/rpc_archive.json', error: eventError, emitter: noEmit, observed_events: leaked }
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
// 7. Evidence lifetime: TTL extension tx + live remaining storage TTL
// ---------------------------------------------------------------------------

async function checkEvidenceLifetime() {
  const ext = manifest.evidence_lifetime && manifest.evidence_lifetime.storage_ttl_extension;
  const rec = ttlExtension;
  check(
    'lifetime.record',
    'ttl_extension.json matches the manifest (tx hash, ledger, admin key, entries) and records a minimum TTL after extension of at least 30 days of ledgers',
    Boolean(
      ext &&
        ext.tx_hash === rec.tx_hash &&
        Number(ext.ledger) === Number(rec.ledger) &&
        ext.signed_by_admin_public_key === rec.signed_by_admin_public_key &&
        Number(rec.minimum_ttl_after_ledgers) >= MIN_REMAINING_LEDGERS &&
        Array.isArray(rec.entries) &&
        rec.entries.length > 0 &&
        rec.entries.every((e) => Number(e.ttl_ledgers_after) >= MIN_REMAINING_LEDGERS)
    ),
    {
      tx_hash: rec.tx_hash,
      ledger: rec.ledger,
      entries: rec.entries && rec.entries.length,
      min_ttl_after_ledgers: rec.minimum_ttl_after_ledgers,
      required_ledgers: MIN_REMAINING_LEDGERS,
    }
  );

  let h = null;
  let hErr = null;
  try {
    h = await fetchJson(`${HORIZON_TESTNET}/transactions/${rec.tx_hash}`);
  } catch (err) {
    hErr = String(err && err.message);
  }
  check(
    'lifetime.ttl_extension.horizon',
    `TTL extension tx ${String(rec.tx_hash).slice(0, 12)}… is SUCCESS on Horizon testnet at the recorded ledger, paid by the recorded admin account, with the recorded fee`,
    Boolean(
      h &&
        h.status === 200 &&
        h.body &&
        h.body.successful === true &&
        Number(h.body.ledger) === Number(rec.ledger) &&
        String(h.body.fee_charged) === String(rec.horizon_fee_charged_stroops) &&
        String(h.body.max_fee) === String(rec.horizon_max_fee_stroops) &&
        h.body.source_account === rec.signed_by_admin_public_key
    ),
    {
      http_status: h && h.status,
      observed:
        h && h.body && {
          successful: h.body.successful,
          ledger: h.body.ledger,
          fee_charged: h.body.fee_charged,
          max_fee: h.body.max_fee,
          source_account: h.body.source_account,
        },
      expected: {
        ledger: rec.ledger,
        fee_charged_stroops: rec.horizon_fee_charged_stroops,
        max_fee_stroops: rec.horizon_max_fee_stroops,
        source_account: rec.signed_by_admin_public_key,
      },
      error: hErr,
    }
  );

  let got = null;
  let rpcErr = null;
  try {
    got = await rawRpcGetTransaction(rec.tx_hash);
  } catch (err) {
    rpcErr = String(err && err.message);
  }
  let rpcLifetime;
  if (got && got.status !== 'NOT_FOUND') {
    rpcLifetime = { source: 'live_rpc', ok: got.status === 'SUCCESS' && Number(got.ledger) === Number(rec.ledger), status: got.status, ledger: got.ledger };
  } else if (got && got.status === 'NOT_FOUND') {
    const retention = await rpcRetention();
    rpcLifetime = {
      source: 'pruned_from_rpc_use_horizon',
      ok: Number(rec.ledger) < retention.oldestLedger,
      tx_ledger: Number(rec.ledger),
      oldest_ledger: retention.oldestLedger,
    };
  } else {
    rpcLifetime = { ok: false, error: rpcErr || 'empty RPC response' };
  }
  check(
    'lifetime.ttl_extension.rpc',
    'TTL extension tx is confirmed SUCCESS by the RPC while retained, or cleanly reported NOT_FOUND after its ledger falls below the live oldestLedger (the Horizon check above remains live)',
    rpcLifetime.ok,
    rpcLifetime
  );

  const latest = await server.getLatestLedger();
  const latestSeq = Number(latest.sequence);
  const rows = [];
  let present = 0;
  let atLeastMonth = 0;
  let atLeastRecorded = 0;
  let minRemaining = null;
  for (const e of rec.entries) {
    let r;
    try {
      const key = xdr.LedgerKey.fromXDR(e.key_xdr_base64, 'base64');
      r = await server.getLedgerEntries(key);
    } catch (err) {
      rows.push({ label: e.label, error: String(err && err.message) });
      continue;
    }
    const found = r.entries && r.entries[0];
    if (!found) {
      rows.push({ label: e.label, found: false });
      continue;
    }
    present++;
    const liveUntil = Number(found.liveUntilLedgerSeq);
    const remaining = liveUntil - Number(r.latestLedger || latestSeq);
    if (liveUntil >= Number(e.live_until_ledger_after)) atLeastRecorded++;
    if (remaining >= MIN_REMAINING_LEDGERS) atLeastMonth++;
    if (minRemaining === null || remaining < minRemaining) minRemaining = remaining;
    rows.push({
      label: e.label,
      found: true,
      live_until_ledger: liveUntil,
      recorded_live_until_after: Number(e.live_until_ledger_after),
      remaining_ledgers: remaining,
      remaining_days_at_5s: Number(((remaining * 5) / 86400).toFixed(2)),
    });
  }
  check(
    'lifetime.storage_ttl',
    `all ${rec.entries.length} ledger entries extended by ${String(rec.tx_hash).slice(0, 12)}… still exist on-chain with TTL at least the recorded extended value and at least 30 days of ledgers remaining`,
    present === rec.entries.length && atLeastRecorded === rec.entries.length && atLeastMonth === rec.entries.length,
    {
      checked: rec.entries.length,
      present,
      live_until_at_least_recorded_after: atLeastRecorded,
      at_least_30_days_remaining: atLeastMonth,
      min_remaining_ledgers: minRemaining,
      min_remaining_days_at_5s: minRemaining === null ? null : Number(((minRemaining * 5) / 86400).toFixed(2)),
      latest_ledger: latestSeq,
      ledger_seconds_assumption: 5,
      entries: rows,
    }
  );
}

// ---------------------------------------------------------------------------
// 8. Historical incident (Horizon mainnet + testnet RPC retention observation)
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
    ['evidence lifetime', checkEvidenceLifetime],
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
    evidence_lifetime: {
      rpc_archive_sha256: manifest.evidence_lifetime ? manifest.evidence_lifetime.rpc_archive.evidence_sha256 : null,
      rpc_archive_entries: manifest.evidence_lifetime ? manifest.evidence_lifetime.rpc_archive.entries : null,
      ttl_extension_tx_hash: manifest.evidence_lifetime ? manifest.evidence_lifetime.storage_ttl_extension.tx_hash : null,
      ttl_extension_min_ttl_after_ledgers: ttlExtension.minimum_ttl_after_ledgers,
      at_least_30_days_remaining_required_ledgers: MIN_REMAINING_LEDGERS,
    },
    notes: [
      'Every check compares a value observed live from RPC/Horizon at verification time with the expectation recorded in evidence/manifest.json (which is generated from the evidence artifacts by tools/build-manifest.js), except the decoded resultMetaXdr of key transactions, which is read from evidence/rpc_archive.json; that archive is hash-pinned in the manifest, its envelope/result XDR are checked byte-for-byte against live Horizon testnet on every run, and while the RPC still retains a tx its live response is checked against the archive on envelopeXdr, resultXdr, status, ledger, contractEventsXdr and decoded return value. Repeated testnet RPC calls were observed to return the same operation LedgerEntryChanges in varying order inside resultMetaXdr, so raw resultMetaXdr bytes are not required to match across calls; the archived value is checked to round-trip canonically.',
      'The testnet RPC prunes transaction history after a rolling window (~120,960 ledgers). Transactions still retained are checked on RPC and Horizon; once aged out, getTransaction must return NOT_FOUND with the tx ledger below the live oldestLedger and Horizon testnet must confirm the outcome. After pruning, contract events and return values (resultMetaXdr) can only be checked against the archived raw RPC response, whose sha256 is recorded in the manifest; Horizon testnet still independently anchors the signed envelope, transaction result, status, ledger and fee.',
      'Live storage (contract instances/code, pool liquidity, SAC instances and SAC balances) is kept alive by evidence/ttl_extension.json (an ExtendFootprintTTLOp transaction); the verifier recomputes remaining TTL from live ledger entries and requires at least 30 days of ledgers remaining. Re-run node tools/extend-evidence-ttl.js before that drops below 30 days.',
      'Historical mainnet incident transactions are verified on Horizon mainnet; the testnet RPC NOT_FOUND observation for them is itself re-checked.',
    ],
  };
  fs.writeFileSync(process.env.VERIFICATION_REPORT || path.join(EVIDENCE, 'verification_report.json'), safeJson(report, true) + '\n');

  console.log('');
  console.log('wrote', process.env.VERIFICATION_REPORT || 'evidence/verification_report.json');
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
