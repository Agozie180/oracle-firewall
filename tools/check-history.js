'use strict';

// Read-only comparison of public mainnet history and Horizon. No pool execution.
const { xdr, Networks } = require('@stellar/stellar-sdk');
const { gunzipSync } = require('node:zlib');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const rows = require('../evidence/manifest.json').historical_incident.verified_transactions;
const base = 'https://history.stellar.org/prd/core-live/core_live_001';
const hex = h => Buffer.from(h.value).toString('hex');
const hash = x => createHash('sha256').update(x.toXDR()).digest('hex');

async function get(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(45000) });
  if (!r.ok) throw Error(url + ' returned ' + r.status);
  return r;
}

async function entries(name, Type) {
  const r = await get(base + '/' + name + '/03/a7/fa/' + name + '-03a7faff.xdr.gz');
  const bytes = gunzipSync(await r.arrayBuffer(), { maxOutputLength: 128 * 1024 * 1024 });
  const records = new Map();
  for (let i = 0; i < bytes.length;) {
    const size = bytes.readUInt32BE(i) & 0x7fffffff;
    i += 4;
    assert(size && i + size <= bytes.length);
    const item = Type.fromXDR(bytes.subarray(i, i + size));
    const seq = item.header?.ledgerSeq ?? item.ledgerSeq;
    assert(!records.has(seq));
    records.set(seq, item);
    i += size;
  }
  return records;
}

async function main() {
  const checkpoint = await (await get(base + '/history/03/a7/fa/history-03a7faff.json')).json();
  assert.equal(checkpoint.currentLedger, 61340415);
  assert.equal(checkpoint.networkPassphrase, Networks.PUBLIC);
  const headers = await entries('ledger', xdr.LedgerHeaderHistoryEntry);
  const results = await entries('results', xdr.TransactionHistoryResultEntry);
  assert.equal(headers.size, 64);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    const { header, hash: ledgerHash } = headers.get(row.ledger);
    const set = results.get(row.ledger).txResultSet;
    assert.equal(hash(header), hex(ledgerHash));
    assert.equal(hash(set), hex(header.txSetResultHash));
    assert.equal(new Date(Number(header.scpValue.closeTime) * 1000).toISOString(), new Date(row.created_at_utc).toISOString());
    const match = set.results.find(pair => hex(pair.transactionHash) === row.tx_hash);
    assert(match);
    assert.equal(match.result.result.type, 'txSuccess');
    assert.equal(Number(match.result.feeCharged), row.fee_charged_stroops);
    const tx = await (await get('https://horizon.stellar.org/transactions/' + row.tx_hash)).json();
    assert.equal(tx.ledger, row.ledger);
    assert.equal(tx.hash, row.tx_hash);
    assert.equal(tx.successful, true);
    assert.equal(Buffer.from(match.result.toXDR()).toString('base64'), tx.result_xdr);
    console.log(row.ledger, row.tx_hash, 'matched result, fee and close time');
  }
}

main().catch(err => { console.error(err.message); process.exitCode = 1; });
