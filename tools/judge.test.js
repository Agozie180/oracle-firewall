'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { artifact, workspace, openSession, transactionId } = require('./judge');

test('the bundled vault matches the recorded upload', () => {
  assert.equal(artifact().digest, require('../evidence/renewal/blend.json').sha256);
});

test('judge workspaces are confined to scratch and separate by name', () => {
  assert.equal(workspace('default').dir, path.resolve(__dirname, '../scratch/judge/default'));
  assert.notEqual(workspace('default').secret, workspace('second').secret);
  for (const name of ['', '..', '../evidence', 'a/b', 'a\\b', 'C:', '.env']) {
    assert.throws(() => workspace(name));
  }
});

test('SDK byte array hashes become RPC hex IDs including leading zeros', () => {
  const bytes = Uint8Array.from({ length: 32 }, (_, i) => i);
  assert.equal(transactionId({ hash: () => bytes }),
    '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
});

test('resume keeps the owner and pending receipt, status needs no key', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'judge-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const paths = { dir, secret: path.join(dir, 'owner.secret'), file: path.join(dir, 'receipts.json') };
  const { digest } = artifact();
  for (const mode of ['status', 'renew']) assert.throws(() => openSession(paths, mode, digest));
  assert.deepEqual(fs.readdirSync(dir), []);
  const first = openSession(paths, 'demo', digest);
  first.state.pending = { label: 'borrow', txid: 'ab'.repeat(32) };
  first.save();
  assert(!fs.readFileSync(paths.file, 'utf8').includes(first.key.secret()));
  assert.deepEqual(openSession(paths, 'demo', digest).state, first.state);
  assert.equal(openSession(paths, 'renew', digest).key.publicKey(), first.state.owner);
  fs.unlinkSync(paths.secret);
  assert.deepEqual(openSession(paths, 'status', digest), { state: first.state });
  assert.throws(() => openSession(paths, 'demo', digest));
  assert(!fs.existsSync(paths.secret));
});
