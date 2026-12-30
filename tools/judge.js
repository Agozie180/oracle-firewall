#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { hash, randomBytes } = require('node:crypto');
const {
  Address, Asset, Contract, Keypair, Networks, Operation, TransactionBuilder,
  nativeToScVal, rpc, scValToNative, xdr,
} = require('@stellar/stellar-sdk');

const root = path.resolve(__dirname, '..');
const networkPassphrase = Networks.TESTNET;
const pool = 'CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF';
const feed = 'CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63';
const xlm = Asset.native().contractId(networkPassphrase);
const usdc = 'CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU';
const json = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? String(v) : v, 2);
const number = (value, type = 'i128') => nativeToScVal(BigInt(value), { type });
const iso = seconds => new Date(Number(seconds) * 1000).toISOString();
const transactionId = tx => Buffer.from(tx.hash()).toString('hex');

function artifact() {
  const wasm = fs.readFileSync(path.join(root, 'artifacts/wasm/blend_vault.wasm'));
  const digest = fs.readFileSync(path.join(root, 'evidence/renewal/vault.sha256'), 'utf8').split(/\s+/)[0];
  assert.equal(hash('sha256', wasm), digest, 'Unexpected vault WASM. Restore the committed artifact.');
  return { wasm, digest };
}

function workspace(name) {
  assert(/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name), 'Use a short lowercase demo name without paths.');
  const dir = path.join(root, 'scratch/judge', name);
  return { dir, file: path.join(dir, 'receipts.json'), secret: path.join(dir, 'owner.secret') };
}

function openSession(paths, mode, digest) {
  const { dir, file, secret } = paths;
  const saved = fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!saved && mode !== 'demo') throw Error('No local receipts. Run demo first.');
  if (saved) {
    assert.equal(saved.networkPassphrase, networkPassphrase);
    assert.equal(saved.digest, digest);
  }
  if (mode === 'status') return { state: saved };
  if (!saved) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(secret, Keypair.random().secret(), { flag: 'wx', mode: 0o600 });
  }
  const key = Keypair.fromSecret(fs.readFileSync(secret, 'utf8').trim());
  const state = saved || { owner: key.publicKey(), networkPassphrase, digest, receipts: {} };
  assert.equal(state.owner, key.publicKey(), 'The local key does not match the demo owner.');
  const save = () => {
    fs.writeFileSync(file + '.tmp', json(state) + '\n');
    fs.renameSync(file + '.tmp', file);
  };
  if (!saved) save();
  return { state, key, save };
}

