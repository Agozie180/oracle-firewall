#!/usr/bin/env node
/**
 * Stellar TESTNET end-to-end evidence run for the oracle firewall.
 *
 * Usage (from the repository root, after building the wasm artifacts):
 *
 *   node tools/e2e-testnet.js
 *
 * Safety: this script only talks to Stellar testnet. It deploys OUR OWN
 * contracts and OUR OWN Stellar Asset Contracts, funded by friendbot testnet
 * accounts. It never touches mainnet, never targets a third-party protocol and
 * never manipulates a real market. All "attack" transactions are executed
 * against our own protected/baseline pools with our own test assets.
 *
 * What it does:
 *   1. Creates/reuses testnet keypairs in testnet-keys/keys.json (gitignored)
 *      and funds new accounts with friendbot.
 *   2. Uploads the three wasm artifacts and deploys a fresh registry, firewall,
 *      protected pool, baseline pool and three test SACs for this run.
 *   3. Initializes policies and liquidity, publishes oracle observations, and
 *      runs: legit deposit/borrow/withdraw/repay; the YieldBlox/USTRY oracle
 *      inflation attack against the protected pool (must be rejected) and the
 *      same borrow against an unprotected baseline pool (must succeed);
 *      liquidation; oracle maintenance failure/recovery; stale observations;
 *      unsafe liquidation and direct guard-bypass attempts.
 *   4. Records every submitted transaction with its real hash, ledger, status,
 *      simulation CPU/memory, charged fees and measured submit->confirm wall
 *      time, plus balances and expected-vs-actual outcomes, into
 *      evidence/testnet_e2e.json.
 *
 * Nothing in the evidence file is a placeholder: contract IDs, transaction
 * hashes, fees and balances are read back from the network by the run itself.
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  Keypair,
  Networks,
  Asset,
  Operation,
  TransactionBuilder,
  BASE_FEE,
  contract,
  rpc,
  Address,
  scValToNative,
  xdr,
} = require('@stellar/stellar-sdk');

const ROOT = path.resolve(__dirname, '..');
const RPC_URL = process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org';
const HORIZON_URL = process.env.STELLAR_HORIZON_URL || 'https://horizon-testnet.stellar.org';
const FRIENDBOT_URL = 'https://friendbot.stellar.org';
const PASSPHRASE = Networks.TESTNET;
const MAX_TRANSACTION_FEE_STROOPS = 4_294_967_295n;
// Keep independent rebuilds separate from the historical evidence and keys.
const fresh = process.argv.includes('--fresh-build');
const WASM_DIR = fresh ? path.join(ROOT, 'target', 'wasm32v1-none', 'release') : path.join(ROOT, 'artifacts', 'wasm');
const KEY_DIR = fresh ? path.join(ROOT, 'testnet-keys', 'fresh-build') : path.join(ROOT, 'testnet-keys');
const KEY_PATH = path.join(KEY_DIR, 'keys.json');
const EVIDENCE_DIR = fresh ? path.join(ROOT, 'target', 'audit', 'fresh') : path.join(ROOT, 'evidence');
const OUT_PATH = path.join(EVIDENCE_DIR, 'testnet_e2e.json');

const ONE = 10_000_000n; // 7-decimal raw units per whole token
const E7 = 10_000_000n;
const XLM_PRICE = 1_609_348n; // $0.1609348
const USDC_PRICE = 10_000_000n; // $1.00
const USTRY_HONEST = 10_574_264n; // $1.0574264
const USTRY_INFLATED = 1_067_372_830n; // $106.7372830 (incident trace)
const DEPTH = 1_000_000n * E7; // $1,000,000 reported depth
const MIN_DEPTH = 10_000n * E7; // $10,000 floor
const DEBT_CAP = 1_000_000_000n * E7; // $1B pool-wide debt cap
// Testnet operational staleness window: sequential testnet transactions take
// several seconds each, so a 60 s window would expire while a multi-source
// snapshot is being published. The production default (60 s) is covered by the
// contract tests; a deliberate 301 s stale case below proves the check works.
const MAX_STALENESS_SECS = 300n;

const server = new rpc.Server(RPC_URL, { allowHttp: false });

const startedAt = new Date();
const evidence = {
  generated_by: 'tools/e2e-testnet.js',
  command: fresh ? 'node tools/e2e-testnet.js --fresh-build' : 'node tools/e2e-testnet.js',
  network: {
    name: 'testnet',
    rpc_url: RPC_URL,
    horizon_url: HORIZON_URL,
    friendbot_url: FRIENDBOT_URL,
    passphrase: PASSPHRASE,
    network_id: 'Test SDF Network ; September 2015',
    safety:
      'Only Stellar testnet. Deploys only our own contracts and test SACs. No mainnet transactions and no third-party protocols.',
  },
  started_at_utc: startedAt.toISOString(),
  sdk: {
    package: '@stellar/stellar-sdk',
    version: JSON.parse(
      fs.readFileSync(path.join(ROOT, 'tools', 'node_modules', '@stellar', 'stellar-sdk', 'package.json'), 'utf8')
    ).version,
  },
  testnet_policy: {
    max_staleness_secs: MAX_STALENESS_SECS.toString(),
    note:
      'The production/default policy in the contracts and unit tests is 60 s. This testnet run uses 300 s so that a three-source snapshot can be published by sequential testnet transactions without expiring. The 60 s boundary is covered by tests/policy.rs and tests/replay.rs.',
    max_spread_bps: 500,
    max_deviation_bps: 500,
    min_sources: 3,
    min_liquidity_depth_e7: MIN_DEPTH.toString(),
    max_price_change_bps: 2500,
    max_ltv_bps: 7000,
    liquidation_threshold_bps: 8000,
    liquidation_bonus_bps: 500,
  },
  wasm_artifacts: {},
  accounts: {},
  contracts: {},
  transactions: [],
  phases: {},
  balances: {},
  expected_vs_actual: [],
  assertions: [],
  limitations: [
    'All assets are our own testnet Stellar Asset Contracts (TST* codes); no real USDC, USTRY or XLM is involved. Prices are testnet observations published by our own publisher accounts.',
    'The "baseline" pool is our own lending-pool contract deployed with the operator account as guard, so it has no oracle or LTV checks. It is not a third-party protocol.',
    'The USTRY inflation numbers are taken from the public YieldBlox/Blend incident trace and replayed on testnet; they are not live market prices.',
    'Latency is measured from testnet submission to the first getTransaction response that reports a ledger, using the SDK polling loop. Polling granularity adds a few seconds and is not a low-latency benchmark.',
    'The oracle registry in this run is a simple on-chain registry written by our publisher keys. It is not Reflector and does not reproduce the incident oracle implementation.',
    'RPC getTransaction history on testnet is pruned; this evidence is meant to be verified while the transactions are still retained (the verifier reports NOT_FOUND rather than pretending success).',
  ],
};

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function fail(msg) {
  throw new Error(msg);
}

function jsonSafe(value) {
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === 'object') {
    if (typeof value.toString === 'function' && value.constructor && value.constructor.name === 'Address') {
      return value.toString();
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = jsonSafe(v);
    return out;
  }
  return value;
}

function assert(condition, message) {
  evidence.assertions.push({ assertion: message, passed: Boolean(condition) });
  if (!condition) {
    evidence.failures = evidence.failures || [];
    evidence.failures.push(message);
    throw new Error(`ASSERTION FAILED: ${message}`);
  }
}

function expect(label, expected, actual) {
  const passed = JSON.stringify(jsonSafe(expected)) === JSON.stringify(jsonSafe(actual));
  evidence.expected_vs_actual.push({
    label,
    expected: jsonSafe(expected),
    actual: jsonSafe(actual),
    passed,
  });
  if (!passed) {
    evidence.failures = evidence.failures || [];
    evidence.failures.push(`${label}: expected ${JSON.stringify(jsonSafe(expected))}, got ${JSON.stringify(jsonSafe(actual))}`);
  }
  return passed;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

function loadOrCreateKeys() {
  fs.mkdirSync(KEY_DIR, { recursive: true });
  if (fs.existsSync(KEY_PATH)) {
    const doc = JSON.parse(fs.readFileSync(KEY_PATH, 'utf8'));
    const keys = {};
    for (const [name, secret] of Object.entries(doc.keys)) keys[name] = Keypair.fromSecret(secret);
    return keys;
  }
  const names = [
    'admin',
    'operator',
    'user',
    'lp',
    'attacker',
    'liquidator',
    'publisher1',
    'publisher2',
    'publisher3',
  ];
  const keys = {};
  const secrets = {};
  for (const name of names) {
    const kp = Keypair.random();
    keys[name] = kp;
    secrets[name] = kp.secret();
  }
  fs.writeFileSync(KEY_PATH, JSON.stringify({ note: 'testnet-only keys, gitignored', keys: secrets }, null, 2));
  console.log(`created ${KEY_PATH}`);
  return keys;
}

async function accountExists(pk) {
  try {
    await server.getAccount(pk);
    return true;
  } catch (err) {
    return false;
  }
}

async function fundAccount(name, kp) {
  const pk = kp.publicKey();
  if (await accountExists(pk)) {
    console.log(`account ${name} already funded: ${pk}`);
    return null;
  }
  console.log(`funding ${name} (${pk}) via friendbot ...`);
  let lastErr = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(pk)}`);
      const text = await res.text();
      if (!res.ok && !/already funded|createAccountAlreadyExist/i.test(text)) {
        throw new Error(`friendbot ${res.status}: ${text.slice(0, 300)}`);
      }
      for (let i = 0; i < 30; i++) {
        if (await accountExists(pk)) {
          console.log(`account ${name} funded`);
          return { friendbot_response: text.slice(0, 500) };
        }
        await sleep(1000);
      }
      throw new Error('account did not appear within 30 s');
    } catch (err) {
      lastErr = err;
      console.log(`funding attempt ${attempt} failed: ${err.message}`);
      await sleep(2000 * attempt);
    }
  }
  throw new Error(`could not fund ${name}: ${lastErr && lastErr.message}`);
}

// ---------------------------------------------------------------------------
// Transaction execution and measurement
// ---------------------------------------------------------------------------

function clientOptions(kp, extra = {}) {
  return {
    rpcUrl: RPC_URL,
    networkPassphrase: PASSPHRASE,
    publicKey: kp.publicKey(),
    timeoutInSeconds: 60,
    // Simulate explicitly in execute() so transactions whose resource fee is
    // above the uint32 transaction fee field can be sent through a fee bump.
    simulate: false,
    ...contract.basicNodeSigner(kp, PASSPHRASE),
    ...extra,
  };
}

function extractContractError(err) {
  const msg = String(err && (err.message || err));
  const contract = msg.match(/Error\(Contract, #(\d+)\)/);
  if (contract) return { kind: 'contract', code: Number(contract[1]), message: msg.slice(0, 800) };
  const auth = msg.match(/Error\(Auth, [^)]+\)/);
  if (auth) return { kind: 'auth', code: null, message: msg.slice(0, 800) };
  if (/Account not found|account not found/i.test(msg)) return { kind: 'account_not_found', code: null, message: msg.slice(0, 800) };
  return { kind: 'other', code: null, message: msg.slice(0, 800) };
}

function assembleSorobanTransaction(raw, sim) {
  const envelope = raw.toEnvelope();
  envelope.value.tx.ext = xdr.TransactionExt.sorobanData(sim.transactionData.build());
  const op = envelope.value.tx.operations[0];
  if (op && op.body.type === 'invokeHostFunction' && op.body.invokeHostFunctionOp.auth.length === 0) {
    op.body.invokeHostFunctionOp.auth = sim.result.auth;
  }
  return TransactionBuilder.fromXdr(envelope.toXDR('base64'), PASSPHRASE);
}

function transactionDataResources(sim) {
  try {
    const data = sim.transactionData.build();
    const r = data.resources();
    return {
      instructions: r.instructions().toString(),
      disk_read_bytes: r.diskReadBytes().toString(),
      write_bytes: r.writeBytes().toString(),
      resource_fee_stroops: data.resourceFee().toString(),
    };
  } catch {
    return null;
  }
}

function keypairForPublicKey(publicKey) {
  for (const kp of Object.values(keys)) {
    if (kp.publicKey() === publicKey) return kp;
  }
  throw new Error(`no local signing key for transaction source ${publicKey}`);
}

async function sendFeeBumpedTransaction(label, phase, assembled, sim, extra, t0, cost) {
  assembled.built = assembleSorobanTransaction(assembled.built, sim);
  assembled.signed = TransactionBuilder.fromXdr(
    assembled.built.toEnvelope().toXDR('base64'),
    PASSPHRASE,
  );
  assembled.signed.sign(keypairForPublicKey(assembled.options.publicKey));
  const resourceFee = BigInt(sim.minResourceFee || 0);
  const totalFee = BigInt(BASE_FEE) * 2n + resourceFee;
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    keys.admin.publicKey(),
    BASE_FEE,
    assembled.signed,
    PASSPHRASE,
  );
  feeBump.sign(keys.admin);

  const submittedAt = Date.now();
  const submit = await server.sendTransaction(feeBump);
  if (submit.status !== 'PENDING') {
    throw new Error(`${label}: fee-bump send returned ${JSON.stringify(submit)}`);
  }
  const tx = await server.pollTransaction(submit.hash, { attempts: 30 });
  const confirmedAt = Date.now();
  let charged = null;
  try {
    charged = rpc.inspectChargedFees(tx);
  } catch (err) {
    charged = { error: err.message };
  }
  const record = {
    label,
    phase,
    outcome: tx.status === rpc.Api.GetTransactionStatus.SUCCESS ? 'success' : 'failed',
    tx_hash: submit.hash,
    ledger: tx.ledger,
    created_at: tx.createdAt,
    status: tx.status,
    fee_bumped: true,
    fee_bump_source: keys.admin.publicKey(),
    fee_bump_total_fee_stroops: totalFee.toString(),
    simulation: {
      cpu_insns: cost ? String(cost.cpuInsns) : null,
      mem_bytes: cost ? String(cost.memBytes) : null,
      min_resource_fee_stroops: String(sim.minResourceFee),
      simulation_wall_ms: Date.now() - t0,
      transaction_data_resources: transactionDataResources(sim),
    },
    charged_fees: charged,
    latency: {
      simulation_wall_ms: Date.now() - t0,
      submit_to_confirmation_wall_ms: confirmedAt - submittedAt,
      sign_and_send_wall_ms: null,
      note:
        'Fee-bumped Soroban transaction. The RPC simulation was run before signing; confirmation is detected by the SDK polling loop.',
    },
    ...jsonSafe(extra),
  };
  evidence.transactions.push(record);
  assert(tx.status === rpc.Api.GetTransactionStatus.SUCCESS, `${label} succeeded`);
  return {
    sent: {
      getTransactionResponse: tx,
      sendTransactionResponse: { hash: submit.hash },
    },
    record,
    result: (() => {
      try {
        const r = assembled.result;
        if (r && typeof r.isOk === 'function') return r.isOk() ? r.unwrap() : r;
        return r;
      } catch {
        return null;
      }
    })(),
  };
}

async function execute(label, phase, assembledPromise, extra = {}) {
  const t0 = Date.now();
  let assembled = null;
  let simFailure = null;
  try {
    assembled = await assembledPromise;
    assembled.built = assembled.raw.build();
    assembled.simulation = await server.simulateTransaction(assembled.built);
    if (typeof assembled.simulation.error === 'string') simFailure = new Error(assembled.simulation.error);
  } catch (err) {
    simFailure = err;
  }
  if (simFailure) {
    const error = extractContractError(simFailure);
    evidence.transactions.push({
      label,
      phase,
      outcome: 'simulation_failed',
      error,
      submitted: false,
      note: 'No transaction was submitted; the contract/host rejected the invocation during simulation.',
      ...jsonSafe(extra),
    });
    throw Object.assign(new Error(`${label}: simulation failed (${error.kind}${error.code != null ? ' #' + error.code : ''})`), {
      simulationError: error,
    });
  }

  const simulationMs = Date.now() - t0;
  const sim = assembled.simulation;
  const cost = sim.cost || null;
  const totalFee = BigInt(BASE_FEE) + BigInt(sim.minResourceFee || 0);

  if (totalFee > MAX_TRANSACTION_FEE_STROOPS) {
    try {
      return await sendFeeBumpedTransaction(label, phase, assembled, sim, extra, t0, cost);
    } catch (err) {
      evidence.transactions.push({
        label,
        phase,
        outcome: 'send_failed',
        error: extractContractError(err),
        fee_bumped: true,
        simulation: {
          cpu_insns: cost ? String(cost.cpuInsns) : null,
          mem_bytes: cost ? String(cost.memBytes) : null,
          min_resource_fee_stroops: String(sim.minResourceFee),
          simulation_wall_ms: simulationMs,
          transaction_data_resources: transactionDataResources(sim),
        },
        ...jsonSafe(extra),
      });
      throw err;
    }
  }

  assembled.built = rpc.assembleTransaction(assembled.built, sim).build();

  let submittedAt = null;
  let confirmedAt = null;
  let sent;
  try {
    sent = await assembled.signAndSend({
      // force: an uploadContractWasm has no auth entries and no write
      // footprint, so the SDK would otherwise classify it as a "read call".
      force: true,
      watcher: {
        onSubmitted: () => {
          submittedAt = Date.now();
        },
        onProgress: (resp) => {
          if (resp.status !== rpc.Api.GetTransactionStatus.NOT_FOUND && confirmedAt === null) {
            confirmedAt = Date.now();
          }
        },
      },
    });
  } catch (err) {
    evidence.transactions.push({
      label,
      phase,
      outcome: 'send_failed',
      error: extractContractError(err),
      simulation: {
        cpu_insns: cost ? String(cost.cpuInsns) : null,
        mem_bytes: cost ? String(cost.memBytes) : null,
        min_resource_fee_stroops: String(sim.minResourceFee),
        simulation_wall_ms: simulationMs,
      },
      ...jsonSafe(extra),
    });
    throw err;
  }

  const tx = sent.getTransactionResponse;
  const hash = sent.sendTransactionResponse.hash;
  let charged = null;
  try {
    charged = rpc.inspectChargedFees(tx);
  } catch (err) {
    charged = { error: err.message };
  }
  const record = {
    label,
    phase,
    outcome: tx.status === rpc.Api.GetTransactionStatus.SUCCESS ? 'success' : 'failed',
    tx_hash: hash,
    ledger: tx.ledger,
    created_at: tx.createdAt,
    status: tx.status,
    simulation: {
      cpu_insns: cost ? String(cost.cpuInsns) : null,
      mem_bytes: cost ? String(cost.memBytes) : null,
      min_resource_fee_stroops: String(sim.minResourceFee),
      simulation_wall_ms: simulationMs,
      transaction_data_resources: (() => {
        try {
          const data = sim.transactionData.build();
          const r = data.resources();
          return {
            instructions: r.instructions().toString(),
            disk_read_bytes: r.diskReadBytes().toString(),
            write_bytes: r.writeBytes().toString(),
            resource_fee_stroops: data.resourceFee().toString(),
          };
        } catch {
          return null;
        }
      })(),
    },
    charged_fees: charged,
    latency: {
      simulation_wall_ms: simulationMs,
      submit_to_confirmation_wall_ms: submittedAt && confirmedAt ? confirmedAt - submittedAt : null,
      sign_and_send_wall_ms: Date.now() - t0 - simulationMs,
      note:
        'Wall-clock measured on this machine against testnet. Confirmation is detected by the SDK polling loop, so it includes polling granularity; it is not a validator-side execution time.',
    },
    ...jsonSafe(extra),
  };
  evidence.transactions.push(record);
  // Contract functions that return Result<T, Error> are decoded by the SDK
  // into a Result wrapper (with isOk()/unwrap()); plain return types such as
  // Decision come back as the native value. Unwrap so callers always see the
  // native return value; on Err keep the wrapper (and its error payload).
  return {
    sent,
    record,
    result: (() => {
      try {
        const r = sent.result;
        if (r && typeof r.isOk === 'function') return r.isOk() ? r.unwrap() : r;
        return r;
      } catch {
        return null;
      }
    })(),
  };
}

// Runs a call that is expected NOT to take effect, and accepts any of the
// three ways a rejection can manifest on testnet:
//   - simulation failure (contract error / auth error)          -> not submitted
//   - signAndSend throws (rejected at submission)               -> recorded as send_failed
//   - transaction lands with status FAILED                      -> recorded and treated as rejected
// A SUCCESS outcome is a hard failure.
async function expectRejected(label, phase, assembledPromise, opts = {}) {
  const description = opts.expected || 'rejected';
  let res;
  try {
    res = await execute(label, phase, assembledPromise, { expected: description });
  } catch (err) {
    const e = err.simulationError || extractContractError(err);
    if (opts.kind && e.kind !== opts.kind) {
      assert(false, `${label}: expected a ${opts.kind} rejection, got ${JSON.stringify(e)}`);
    }
    if (opts.code != null && e.code !== opts.code) {
      assert(false, `${label}: expected contract error #${opts.code}, got ${JSON.stringify(e)}`);
    }
    evidence.phases[label] = {
      submitted: false,
      expected: description,
      actual: { stage: err.simulationError ? 'simulation' : 'submit', ...e },
    };
    return { rejected: true, record: null, error: e };
  }
  if (res.record && res.record.outcome === 'failed') {
    evidence.phases[label] = {
      submitted: true,
      expected: description,
      actual: { stage: 'on_chain_failed', status: res.record.status, tx_hash: res.record.tx_hash, ledger: res.record.ledger },
    };
    return { rejected: true, record: res.record, error: null };
  }
  assert(false, `${label} unexpectedly succeeded (tx ${res.record && res.record.tx_hash})`);
  return { rejected: false, record: res.record, error: null };
}

// Read-only call (simulation only, no ledger transaction).
async function read(contractId, method, args = {}) {
  const { result } = await server.queryContract(contractId, method, args, PASSPHRASE);
  return result;
}

// Accounts that hold a trustline for each test asset. A Stellar Asset
// Contract `balance(id)` call for an account without a trustline fails with
// contract error #13, so balance snapshots only cover actual holders plus the
// two pool contracts (contract addresses hold SAC balances without trustlines).
const ASSET_HOLDERS = {
  xlm: ['user', 'attacker', 'liquidator', 'lp'],
  usdc: ['lp', 'attacker', 'liquidator', 'user'],
  ustry: ['attacker', 'lp'],
};

async function readBalances(contracts, accounts, label) {
  const out = { label, at_utc: new Date().toISOString(), balances: {} };
  for (const [assetName, info] of Object.entries(contracts.assets)) {
    out.balances[assetName] = {};
    for (const accountName of ASSET_HOLDERS[assetName]) {
      const kp = accounts[accountName];
      out.balances[assetName][accountName] = String(
        await read(info.sac, 'balance', { id: kp.publicKey() })
      );
    }
    out.balances[assetName].pool_protected = String(await read(info.sac, 'balance', { id: contracts.pool_protected }));
    out.balances[assetName].pool_baseline = String(await read(info.sac, 'balance', { id: contracts.pool_baseline }));
  }
  evidence.balances[label] = out;
  return out;
}

function delta(before, after, asset, holder) {
  return (BigInt(after.balances[asset][holder]) - BigInt(before.balances[asset][holder])).toString();
}

// ---------------------------------------------------------------------------
// Deployment
// ---------------------------------------------------------------------------

async function preflightUploadFee(op, name, wasmBytes) {
  const account = await server.getAccount(keys.admin.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (sim.error) throw new Error(`upload_wasm_${name}: preflight simulation failed: ${sim.error}`);

  const resourceFee = BigInt(sim.minResourceFee || 0);
  const totalFee = BigInt(BASE_FEE) + resourceFee;
  return { tx, sim, resourceFee, totalFee, wasmBytes };
}

async function sendFeeBumpedUpload(name, preflight, extra) {
  const { tx: baseTx, sim } = preflight;
  const env = baseTx.toEnvelope();
  env.value.tx.ext = xdr.TransactionExt.sorobanData(sim.transactionData.build());

  const innerTx = TransactionBuilder.fromXdr(env.toXDR('base64'), PASSPHRASE);
  innerTx.sign(keys.admin);
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    keys.admin.publicKey(),
    BASE_FEE,
    innerTx,
    PASSPHRASE,
  );
  feeBump.sign(keys.admin);

  const submittedAt = Date.now();
  const submit = await server.sendTransaction(feeBump);
  if (submit.status !== 'PENDING') {
    throw new Error(`upload_wasm_${name}: fee-bump send returned ${JSON.stringify(submit)}`);
  }
  const tx = await server.pollTransaction(submit.hash, { attempts: 30 });
  const confirmedAt = Date.now();
  let charged = null;
  try {
    charged = rpc.inspectChargedFees(tx);
  } catch (err) {
    charged = { error: err.message };
  }
  const record = {
    label: `upload_wasm_${name}`,
    phase: 'deploy',
    outcome: tx.status === rpc.Api.GetTransactionStatus.SUCCESS ? 'success' : 'failed',
    tx_hash: submit.hash,
    ledger: tx.ledger,
    created_at: tx.createdAt,
    status: tx.status,
    fee_bumped: true,
    fee_bump_source: keys.admin.publicKey(),
    fee_bump_total_fee_stroops: preflight.totalFee.toString(),
    simulation: {
      cpu_insns: sim.cost ? String(sim.cost.cpuInsns) : null,
      mem_bytes: sim.cost ? String(sim.cost.memBytes) : null,
      min_resource_fee_stroops: String(sim.minResourceFee),
      simulation_wall_ms: null,
      transaction_data_resources: (() => {
        try {
          const data = sim.transactionData.build();
          const r = data.resources();
          return {
            instructions: r.instructions().toString(),
            disk_read_bytes: r.diskReadBytes().toString(),
            write_bytes: r.writeBytes().toString(),
            resource_fee_stroops: data.resourceFee().toString(),
          };
        } catch {
          return null;
        }
      })(),
    },
    charged_fees: charged,
    latency: {
      simulation_wall_ms: null,
      submit_to_confirmation_wall_ms: confirmedAt - submittedAt,
      sign_and_send_wall_ms: null,
      note:
        'Fee-bumped upload. The RPC simulation was run before signing; confirmation is detected by the SDK polling loop.',
    },
    ...jsonSafe(extra),
  };
  evidence.transactions.push(record);
  return { sent: { getTransactionResponse: tx }, record };
}

async function uploadWasm(name, file) {
  const wasm = fs.readFileSync(file);
  const sha256 = crypto.createHash('sha256').update(wasm).digest('hex');
  const op = Operation.uploadContractWasm({ wasm });
  const preflight = await preflightUploadFee(op, name, wasm.length);
  const extra = { wasm_file: path.relative(ROOT, file), local_sha256: sha256 };
  let sent;
  let record;
  if (preflight.totalFee > MAX_TRANSACTION_FEE_STROOPS) {
    ({ sent, record } = await sendFeeBumpedUpload(name, preflight, extra));
  } else {
    const assembled = contract.AssembledTransaction.buildWithOp(op, clientOptions(keys.admin));
    ({ sent, record } = await execute(`upload_wasm_${name}`, 'deploy', assembled, extra));
  }
  const native = scValToNative(sent.getTransactionResponse.returnValue);
  const returnedHash = Buffer.from(native).toString('hex');
  expect(`upload ${name} returns the local sha256`, sha256, returnedHash);
  const info = { file: path.relative(ROOT, file), size_bytes: wasm.length, sha256, upload_tx_hash: record.tx_hash, returned_hash: returnedHash };
  evidence.wasm_artifacts[name] = info;
  return info;
}

function randomSalt() {
  return crypto.randomBytes(32);
}

async function deployContract(name, wasmHash, constructorArgs = []) {
  const op = Operation.createCustomContract({
    address: new Address(keys.admin.publicKey()),
    wasmHash: Buffer.from(wasmHash, 'hex'),
    salt: randomSalt(),
    constructorArgs,
  });
  const assembled = contract.AssembledTransaction.buildWithOp(op, clientOptions(keys.admin));
  const { sent, record } = await execute(`deploy_${name}`, 'deploy', assembled, { wasm_hash: wasmHash });
  const contractId = Address.fromScVal(sent.getTransactionResponse.returnValue).toString();
  evidence.contracts[name] = { contract_id: contractId, deploy_tx_hash: record.tx_hash, wasm_sha256: wasmHash };
  return contractId;
}

async function deploySac(assetName, code) {
  const asset = new Asset(code, keys.admin.publicKey());
  const op = Operation.createStellarAssetContract({ asset });
  const assembled = contract.AssembledTransaction.buildWithOp(op, clientOptions(keys.admin));
  const { sent, record } = await execute(`deploy_sac_${assetName}`, 'deploy', assembled, {
    asset_code: code,
    issuer: keys.admin.publicKey(),
  });
  const contractId = Address.fromScVal(sent.getTransactionResponse.returnValue).toString();
  evidence.contracts.assets = evidence.contracts.assets || {};
  evidence.contracts.assets[assetName] = {
    asset_code: code,
    issuer: keys.admin.publicKey(),
    canonical_asset: `${code}:${keys.admin.publicKey()}`,
    sac: contractId,
    deploy_tx_hash: record.tx_hash,
  };
  return contractId;
}

// Classic changeTrust operation: a Stellar Asset Contract only lets an
// ACCOUNT hold the asset if the account has a trustline for the underlying
// classic asset (contract addresses hold SAC balances without trustlines).
async function addTrustline(assetName, assetCode, accountName, kp) {
  const asset = new Asset(assetCode, keys.admin.publicKey());
  const account = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset, limit: '922337203685.4775807' }))
    .setTimeout(60)
    .build();
  tx.sign(kp);
  const t0 = Date.now();
  const submit = await server.sendTransaction(tx);
  if (submit.status !== 'PENDING') {
    throw new Error(`trustline ${assetName} for ${accountName}: send returned ${JSON.stringify(submit)}`);
  }
  const submittedAt = Date.now();
  const got = await server.pollTransaction(submit.hash, { attempts: 30 });
  const confirmedAt = Date.now();
  const record = {
    label: `trustline_${assetName}_${accountName}`,
    phase: 'setup',
    kind: 'classic_change_trust',
    outcome: got.status === rpc.Api.GetTransactionStatus.SUCCESS ? 'success' : 'failed',
    tx_hash: submit.hash,
    ledger: got.ledger,
    created_at: got.createdAt,
    status: got.status,
    latency: {
      submit_to_confirmation_wall_ms: confirmedAt - submittedAt,
      total_wall_ms: confirmedAt - t0,
      note: 'Wall-clock measured on this machine against testnet using SDK polling; includes polling granularity.',
    },
    asset: `${assetCode}:${keys.admin.publicKey()}`,
    account: accountName,
  };
  evidence.transactions.push(record);
  assert(got.status === rpc.Api.GetTransactionStatus.SUCCESS, `trustline ${assetName} for ${accountName} succeeded`);
  return record;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

let keys;
const clients = {};

async function main() {
  console.log(`Stellar testnet E2E against ${RPC_URL}`);
  const health = await server.getHealth();
  evidence.network.health = health;

  keys = loadOrCreateKeys();
  for (const [name, kp] of Object.entries(keys)) {
    evidence.accounts[name] = { public_key: kp.publicKey() };
  }
  // Fund first, then record balances.
  for (const [name, kp] of Object.entries(keys)) {
    const funding = await fundAccount(name, kp);
    if (funding) evidence.accounts[name].friendbot = funding;
  }
  for (const [name, kp] of Object.entries(keys)) {
    const account = await server.getAccount(kp.publicKey());
    evidence.accounts[name].starting_native_balance_stroops = account.balance;
  }

  // ---- uploads and deploys ------------------------------------------------
  const registryWasm = await uploadWasm('oracle_registry', path.join(WASM_DIR, 'oracle_registry.wasm'));
  const poolWasm = await uploadWasm('lending_pool', path.join(WASM_DIR, 'lending_pool.wasm'));
  const firewallWasm = await uploadWasm('oracle_firewall', path.join(WASM_DIR, 'oracle_firewall.wasm'));

  const registryId = await deployContract('registry', registryWasm.sha256);
  const firewallId = await deployContract('firewall', firewallWasm.sha256);
  const protectedPoolId = await deployContract('pool_protected', poolWasm.sha256);
  const baselinePoolId = await deployContract('pool_baseline', poolWasm.sha256);

  const suffix = Date.now().toString(36).slice(-4).toUpperCase();
  const xlmSac = await deploySac('xlm', `X${suffix}XLM`.slice(0, 12));
  const usdcSac = await deploySac('usdc', `U${suffix}USDC`.slice(0, 12));
  const ustrySac = await deploySac('ustry', `S${suffix}USTRY`.slice(0, 12));

  // Trustlines so testnet ACCOUNTS can hold our three test assets (SAC mint
  // to an account requires a classic trustline; contract addresses do not).
  const assetCode = (name) => evidence.contracts.assets[name].asset_code;
  for (const [assetName, names] of Object.entries(ASSET_HOLDERS)) {
    for (const name of names) {
      await addTrustline(assetName, assetCode(assetName), name, keys[name]);
      console.log(`trustline ${assetName} -> ${name}`);
    }
  }

  evidence.contracts.network = { rpc_url: RPC_URL, passphrase: PASSPHRASE };

  // Contract clients (spec from the local wasm we just uploaded).
  clients.registry = await contract.Client.fromWasm(fs.readFileSync(path.join(WASM_DIR, 'oracle_registry.wasm')), {
    ...clientOptions(keys.admin),
    contractId: registryId,
  });
  clients.firewall = await contract.Client.fromWasm(fs.readFileSync(path.join(WASM_DIR, 'oracle_firewall.wasm')), {
    ...clientOptions(keys.admin),
    contractId: firewallId,
  });
  clients.pool = await contract.Client.fromWasm(fs.readFileSync(path.join(WASM_DIR, 'lending_pool.wasm')), {
    ...clientOptions(keys.admin),
    contractId: protectedPoolId,
  });
  clients.baseline = await contract.Client.fromWasm(fs.readFileSync(path.join(WASM_DIR, 'lending_pool.wasm')), {
    ...clientOptions(keys.admin),
    contractId: baselinePoolId,
  });
  clients.xlm = await contract.Client.from({
    ...clientOptions(keys.admin),
    contractId: xlmSac,
  });
  clients.usdc = await contract.Client.from({
    ...clientOptions(keys.admin),
    contractId: usdcSac,
  });
  clients.ustry = await contract.Client.from({
    ...clientOptions(keys.admin),
    contractId: ustrySac,
  });

  // Helper to rebind a client to another source key.
  const as = (base, kp, contractId) =>
    new contract.Client(base.spec, { ...clientOptions(kp), contractId });

  const registryAs = (kp) => as(clients.registry, kp, registryId);
  const firewallAs = (kp) => as(clients.firewall, kp, firewallId);
  const poolAs = (kp) => as(clients.pool, kp, protectedPoolId);
  const baselineAs = (kp) => as(clients.baseline, kp, baselinePoolId);

  // ---- initialize contracts ----------------------------------------------
  await execute('registry_initialize', 'setup', clients.registry.initialize({ admin: keys.admin.publicKey() }), { contract: registryId });
  for (let i = 0; i < 3; i++) {
    const publisher = keys[`publisher${i + 1}`];
    await execute(
      `registry_register_source_${i + 1}`,
      'setup',
      registryAs(keys.admin).register_source({ source_id: i + 1, publisher: publisher.publicKey() }),
      { source_id: i + 1, publisher: publisher.publicKey() }
    );
  }
  await execute('firewall_initialize', 'setup', clients.firewall.initialize({ admin: keys.admin.publicKey(), oracle: registryId }), { contract: firewallId });
  await execute('protected_pool_initialize', 'setup', clients.pool.initialize({ admin: keys.admin.publicKey(), guard: firewallId }), { guard: firewallId });
  await execute('baseline_pool_initialize', 'setup', clients.baseline.initialize({ admin: keys.admin.publicKey(), guard: keys.operator.publicKey() }), { guard: keys.operator.publicKey() });

  const collateralPolicy = {
    collateral_enabled: true,
    borrow_enabled: false,
    min_sources: 3,
    max_staleness_secs: MAX_STALENESS_SECS,
    max_spread_bps: 500,
    max_deviation_bps: 500,
    min_liquidity_depth_e7: MIN_DEPTH,
    max_price_change_bps: 2500,
    asset_decimals: 7,
    max_ltv_bps: 7000,
    liquidation_threshold_bps: 8000,
    liquidation_bonus_bps: 500,
    max_total_debt_e7: 0n,
  };
  const borrowPolicy = {
    ...collateralPolicy,
    collateral_enabled: false,
    borrow_enabled: true,
    max_ltv_bps: 0,
    liquidation_threshold_bps: 0,
    liquidation_bonus_bps: 0,
    max_total_debt_e7: DEBT_CAP,
  };
  for (const [name, sac] of [['xlm', xlmSac], ['ustry', ustrySac]]) {
    await execute(`firewall_set_policy_${name}`, 'setup', clients.firewall.set_policy({ asset: sac, policy: collateralPolicy }), { asset: name });
  }
  await execute('firewall_set_policy_usdc', 'setup', clients.firewall.set_policy({ asset: usdcSac, policy: borrowPolicy }), { asset: 'usdc' });

  // ---- mint test assets ---------------------------------------------------
  const mint = async (assetName, client, to, amount, label) => {
    await execute(`mint_${assetName}_${label}`, 'setup', client.mint({ to, amount }), { asset: assetName, to, amount: amount.toString() });
  };
  await mint('xlm', clients.xlm, keys.user.publicKey(), 10_000n * ONE, 'user');
  await mint('xlm', clients.xlm, keys.attacker.publicKey(), 10_000n * ONE, 'attacker');
  await mint('xlm', clients.xlm, keys.liquidator.publicKey(), 10_000n * ONE, 'liquidator');
  await mint('xlm', clients.xlm, keys.lp.publicKey(), 1_000_000n * ONE, 'lp');
  await mint('usdc', clients.usdc, keys.lp.publicKey(), 1_000_000n * ONE, 'lp');
  await mint('usdc', clients.usdc, keys.attacker.publicKey(), 200_000n * ONE, 'attacker');
  await mint('usdc', clients.usdc, keys.liquidator.publicKey(), 200_000n * ONE, 'liquidator');
  await mint('usdc', clients.usdc, keys.user.publicKey(), 10_000n * ONE, 'user');
  await mint('ustry', clients.ustry, keys.attacker.publicKey(), 200_000n * ONE, 'attacker');
  await mint('ustry', clients.ustry, keys.lp.publicKey(), 100_000n * ONE, 'lp');

  // ---- seed liquidity -----------------------------------------------------
  await execute('protected_add_liquidity_usdc', 'setup', poolAs(keys.lp).add_liquidity({ provider: keys.lp.publicKey(), asset: usdcSac, amount: 300_000n * ONE }), {});
  await execute('protected_add_liquidity_xlm', 'setup', poolAs(keys.lp).add_liquidity({ provider: keys.lp.publicKey(), asset: xlmSac, amount: 200_000n * ONE }), {});
  await execute('baseline_add_liquidity_usdc', 'setup', baselineAs(keys.lp).add_liquidity({ provider: keys.lp.publicKey(), asset: usdcSac, amount: 200_000n * ONE }), {});
  await execute('baseline_add_liquidity_xlm', 'setup', baselineAs(keys.lp).add_liquidity({ provider: keys.lp.publicKey(), asset: xlmSac, amount: 200_000n * ONE }), {});

  const beforeAll = await readBalances(
    { assets: evidence.contracts.assets, pool_protected: protectedPoolId, pool_baseline: baselinePoolId },
    keys,
    'after_setup'
  );

  // ---- publish honest observations ---------------------------------------
  const publish = async (assetName, price, ts, label) => {
    const asset = evidence.contracts.assets[assetName].sac;
    for (let i = 0; i < 3; i++) {
      const publisher = keys[`publisher${i + 1}`];
      await execute(
        `publish_${assetName}_${label}_source_${i + 1}`,
        'oracle',
        registryAs(publisher).publish({
          publisher: publisher.publicKey(),
          source_id: i + 1,
          asset,
          price,
          decimals: 7,
          timestamp: ts,
          liquidity_depth_e7: DEPTH,
        }),
        { asset: assetName, source_id: i + 1, price: price.toString(), timestamp: ts.toString() }
      );
    }
  };

  // Use a timestamp slightly before the *current* latest ledger close so it is
  // never in the future when the transaction lands, yet always fresh relative
  // to the ledger clock even though this run takes several minutes.
  const obsTs = async (offset = 5n) => {
    const l = await server.getLatestLedger();
    return BigInt(l.closeTime) - offset;
  };

  let ts = await obsTs();
  await publish('xlm', XLM_PRICE, ts, 'honest');
  await publish('usdc', USDC_PRICE, ts, 'honest');
  await publish('ustry', USTRY_HONEST, ts, 'honest');

  const syncResult = await execute('sync_xlm_honest', 'oracle', clients.firewall.sync_price({ asset: xlmSac }), { asset: 'xlm', price: XLM_PRICE.toString() });
  expect('honest XLM sync median', XLM_PRICE.toString(), String(syncResult.result.price_e7));
  const syncU = await execute('sync_ustry_honest', 'oracle', clients.firewall.sync_price({ asset: ustrySac }), { asset: 'ustry', price: USTRY_HONEST.toString() });
  expect('honest USTRY sync median', USTRY_HONEST.toString(), String(syncU.result.price_e7));

  // ---- protected legitimate flow -----------------------------------------
  await execute('user_deposit_1000_xlm', 'protected_legit', firewallAs(keys.user).deposit({ user: keys.user.publicKey(), pool: protectedPoolId, asset: xlmSac, amount: 1_000n * ONE }), {});
  const legitBorrow = 60n * ONE;
  const legit = await execute(
    'user_borrow_60_usdc_at_60pct_capacity',
    'protected_legit',
    firewallAs(keys.user).borrow({ user: keys.user.publicKey(), pool: protectedPoolId, collateral_asset: xlmSac, borrow_asset: usdcSac, collateral_amount: 0n, borrow_amount: legitBorrow }),
    {}
  );
  expect('legit protected borrow accepted', true, Boolean(legit.result && legit.result.accepted));
  expect('legit protected borrow debt value', legitBorrow.toString(), String(legit.result.debt_value_e7));
  const afterLegitBorrow = await readBalances({ assets: evidence.contracts.assets, pool_protected: protectedPoolId, pool_baseline: baselinePoolId }, keys, 'after_legit_borrow');
  expect('protected pool USDC decreased by borrow', legitBorrow.toString(), (BigInt(beforeAll.balances.usdc.pool_protected) - BigInt(afterLegitBorrow.balances.usdc.pool_protected)).toString());
  expect('user USDC increased by borrow', legitBorrow.toString(), delta(beforeAll, afterLegitBorrow, 'usdc', 'user'));

  const wd = await execute('user_withdraw_100_xlm', 'protected_legit', firewallAs(keys.user).withdraw({ user: keys.user.publicKey(), pool: protectedPoolId, collateral_asset: xlmSac, amount: 100n * ONE }), {});
  expect('withdraw with debt accepted', true, Boolean(wd.result && wd.result.accepted));
  await execute('user_repay_60_usdc', 'protected_legit', poolAs(keys.user).repay({ user: keys.user.publicKey(), borrow_asset: usdcSac, amount: legitBorrow }), {});
  await execute('user_withdraw_remaining_900_xlm', 'protected_legit', firewallAs(keys.user).withdraw({ user: keys.user.publicKey(), pool: protectedPoolId, collateral_asset: xlmSac, amount: 900n * ONE }), {});
  const afterLegit = await readBalances({ assets: evidence.contracts.assets, pool_protected: protectedPoolId, pool_baseline: baselinePoolId }, keys, 'after_legit_flow');
  expect('user XLM restored after legit flow', '0', delta(beforeAll, afterLegit, 'xlm', 'user'));
  expect('user USDC restored after legit flow', '0', delta(beforeAll, afterLegit, 'usdc', 'user'));

  // ---- incident replay: protected attack ---------------------------------
  await execute('attacker_deposit_100000_ustry_protected', 'protected_attack', firewallAs(keys.attacker).deposit({ user: keys.attacker.publicKey(), pool: protectedPoolId, asset: ustrySac, amount: 100_000n * ONE }), {});
  const attackBorrow = 150_000n * ONE;
  const protectedAttack = await execute(
    'attacker_borrow_150000_usdc_with_inflated_ustry_protected',
    'protected_attack',
    firewallAs(keys.attacker).borrow_checked({ user: keys.attacker.publicKey(), pool: protectedPoolId, collateral_asset: ustrySac, borrow_asset: usdcSac, collateral_amount: 0n, borrow_amount: attackBorrow }),
    { note: 'USTRY is still at the honest price here; this first call initializes the attack baseline and should be rejected for exceeding LTV.' }
  );
  expect('protected attack (honest price) rejected', false, Boolean(protectedAttack.result && protectedAttack.result.accepted));

  // Now publish the incident's inflated USTRY price from all three sources.
  // Also refresh the (unchanged) USDC observations so the testnet run is not
  // sensitive to how long the preceding steps took against the 300 s window.
  ts = await obsTs();
  await publish('ustry', USTRY_INFLATED, ts, 'inflated');
  await publish('usdc', USDC_PRICE, ts, 'refresh_at_inflated');
  const protectedInflated = await execute(
    'attacker_borrow_150000_usdc_after_inflated_ustry_protected',
    'protected_attack',
    firewallAs(keys.attacker).borrow_checked({ user: keys.attacker.publicKey(), pool: protectedPoolId, collateral_asset: ustrySac, borrow_asset: usdcSac, collateral_amount: 0n, borrow_amount: attackBorrow }),
    { inflated_price_e7: USTRY_INFLATED.toString() }
  );
  expect('protected inflated-price borrow rejected', false, Boolean(protectedInflated.result && protectedInflated.result.accepted));
  expect('protected inflated-price rejection is circuit breaker 12', 12, Number(protectedInflated.result.code));
  const afterProtectedAttack = await readBalances({ assets: evidence.contracts.assets, pool_protected: protectedPoolId, pool_baseline: baselinePoolId }, keys, 'after_protected_attack');
  expect('protected pool USDC unchanged by attack', '0', delta(afterLegit, afterProtectedAttack, 'usdc', 'pool_protected'));
  expect('attacker USDC unchanged by protected attack', '0', delta(afterLegit, afterProtectedAttack, 'usdc', 'attacker'));

  // Restore honest USTRY and show the same position can borrow a safe amount.
  ts = await obsTs();
  await publish('ustry', USTRY_HONEST, ts, 'restored');
  await publish('usdc', USDC_PRICE, ts, 'refresh_at_restored');
  const recoveredBorrow = await execute(
    'attacker_borrow_50000_usdc_at_honest_ustry_protected',
    'protected_attack',
    firewallAs(keys.attacker).borrow_checked({ user: keys.attacker.publicKey(), pool: protectedPoolId, collateral_asset: ustrySac, borrow_asset: usdcSac, collateral_amount: 0n, borrow_amount: 50_000n * ONE }),
    {}
  );
  expect('safe USTRY borrow after attack accepted', true, Boolean(recoveredBorrow.result && recoveredBorrow.result.accepted));
  await execute('attacker_repay_50000_usdc', 'protected_attack', poolAs(keys.attacker).repay({ user: keys.attacker.publicKey(), borrow_asset: usdcSac, amount: 50_000n * ONE }), {});

  // ---- incident replay: unprotected baseline attack ----------------------
  await execute('attacker_deposit_100000_ustry_baseline', 'baseline_attack', baselineAs(keys.attacker).deposit_collateral({ user: keys.attacker.publicKey(), asset: ustrySac, amount: 100_000n * ONE }), {});
  const baselineBorrow = await execute(
    'operator_borrow_150000_usdc_against_100000_ustry_baseline',
    'baseline_attack',
    baselineAs(keys.operator).borrow({ user: keys.attacker.publicKey(), collateral_asset: ustrySac, borrow_asset: usdcSac, amount: 150_000n * ONE }),
    { note: 'Baseline pool has no oracle or LTV checks; its guard (operator) executes the borrow.' }
  );
  expect('baseline unprotected borrow succeeded', 'success', baselineBorrow.record.outcome);
  const afterBaselineAttack = await readBalances({ assets: evidence.contracts.assets, pool_protected: protectedPoolId, pool_baseline: baselinePoolId }, keys, 'after_baseline_attack');
  expect('baseline pool USDC drained by 150000', '1500000000000', (BigInt(afterProtectedAttack.balances.usdc.pool_baseline) - BigInt(afterBaselineAttack.balances.usdc.pool_baseline)).toString());
  expect('attacker USDC increased by 150000 from baseline', '1500000000000', delta(afterProtectedAttack, afterBaselineAttack, 'usdc', 'attacker'));

  // ---- liquidation --------------------------------------------------------
  // The user opens a fresh 1,000 XLM / 70%-capacity position on the protected pool.
  await execute('user_deposit_1000_xlm_for_liquidation', 'liquidation', firewallAs(keys.user).deposit({ user: keys.user.publicKey(), pool: protectedPoolId, asset: xlmSac, amount: 1_000n * ONE }), {});
  const capacity = (1_000n * XLM_PRICE * 7_000n) / 10_000n; // e7 USD
  const liqBorrow = capacity; // raw USDC == e7 value at $1
  const liqOpen = await execute(
    'user_borrow_70pct_capacity_for_liquidation',
    'liquidation',
    firewallAs(keys.user).borrow({ user: keys.user.publicKey(), pool: protectedPoolId, collateral_asset: xlmSac, borrow_asset: usdcSac, collateral_amount: 0n, borrow_amount: liqBorrow }),
    {}
  );
  expect('liquidation setup borrow accepted', true, Boolean(liqOpen.result && liqOpen.result.accepted));

  // Unsafe liquidation: position is healthy, so this must revert (code 17).
  await expectRejected(
    'unsafe_liquidation_while_healthy',
    'liquidation',
    firewallAs(keys.liquidator).liquidate({ liquidator: keys.liquidator.publicKey(), pool: protectedPoolId, user: keys.user.publicKey(), collateral_asset: xlmSac, borrow_asset: usdcSac, repay_amount: 10n * ONE }),
    { expected: 'revert code 17 NotLiquidatable', kind: 'contract', code: 17 }
  );

  // Genuine 24% XLM drop (inside the 25% circuit breaker), then liquidate.
  const crashed = (XLM_PRICE * 7_600n) / 10_000n;
  ts = await obsTs();
  await publish('xlm', crashed, ts, 'crash24pct');
  await publish('usdc', USDC_PRICE, ts, 'refresh_at_crash');
  const crashSync = await execute('sync_xlm_24pct_drop', 'liquidation', clients.firewall.sync_price({ asset: xlmSac }), {});
  expect('24% drop accepted by circuit breaker', crashed.toString(), String(crashSync.result.price_e7));
  const liq = await execute(
    'liquidator_liquidate_20_usdc',
    'liquidation',
    firewallAs(keys.liquidator).liquidate({ liquidator: keys.liquidator.publicKey(), pool: protectedPoolId, user: keys.user.publicKey(), collateral_asset: xlmSac, borrow_asset: usdcSac, repay_amount: 20n * ONE }),
    {}
  );
  expect('liquidation accepted', true, Boolean(liq.result && liq.result.accepted));
  expect('liquidation seized collateral', true, BigInt(liq.result.seize_amount) > 0n);
  if (fresh) expect('exact floored payout', String(20n * ONE * USDC_PRICE * 10500n / (crashed * 10000n)), String(liq.result.seize_amount));
  const afterLiquidation = await readBalances({ assets: evidence.contracts.assets, pool_protected: protectedPoolId, pool_baseline: baselinePoolId }, keys, 'after_liquidation');
  expect('liquidator USDC decreased by 20', '200000000', (BigInt(afterBaselineAttack.balances.usdc.liquidator) - BigInt(afterLiquidation.balances.usdc.liquidator)).toString());
  expect('liquidator received XLM collateral', true, BigInt(delta(afterBaselineAttack, afterLiquidation, 'xlm', 'liquidator')) > 0n);

  // ---- oracle maintenance failure and recovery ---------------------------
  // Use the attacker's healthy USTRY-collateral position (100,000 USTRY,
  // zero debt) so that the recovery borrow is genuinely within LTV.
  await execute('registry_set_maintenance_true', 'oracle_failure', registryAs(keys.admin).set_maintenance({ enabled: true }), {});
  const maintenanceRejected = await execute(
    'protected_borrow_during_oracle_maintenance',
    'oracle_failure',
    firewallAs(keys.attacker).borrow_checked({ user: keys.attacker.publicKey(), pool: protectedPoolId, collateral_asset: ustrySac, borrow_asset: usdcSac, collateral_amount: 0n, borrow_amount: 1n * ONE }),
    {}
  );
  expect('maintenance rejection accepted=false', false, Boolean(maintenanceRejected.result && maintenanceRejected.result.accepted));
  expect('maintenance rejection code 103 OracleUnavailable', 103, Number(maintenanceRejected.result.code));
  await execute('registry_set_maintenance_false', 'oracle_failure', registryAs(keys.admin).set_maintenance({ enabled: false }), {});
  // Refresh both assets after maintenance so the recovery borrow sees fresh,
  // unchanged prices (USTRY is back at the honest price, XLM at the crashed one).
  ts = await obsTs();
  await publish('ustry', USTRY_HONEST, ts, 'recovery');
  await publish('xlm', crashed, ts, 'recovery');
  await publish('usdc', USDC_PRICE, ts, 'recovery');
  const recovery = await execute(
    'protected_borrow_after_oracle_recovery',
    'oracle_failure',
    firewallAs(keys.attacker).borrow_checked({ user: keys.attacker.publicKey(), pool: protectedPoolId, collateral_asset: ustrySac, borrow_asset: usdcSac, collateral_amount: 0n, borrow_amount: 1n * ONE }),
    {}
  );
  expect('borrow accepted after oracle recovery', true, Boolean(recovery.result && recovery.result.accepted));
  await execute('attacker_repay_1_usdc_after_recovery', 'oracle_failure', poolAs(keys.attacker).repay({ user: keys.attacker.publicKey(), borrow_asset: usdcSac, amount: 1n * ONE }), {});

  // ---- stale observation --------------------------------------------------
  // The user's XLM-collateral position is already over LTV after the crash;
  // staleness is checked during price aggregation, before any LTV math, so
  // the 301 s stale XLM observations must yield code 8, not code 15.
  const staleTs = (await obsTs()) - 301n;
  await publish('xlm', crashed, staleTs, 'stale301s');
  const stale = await execute(
    'protected_borrow_with_301s_stale_xlm',
    'oracle_failure',
    firewallAs(keys.user).borrow_checked({ user: keys.user.publicKey(), pool: protectedPoolId, collateral_asset: xlmSac, borrow_asset: usdcSac, collateral_amount: 0n, borrow_amount: 1n * ONE }),
    {}
  );
  expect('301 s stale observation rejected', false, Boolean(stale.result && stale.result.accepted));
  expect('stale rejection code 8 StaleObservation', 8, Number(stale.result.code));
  ts = await obsTs();
  await publish('xlm', crashed, ts, 'fresh_after_stale');

  // ---- direct guard-bypass attempts --------------------------------------
  // The attacker calls the protected pool directly. The pool's borrow and
  // withdraw_collateral require the firewall (guard) to authorize, which the
  // attacker's key cannot do. Depending on the RPC's simulation auth mode the
  // rejection shows up as a simulation auth failure, a send failure, or an
  // on-chain FAILED transaction; expectRejected accepts any of these and fails
  // on success.
  await expectRejected(
    'direct_protected_pool_borrow_bypass',
    'bypass',
    poolAs(keys.attacker).borrow({ user: keys.attacker.publicKey(), collateral_asset: ustrySac, borrow_asset: usdcSac, amount: 1n * ONE }),
    { expected: 'auth rejection: only the firewall guard may call pool.borrow' }
  );
  await expectRejected(
    'direct_protected_pool_withdraw_bypass',
    'bypass',
    poolAs(keys.attacker).withdraw_collateral({ user: keys.attacker.publicKey(), asset: ustrySac, amount: 1n * ONE }),
    { expected: 'auth rejection: only the firewall guard may call pool.withdraw_collateral' }
  );

  // ---- final state and assertions ----------------------------------------
  const finalBalances = await readBalances({ assets: evidence.contracts.assets, pool_protected: protectedPoolId, pool_baseline: baselinePoolId }, keys, 'final');
  const stats = await read(firewallId, 'stats', {});
  evidence.phases.firewall_stats = jsonSafe(stats);
  const protectedPoolLiquidity = await read(protectedPoolId, 'liquidity', { asset: usdcSac });
  const baselinePoolLiquidity = await read(baselinePoolId, 'liquidity', { asset: usdcSac });
  evidence.phases.pool_liquidity_usdc = {
    protected: String(protectedPoolLiquidity),
    baseline: String(baselinePoolLiquidity),
  };
  assert(BigInt(stats.rejected) > 0n, 'firewall recorded rejected operations');
  assert(BigInt(stats.accepted) > 0n, 'firewall recorded accepted decisions');
  assert(BigInt(stats.price_syncs) > 0n, 'firewall recorded price syncs');

  // Verify every recorded transaction on-chain independently (same RPC).
  evidence.verification = { checked_at_utc: new Date().toISOString(), transactions: [] };
  for (const tx of evidence.transactions) {
    if (!tx.tx_hash) continue;
    const got = await server.getTransaction(tx.tx_hash);
    evidence.verification.transactions.push({
      label: tx.label,
      tx_hash: tx.tx_hash,
      recorded_status: tx.status,
      rpc_status: got.status,
      rpc_ledger: got.ledger,
      match: got.status === tx.status,
    });
    assert(got.status === tx.status, `transaction ${tx.label} status matches RPC`);
  }

  evidence.finished_at_utc = new Date().toISOString();
  evidence.duration_seconds = Number(((Date.now() - startedAt.getTime()) / 1000).toFixed(1));
  evidence.case_count = {
    submitted_transactions: evidence.transactions.filter((t) => t.tx_hash).length,
    expected_rejections_verified_by_simulation: evidence.transactions.filter((t) => t.outcome === 'simulation_failed').length,
    assertions: evidence.assertions.length,
    expected_vs_actual_checks: evidence.expected_vs_actual.length,
    phases: Object.keys(evidence.phases).length,
  };
  evidence.all_assertions_passed = evidence.assertions.every((a) => a.passed);

  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(jsonSafe(evidence), null, 2) + '\n');
  console.log(`\nwrote ${path.relative(ROOT, OUT_PATH)}`);
  console.log(
    `transactions: ${evidence.case_count.submitted_transactions} submitted, ` +
      `${evidence.case_count.expected_rejections_verified_by_simulation} simulation rejections; ` +
      `assertions: ${evidence.assertions.filter((a) => a.passed).length}/${evidence.assertions.length}`
  );
  if (!evidence.all_assertions_passed) process.exitCode = 1;
}

main().catch(async (err) => {
  console.error(err);
  evidence.finished_at_utc = new Date().toISOString();
  evidence.fatal_error = String(err && (err.stack || err));
  evidence.all_assertions_passed = false;
  const failedPath = path.join(
    require('node:os').tmpdir(),
    `stellar-oracle-firewall-e2e-failed-${Date.now()}.json`,
  );
  fs.writeFileSync(failedPath, JSON.stringify(jsonSafe(evidence), null, 2) + '\n');
  console.error(`wrote partial evidence to ${failedPath}`);
  process.exit(1);
});
