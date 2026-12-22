#!/usr/bin/env node
'use strict';

/**
 * Extend the TTL of the testnet ledger entries that the evidence verifier
 * reads live (contract instances, contract code, pool liquidity keys, SAC
 * instances and SAC contract balances) so that live-state verification keeps
 * working for `extendTo` ledgers (default 1,036,800 = 60 days at 5 s/ledger).
 *
 * This is a normal Stellar testnet transaction (ExtendFootprintTTLOp) signed
 * by the funded admin testnet key in gitignored testnet-keys/keys.json. It
 * does not change any contract state or balances; it only pays storage rent
 * to keep the existing entries live. Anyone can submit such a transaction.
 *
 * Usage:
 *   node tools/extend-evidence-ttl.js            # submit and write evidence/ttl_extension.json
 *   node tools/extend-evidence-ttl.js --dry-run  # build + simulate only, no submit
 */

const fs = require('fs');
const path = require('path');
const sdk = require('@stellar/stellar-sdk');
const { rpc, Address, xdr, Contract, Keypair, TransactionBuilder, Operation, SorobanDataBuilder, Networks } = sdk;

const ROOT = path.resolve(__dirname, '..');
const EVIDENCE = path.join(ROOT, 'evidence');
// Read the latest e2e run directly (not manifest.json) so the fresh-run order is:
//   node tools/e2e-testnet.js
//   node tools/archive-rpc-evidence.js
//   node tools/extend-evidence-ttl.js
//   node tools/build-manifest.js
//   node tools/verify-evidence.js
const e2e = JSON.parse(fs.readFileSync(path.join(EVIDENCE, 'testnet_e2e.json'), 'utf8'));
const keysJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'testnet-keys', 'keys.json'), 'utf8'));
const admin = Keypair.fromSecret(keysJson.keys.admin);
if (admin.publicKey() !== e2e.accounts.admin.public_key) {
  throw new Error('testnet-keys admin does not match the e2e admin public key');
}

const CONTRACT_NAMES = ['registry', 'firewall', 'pool_protected', 'pool_baseline'];
const RPC_URL = e2e.network.rpc_url;
const PASSPHRASE = e2e.network.passphrase;
if (PASSPHRASE !== Networks.TESTNET) throw new Error('expected the testnet network passphrase');
const server = new rpc.Server(RPC_URL, { allowHttp: false });

const DRY_RUN = process.argv.includes('--dry-run');
const EXTEND_TO = 17_280 * 60; // 1,036,800 ledgers = 60 days at 5 s/ledger
const MIN_USEFUL_REMAINING = 17_280 * 30; // a month in ledgers

// The SDK does not export its low-level ledger-key builders, so load the same
// generated modules the SDK's own rpc.Server uses.
const sdkBase = path.dirname(require.resolve('@stellar/stellar-sdk'));
const ledgerKey = require(path.join(sdkBase, 'xdr/generated/ledger-key.js'));
const LedgerKeyContractData = require(path.join(sdkBase, 'xdr/generated/ledger-key-contract-data.js')).LedgerKeyContractData;
const LedgerKeyContractCode = require(path.join(sdkBase, 'xdr/generated/ledger-key-contract-code.js')).LedgerKeyContractCode;

const scAddr = (a) => Address.fromString(a).toScAddress();
function contractDataKey(contract, scKey) {
  return ledgerKey.LedgerKey.contractData(
    new LedgerKeyContractData({
      contract: scAddr(contract),
      key: scKey,
      durability: xdr.ContractDataDurability.persistent,
    })
  );
}

function buildTargets() {
  const targets = [];
  const contracts = CONTRACT_NAMES.map((name) => {
    const c = e2e.contracts[name];
    if (!c || !c.contract_id) throw new Error(`e2e evidence is missing contract ${name}`);
    return { name, address: c.contract_id, wasm_sha256: c.wasm_sha256 };
  });
  const assets = Object.entries(e2e.contracts.assets).map(([name, a]) => {
    if (!a || !a.sac) throw new Error(`e2e evidence is missing test asset ${name}`);
    return { name, sac: a.sac };
  });
  // Our four deployed contract instances (were already bumped to ~60 days by
  // the contracts' own bump_instance code; include them so the whole set is
  // aligned to one fresh TTL).
  for (const c of contracts) {
    targets.push({ label: `contract_instance:${c.name}`, key: new Contract(c.address).getFootprint() });
  }
  // Contract code entries for the unique deployed WASM hashes.
  const seenWasm = new Set();
  for (const c of contracts) {
    if (seenWasm.has(c.wasm_sha256)) continue;
    seenWasm.add(c.wasm_sha256);
    targets.push({
      label: `contract_code:${c.name}`,
      key: ledgerKey.LedgerKey.contractCode(
        new LedgerKeyContractCode({ hash: Buffer.from(c.wasm_sha256, 'hex') })
      ),
    });
  }
  // Pool liquidity(asset) persistent keys read by the verifier.
  const pools = contracts.filter((c) => c.name === 'pool_protected' || c.name === 'pool_baseline');
  for (const p of pools) {
    for (const a of assets) {
      targets.push({
        label: `pool_liquidity:${p.name}:${a.name}`,
        key: contractDataKey(
          p.address,
          xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Liquidity'), Address.fromString(a.sac).toScVal()])
        ),
      });
    }
  }
  // SAC contract instances (hold metadata/admin; default ~7-day TTL created by
  // deploy_sac, not bumped by SAC invocations).
  for (const a of assets) {
    targets.push({ label: `sac_instance:${a.name}`, key: new Contract(a.sac).getFootprint() });
  }
  // SAC contract-data balances for the two pool contracts (the only SCC
  // holders that are contracts; account holders live in classic trustlines,
  // which are not subject to contract-data TTL).
  for (const p of pools) {
    for (const a of assets) {
      targets.push({
        label: `sac_balance:${a.name}:${p.name}`,
        key: contractDataKey(
          a.sac,
          xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Balance'), Address.fromString(p.address).toScVal()])
        ),
      });
    }
  }
  return targets;
}