async function main([mode, name = 'default', ...extra]) {
  if (!mode || mode === '--help') {
    console.log('node tools/judge.js demo|status|renew [name]\nDemo submits Stellar testnet transactions and opens test debt. Status is read-only.');
    return;
  }
  assert(['demo', 'status', 'renew'].includes(mode) && !extra.length, 'Expected demo, status or renew and an optional name.');
  const paths = workspace(name);
  const { wasm, digest } = artifact();
  const server = new rpc.Server('https://soroban-testnet.stellar.org', { timeout: 30000 });
  assert.equal((await server.getNetwork()).passphrase, networkPassphrase);
  const { state, key, save } = openSession(paths, mode, digest);
  const { owner, receipts } = state;
  const read = async (id, method, args = {}) =>
    (await server.queryContract(id, method, args, networkPassphrase)).result;
  console.log('Stellar testnet owner', owner, '\nReceipts', path.relative(root, paths.file));

  // Save the hash before broadcast. Never repeat an uncertain deposit or borrow.
  async function settle() {
    const { label, txid, validUntil } = state.pending;
    const result = await server.pollTransaction(txid, { attempts: 30 });
    if (result.status === 'NOT_FOUND') {
      // Only release an unconfirmed operation once the complete time window is
      // expired and covered by the RPC history.
      if (Number(result.latestLedgerCloseTime) > validUntil &&
          Number(result.oldestLedgerCloseTime) < validUntil - 120) {
        delete state.pending;
        save();
        throw Error('Transaction expired without landing. Rerun the same command.');
      }
      throw Error('Unconfirmed transaction ' + txid + '. Check the explorer before retrying.');
    }
    assert(['SUCCESS', 'FAILED'].includes(result.status), 'Unexpected RPC status');
    const receipt = { label, txid, ledger: result.ledger, status: result.status };
    delete state.pending;
    if (result.status === 'FAILED') {
      (state.failures ||= []).push(receipt);
      save();
      throw Error(label + ' failed on testnet: ' + txid);
    }
    if (result.returnValue) receipt.result = scValToNative(result.returnValue);
    if (label === 'upload') receipt.result = Buffer.from(receipt.result).toString('hex');
    receipts[label] = JSON.parse(json(receipt));
    save();
    console.log(label, 'https://stellar.expert/explorer/testnet/tx/' + txid);
  }
  async function send(label, op) {
    if (receipts[label]) return;
    let tx = new TransactionBuilder(await server.getAccount(owner), { fee: '10000', networkPassphrase })
      .addOperation(op).setTimeout(120).build();
    if (label !== 'trust') {
      const simulation = await server.simulateTransaction(tx);
      if (simulation.error) throw Error(label + ' simulation: ' + simulation.error.slice(0, 260));
      tx = rpc.assembleTransaction(tx, simulation).build();
    }
    tx.sign(key);
    state.pending = { label, txid: transactionId(tx), validUntil: Number(tx.timeBounds.maxTime) };
    save();
    const sent = await server.sendTransaction(tx);
    if (!['PENDING', 'DUPLICATE'].includes(sent.status)) throw Error(label + ' submission: ' + sent.status);
    await settle();
  }
  if (state.pending) {
    assert(mode !== 'status', 'Pending transaction ' + state.pending.txid + '. Rerun the original command.');
    await settle();
  }
  if (mode === 'demo' && !receipts.deploy) {
    if (!receipts.trust) {
      const account = await fetch('https://horizon-testnet.stellar.org/accounts/' + owner);
      if (account.status === 404) {
        console.log('Requesting free test XLM from Friendbot...');
        const funded = await fetch('https://friendbot.stellar.org/?addr=' + owner);
        assert(funded.ok, 'Friendbot returned HTTP ' + funded.status + '. Retry this demo later.');
      } else assert(account.ok, 'Testnet Horizon returned HTTP ' + account.status);
      const [code, issuer] = (await read(usdc, 'name')).split(':');
      const asset = new Asset(code, issuer);
      assert.equal(asset.contractId(networkPassphrase), usdc);
      await send('trust', Operation.changeTrust({ asset }));
    }
    await send('upload', Operation.uploadContractWasm({ wasm }));
    assert.equal(receipts.upload.result, digest);
    const quote = await read(feed, 'lastprice', { asset: { tag: 'Other', values: ['XLM'] } });
    assert.equal(await read(feed, 'decimals'), 14);
    const age = Math.floor(Date.now() / 1000) - Number(quote.timestamp);
    assert(age >= 0 && age < 900 && quote.price > 0n, 'Reflector quote unavailable or stale. Retry later.');
    // Leave room for the judge to demonstrate a full-day renewal immediately.
    state.anchor = String(quote.price / 10000000n);
    const config = { anchor: number(state.anchor), expires: number(quote.timestamp + 82800n, 'u64') };
    for (const [k, id] of Object.entries({ owner, pool, feed, xlm, usdc })) config[k] = new Address(id).toScVal();
    const entries = Object.keys(config).sort().map(k =>
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: config[k] }));
    await send('deploy', Operation.createCustomContract({
      address: new Address(owner), wasmHash: Buffer.from(digest, 'hex'),
      salt: randomBytes(32), constructorArgs: [xdr.ScVal.scvMap(entries)],
    }));
  }
  const vault = receipts.deploy?.result;
  assert(vault, 'Deployment incomplete. Resume demo first.');
  console.log('Vault https://stellar.expert/explorer/testnet/contract/' + vault);
  assert.equal(hash('sha256', Buffer.from(await server.getContractWasmByContractId(vault))), digest);
  console.log('Verified on-chain WASM SHA-256', digest);
  const reference = async () => {
    const [anchor, expiry] = await read(vault, 'reference');
    assert.equal(String(anchor), state.anchor);
    return Number(expiry);
  };
  let expiry = await reference();
  const contract = new Contract(vault);
  if (mode === 'renew') {
    const until = Math.floor(Date.now() / 1000) + 86280;
    if (until > expiry) {
      await send('renew_' + until, contract.call('renew', number(until, 'u64')));
      expiry = await reference();
      assert.equal(expiry, until);
    }
  }
  console.log('Fixed XLM reference (e7)', state.anchor, 'expires', iso(expiry));
  if (mode === 'demo') {
    if (!receipts.withdraw && expiry <= Date.now() / 1000) throw Error('Run renew for this demo, then resume.');
    for (const [label, action, amount] of [['deposit', 2, 1000000000], ['borrow', 4, 10000000], ['withdraw', 3, 10000000]]) {
      await send(label, contract.call('execute', nativeToScVal(action, { type: 'u32' }), number(amount)));
    }
  }
  const shares = await read(pool, 'get_positions', { address: vault });
  console.log('Current Blend shares (not token balances)', json(shares));
  if (mode === 'demo') {
    assert(BigInt(receipts.borrow.result.liabilities[3]) > 0n);
    assert(BigInt(receipts.withdraw.result.collateral[0]) < BigInt(receipts.deposit.result.collateral[0]));
    for (const k of ['collateral', 'liabilities', 'supply']) {
      assert.deepEqual(JSON.parse(json(Object.fromEntries(shares[k]))), receipts.withdraw.result[k]);
    }
    console.log('Verified deposit 100 XLM, borrow 1 USDC, withdrawal 1 XLM. Test debt remains open.');
  }
}

module.exports = { artifact, workspace, openSession, transactionId };
if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(error.message.slice(0, 500));
  process.exitCode = 1;
});
