#!/usr/bin/env node
'use strict';

/**
 * Archive the raw Soroban RPC getTransaction responses for the key
 * transactions referenced by evidence/manifest.json.
 *
 *   node tools/archive-rpc-evidence.js
 *
 * Why: the public testnet RPC prunes transaction history after a rolling
 * window (~120,960 ledgers, about 7 days; see docs/LIMITATIONS.md). Horizon
 * testnet keeps full history, so transaction status/ledger/fee remain live-
 * verifiable, but Horizon does not serve contract events or Soroban return
 * values (resultMetaXdr). This archive preserves those raw RPC responses while
 * they are still retrievable.
 *
 * The archive is NOT a substitute for live verification. tools/verify-evidence.js
 * checks, on every run, that:
 *   - the archive file sha256 matches the one recorded in evidence/manifest.json;
 *   - each archived raw response hashes to its transaction hash (via
 *     TransactionEnvelope) and round-trips its resultXdr/resultMetaXdr;
 *   - the archived envelopeXdr and resultXdr are byte-identical to what live
 *     Horizon testnet serves for the same transaction;
 *   - while the RPC still retains the transaction, the live raw RPC response's
 *     envelopeXdr, resultXdr, status, ledger and contractEventsXdr are
 *     byte-identical to the archive and the decoded return value is equal.
 *     (Repeated testnet RPC calls for the same tx were observed to return the
 *     same operation LedgerEntryChanges in a varying order inside
 *     resultMetaXdr, so raw resultMetaXdr bytes are not required to match
 *     across calls; the archived value is still checked for canonical XDR
 *     round-trip.)
 * After RPC pruning, the archived resultMetaXdr (events / return values) is
 * only as trustworthy as the archive file hash committed at capture time;
 * it can no longer be re-fetched from the RPC. See README "Evidence lifetime".
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TransactionBuilder, xdr } = require('@stellar/stellar-sdk');

const ROOT = path.resolve(__dirname, '..');
const EVIDENCE = path.join(ROOT, 'evidence');
// Read the latest e2e run directly (not manifest.json) so the fresh-run order is:
//   node tools/e2e-testnet.js
//   node tools/archive-rpc-evidence.js
//   node tools/extend-evidence-ttl.js
//   node tools/build-manifest.js
//   node tools/verify-evidence.js
const e2e = JSON.parse(fs.readFileSync(path.join(EVIDENCE, 'testnet_e2e.json'), 'utf8'));
const OUT_FILE = path.join(EVIDENCE, 'rpc_archive.json');

// Must match the keys of key_transactions in tools/build-manifest.js.
const KEY_TRANSACTION_LABELS = [
  'user_borrow_60_usdc_at_60pct_capacity',
  'user_withdraw_100_xlm',
  'attacker_borrow_150000_usdc_with_inflated_ustry_protected',
  'attacker_borrow_150000_usdc_after_inflated_ustry_protected',
  'attacker_borrow_50000_usdc_at_honest_ustry_protected',
  'operator_borrow_150000_usdc_against_100000_ustry_baseline',
  'liquidator_liquidate_20_usdc',
  'protected_borrow_during_oracle_maintenance',
  'protected_borrow_after_oracle_recovery',
  'protected_borrow_with_301s_stale_xlm',
];

const RPC_URL = e2e.network.rpc_url;
const PASSPHRASE = e2e.network.passphrase;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rawRpcGetTransaction(hash) {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTransaction', params: { hash } }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC error ${JSON.stringify(body.error).slice(0, 300)}`);
  return body.result;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function main() {
  const keys = KEY_TRANSACTION_LABELS;
  const entries = {};
  for (const key of keys) {
    const rec = e2e.transactions.find((t) => t.label === key);
    if (!rec || !rec.tx_hash) throw new Error(`e2e transaction ${key} has no tx_hash; cannot archive`);
    const spec = { label: key, tx_hash: rec.tx_hash };
    let raw = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
      try {
        raw = await rawRpcGetTransaction(spec.tx_hash);
        if (raw && raw.status !== 'NOT_FOUND') break;
        lastErr = new Error(`getTransaction returned ${raw && raw.status}`);
      } catch (err) {
        lastErr = err;
      }
      await sleep(500 * attempt);
    }
    if (!raw || raw.status === 'NOT_FOUND') {
      throw new Error(`cannot archive ${key} (${spec.tx_hash}): ${lastErr ? lastErr.message : 'NOT_FOUND on RPC'}`);
    }
    if (raw.status !== 'SUCCESS') throw new Error(`${key} status is ${raw.status}, expected SUCCESS`);
    if (raw.txHash !== spec.tx_hash) throw new Error(`${key} raw txHash mismatch`);
    const envelope = TransactionBuilder.fromXDR(raw.envelopeXdr, PASSPHRASE);
    const computedHash = Buffer.from(envelope.hash()).toString('hex');
    if (computedHash !== spec.tx_hash) throw new Error(`${key} envelope hash ${computedHash} != ${spec.tx_hash}`);
    // resultMetaXdr must be canonical base64 that round-trips through the XDR codec.
    const meta = xdr.TransactionMeta.fromXDR(raw.resultMetaXdr, 'base64');
    if (meta.toXDR('base64') !== raw.resultMetaXdr) throw new Error(`${key} resultMetaXdr does not round-trip`);
    if (!raw.events || !Array.isArray(raw.events.contractEventsXdr)) throw new Error(`${key} has no contractEventsXdr`);
    const capturedAt = new Date().toISOString();
    entries[key] = {
      label: spec.label,
      tx_hash: spec.tx_hash,
      status: raw.status,
      ledger: raw.ledger,
      created_at_unix: raw.createdAt,
      captured_at_utc: capturedAt,
      raw_result: raw,
    };
    console.log(
      `captured ${key.padEnd(62)} status=${raw.status} ledger=${raw.ledger} meta_bytes=${raw.resultMetaXdr.length} events=${raw.events.contractEventsXdr.length}`
    );
  }

  const archive = {
    schema: 'stellar-oracle-firewall-rpc-archive/v1',
    generated_by: 'tools/archive-rpc-evidence.js',
    command: 'node tools/archive-rpc-evidence.js',
    captured_at_utc: new Date().toISOString(),
    rpc_url: RPC_URL,
    network_passphrase: PASSPHRASE,
    purpose:
      'Raw Soroban RPC getTransaction responses for the key transactions in evidence/manifest.json, captured after the e2e run. Horizon testnet does not serve contract events or Soroban return values (resultMetaXdr), and the testnet RPC prunes history after a rolling window. This archive lets tools/verify-evidence.js keep checking decoded outcomes long after RPC pruning, anchored to live Horizon (envelope/result XDR, status, ledger) and to the archive sha256 recorded in evidence/manifest.json.',
    trust_boundary:
      'While the RPC retains a transaction, the verifier compares the live raw response envelopeXdr, resultXdr, status, ledger and contractEventsXdr byte-for-byte with this archive and compares the decoded return value. The public testnet RPC was observed to return the same operation LedgerEntryChanges in varying order inside resultMetaXdr across repeated calls for the same tx, so raw resultMetaXdr bytes are not required to match across calls (the archived value is still checked to round-trip canonically). After RPC pruning, envelopeXdr and resultXdr are still cross-checked live against Horizon testnet, so status/ledger/fee/source and the signed envelope + transaction result stay live-chain verifiable; only resultMetaXdr (contract events, diagnostic events, return values) relies on this archive file and its recorded sha256. The archive is not a zero-trust replacement for an archival Soroban RPC.',
    entries,
  };
  const text = JSON.stringify(archive) + '\n';
  fs.writeFileSync(OUT_FILE, text);
  console.log(
    `wrote ${path.relative(ROOT, OUT_FILE)} (${text.length} bytes, sha256 ${sha256Hex(Buffer.from(text))}, ${keys.length} transactions)`
  );
}

main().catch((err) => {
  console.error('archive failed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