async function readTtl(target, latestLedger) {
  const res = await server.getLedgerEntries(target.key);
  if (!res.entries || res.entries.length === 0) {
    return { label: target.label, found: false, key_xdr_base64: target.key.toXdr('base64') };
  }
  const e = res.entries[0];
  const liveUntil = Number(e.liveUntilLedgerSeq);
  const ttl = liveUntil - latestLedger;
  return {
    label: target.label,
    found: true,
    key_xdr_base64: target.key.toXdr('base64'),
    last_modified_ledger: e.lastModifiedLedgerSeq,
    live_until_ledger: liveUntil,
    ttl_ledgers: ttl,
    ttl_days_at_5s: Number((ttl * 5 / 86400).toFixed(2)),
  };
}

async function readAll(targets) {
  const latest = await server.getLatestLedger();
  const out = [];
  for (const t of targets) out.push(await readTtl(t, latest.sequence));
  return { latest_ledger: latest.sequence, entries: out };
}

function printSummary(title, snap) {
  console.log(`${title} (latest ledger ${snap.latest_ledger}):`);
  for (const e of snap.entries) {
    if (!e.found) {
      console.log(`  ${e.label.padEnd(36)} NOT FOUND`);
      continue;
    }
    console.log(
      `  ${e.label.padEnd(36)} liveUntil ${e.live_until_ledger}  ttl ${String(e.ttl_ledgers).padStart(8)} ledgers  (${e.ttl_days_at_5s.toFixed(2)} d)`
    );
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function horizonTx(hash) {
  try {
    const res = await fetch(`${e2e.network.horizon_url}/transactions/${hash}`, {
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function main() {
  const targets = buildTargets();
  const beforeAll = await readAll(targets);
  // Only existing entries can be extended (e.g. a pool that never received a
  // liquidity deposit for an asset has no Liquidity(asset) key to extend).
  const existingLabels = new Set(beforeAll.entries.filter((e) => e.found).map((e) => e.label));
  const keptTargets = targets.filter((t) => existingLabels.has(t.label));
  const before = { latest_ledger: beforeAll.latest_ledger, entries: beforeAll.entries.filter((e) => e.found) };
  for (const e of beforeAll.entries.filter((x) => !x.found)) console.log(`  (skipping ${e.label}: ledger entry does not exist)`);
  printSummary('TTL before', before);
  const minBefore = Math.min(...before.entries.map((e) => e.ttl_ledgers));
  console.log(`  minimum TTL before: ${minBefore} ledgers (${(minBefore * 5 / 86400).toFixed(2)} days)`);

  if (minBefore >= EXTEND_TO - 60) {
    console.log('all entries already at or above the target TTL; nothing to extend');
    return;
  }

  const account = await server.getAccount(admin.publicKey());
  const ledgerKeys = keptTargets.map((t) => t.key);
  const rawTx = new TransactionBuilder(account, {
    fee: String(10_000_000),
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(Operation.extendFootprintTtl({ extendTo: EXTEND_TO }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly(ledgerKeys).build())
    .setTimeout(120)
    .build();

  const sim = await server.simulateTransaction(rawTx);
  if (sim.error) {
    throw new Error(`simulation failed: ${typeof sim.error === 'string' ? sim.error : JSON.stringify(sim.error)}`);
  }
  console.log(`simulation ok: minResourceFee=${sim.minResourceFee} stroops, footprint keys=${ledgerKeys.length}, extendTo=${EXTEND_TO}`);

  const envelope = rawTx.toEnvelope();
  envelope.value.tx.ext = xdr.TransactionExt.sorobanData(sim.transactionData.build());
  const inner = TransactionBuilder.fromXdr(envelope.toXDR('base64'), PASSPHRASE);
  const declaredFee = BigInt(sim.minResourceFee) + 2n * 10_000_000n;
  inner.sign(admin);
  const innerEnvelope = inner.toEnvelope();
  const innerSignature = innerEnvelope.value.signatures[0];
  if (!admin.verify(inner.hash(), innerSignature.signature)) {
    throw new Error('inner transaction signature does not match admin and network hash');
  }
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(admin.publicKey(), '10000000', inner, PASSPHRASE);
  console.log(`assembled fee-bump max=${declaredFee} stroops, inner hash=${Buffer.from(inner.hash()).toString('hex')}, inner signature verified`);
  if (DRY_RUN) {
    console.log('dry run: not submitting');
    return;
  }

  feeBump.sign(admin);
  const sent = await server.sendTransaction(feeBump);
  const hash = sent.hash;
  console.log(`submitted ${hash} (${sent.status})`);
  if (sent.status === 'ERROR') {
    throw new Error(`sendTransaction failed: ${JSON.stringify(sent).slice(0, 800)}`);
  }
  let got = null;
  for (let i = 0; i < 60; i++) {
    await sleep(2000);
    const g = await server.getTransaction(hash);
    if (g.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
      got = g;
      break;
    }
  }
  if (!got) throw new Error(`transaction ${hash} not confirmed within 120 s`);
  console.log(`confirmed: status=${got.status} ledger=${got.ledger} createdAt=${got.createdAt}`);
  if (got.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    throw new Error(`TTL extension transaction ${hash} failed with status ${got.status}`);
  }

  const after = await readAll(keptTargets);
  printSummary('TTL after', after);
  const minAfter = Math.min(...after.entries.map((e) => e.ttl_ledgers));
  console.log(`  minimum TTL after: ${minAfter} ledgers (${(minAfter * 5 / 86400).toFixed(2)} days)`);
  if (minAfter < MIN_USEFUL_REMAINING) {
    throw new Error(`minimum TTL after extension is only ${minAfter} ledgers (< 30 days)`);
  }

  const beforeByLabel = Object.fromEntries(before.entries.map((e) => [e.label, e]));
  const htx = await horizonTx(hash);
  const record = {
    generated_by: 'tools/extend-evidence-ttl.js',
    command: 'node tools/extend-evidence-ttl.js',
    executed_at_utc: new Date().toISOString(),
    rpc_url: RPC_URL,
    network_passphrase: PASSPHRASE,
    signed_by_admin_public_key: admin.publicKey(),
    operation: 'ExtendFootprintTTLOp',
    extend_to_ledgers: EXTEND_TO,
    extend_to_days_at_5s: Number((EXTEND_TO * 5 / 86400).toFixed(2)),
    min_useful_remaining_ledgers: MIN_USEFUL_REMAINING,
    tx_hash: hash,
    status: got.status,
    ledger: got.ledger,
    created_at_unix: got.createdAt,
    created_at_utc: got.createdAt ? new Date(Number(got.createdAt) * 1000).toISOString() : null,
    horizon_fee_charged_stroops: htx ? String(htx.fee_charged) : null,
    horizon_max_fee_stroops: htx ? String(htx.max_fee) : null,
    simulation_min_resource_fee_stroops: String(sim.minResourceFee),
    fee_bump_declared_max_stroops: declaredFee.toString(),
    latest_ledger_after: after.latest_ledger,
    minimum_ttl_before_ledgers: minBefore,
    minimum_ttl_after_ledgers: minAfter,
    entries: after.entries.map((e) => ({
      label: e.label,
      key_xdr_base64: e.key_xdr_base64,
      live_until_ledger_before: beforeByLabel[e.label].live_until_ledger,
      ttl_ledgers_before: beforeByLabel[e.label].ttl_ledgers,
      live_until_ledger_after: e.live_until_ledger,
      ttl_ledgers_after: e.ttl_ledgers,
      ttl_days_at_5s_after: e.ttl_days_at_5s,
    })),
    notes: [
      'Only storage TTLs were extended; no contract was called and no balance or contract state value changed.',
      'Classic account trustline entries (which hold SAC balances for accounts) are not subject to contract-data TTL and are not extended here.',
      'TTL extension can be repeated at any time (permissionless ExtendFootprintTTLOp) by re-running this script before entries expire.',
      `Testnet RPC transaction retention (~120,960 ledgers) is a separate server-side limit that this transaction does not change; see tools/verify-evidence.js for the Horizon fallback and evidence/rpc_archive.json for archived return values/events.`,
    ],
  };
  fs.writeFileSync(path.join(EVIDENCE, 'ttl_extension.json'), JSON.stringify(record, null, 2) + '\n');
  console.log(`wrote evidence/ttl_extension.json (min TTL after = ${minAfter} ledgers = ${(minAfter * 5 / 86400).toFixed(2)} days)`);
}

main().catch((err) => {
  console.error('TTL extension failed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
