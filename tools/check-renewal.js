'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { hash } = require('node:crypto');
const { rpc, Networks, Address, scValToNative, xdr } = require('@stellar/stellar-sdk');
const record = require('../evidence/renewal/blend.json');
const { receipts, pool, owner, xlm, usdc, config } = record;
const vault = receipts.deploy.result;
const expiry = 1798713300;
const renewal = 'renew_' + expiry;
const calls = {
  collateral: [2, 1000000000n],
  borrow: [4, 10000000n],
  withdraw: [3, 10000000n],
  limitBorrow: [4, 40000000n],
  limitWithdraw: [3, 800000000n],
};
const labels = ['trust', 'upload', 'deploy', renewal, ...Object.keys(calls)];
const normalize = value => JSON.parse(JSON.stringify(value, (_, x) => typeof x === 'bigint' ? String(x) : x));

function checkLimit(events, label) {
  assert(events.some(({ event }) =>
    event.body.v0.topics[1]?.error?.contractCode === 15 &&
    Address.contract(event.contractId.value).toString() === vault), label);
}

assert.equal(record.networkPassphrase, Networks.TESTNET);
assert.equal(record.sha256, fs.readFileSync(require.resolve('../evidence/renewal/vault.sha256'), 'utf8').split(/\s+/)[0]);
assert.equal(Buffer.from(Object.values(receipts.upload.result)).toString('hex'), record.sha256);
assert.equal(new Set(labels.map(k => receipts[k].hash)).size, labels.length);
assert(Number(config.expires) < expiry);
for (const label of labels) {
  const r = receipts[label];
  assert.match(r.hash, /^[0-9a-f]{64}$/);
  assert.equal(r.status, label.startsWith('limit') ? 'FAILED' : 'SUCCESS', label);
  if (r.status === 'FAILED') {
    assert.deepEqual(r.after, record.before);
    checkLimit(r.diagnostics.map(x => xdr.DiagnosticEvent.fromXDR(x, 'base64')), label);
  }
}
assert(BigInt(receipts.borrow.result.liabilities[3]) > 0n);
assert(BigInt(receipts.withdraw.result.collateral[0]) < BigInt(receipts.borrow.result.collateral[0]));
for (const key of ['collateral', 'liabilities', 'supply']) {
  assert.deepEqual(Object.fromEntries(record.before[key]), receipts.withdraw.result[key]);
}
console.log('Recorded renewable vault receipts and position checks passed');

async function live() {
  const server = new rpc.Server('https://soroban-testnet.stellar.org');
  assert.equal((await server.getNetwork()).passphrase, Networks.TESTNET);
  assert.equal(hash('sha256', Buffer.from(await server.getContractWasmByContractId(vault))), record.sha256);
  for (const label of labels) {
    const r = receipts[label];
    const tx = await server.getTransaction(r.hash);
    assert.equal(tx.status, r.status, label);
    assert.equal(tx.ledger, r.ledger, label);
    if (label === 'upload') assert.equal(Buffer.from(scValToNative(tx.returnValue)).toString('hex'), record.sha256);
    if (label === 'deploy') assert.equal(scValToNative(tx.returnValue), vault);
    if (label !== renewal && !calls[label]) continue;
    const invocation = tx.envelopeXdr.value.tx.operations[0].body.value.hostFunction.value;
    assert.equal(Address.fromScAddress(invocation.contractAddress).toString(), vault);
    assert.equal(Buffer.from(invocation.functionName.bytes).toString(), label === renewal ? 'renew' : 'execute');
    assert.deepEqual(invocation.args.map(scValToNative), calls[label] || [BigInt(expiry)]);
    if (label === renewal) continue;
    if (r.status === 'FAILED') {
      checkLimit(tx.diagnosticEventsXdr, label);
      continue;
    }
    assert.deepEqual(normalize(scValToNative(tx.returnValue)), r.result);
    const [action, amount] = calls[label];
    const [from, to] = action === 2 ? [owner, pool] : [pool, owner];
    const transfers = tx.resultMetaXdr.value.operations[0].events.filter(e =>
      e.contractId && Address.contract(e.contractId.value).toString() === (action === 4 ? usdc : xlm) &&
      scValToNative(e.body.v0.topics[0]) === 'transfer');
    assert.equal(transfers.length, 1, label);
    const event = transfers[0].body.v0;
    assert.deepEqual(event.topics.slice(1, 3).map(scValToNative), [from, to]);
    assert.equal(scValToNative(event.data), amount);
  }
  const read = async (id, method, args) => (await server.queryContract(id, method, args, Networks.TESTNET)).result;
  const [anchor, until] = await read(vault, 'reference', {});
  assert.equal(String(anchor), config.anchor);
  assert(BigInt(until) >= BigInt(expiry));
  const position = await read(pool, 'get_positions', { address: vault });
  assert.deepEqual(normalize(position), record.before);
  console.log('Verified nine testnet receipts, WASM, transfers, limits, reference and current shares');
}
if (process.argv.includes('--live')) live().catch(error => { console.error(error); process.exitCode = 1; });
