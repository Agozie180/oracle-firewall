'use strict';

const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const git = (...args) => execFileSync('git', args, { cwd: root });
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function checkSource(commit) {
  const dataset = require('../evidence/manifest.json').datasets_and_evaluation;
  if (hash(fs.readFileSync(path.join(root, 'data/observations.json'))) !== dataset.source_data_sha256) {
    throw Error('Market observations differ from the manifest. Check checkout line endings.');
  }
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('Expected a full source commit hash');
  git('cat-file', '-e', commit + '^{commit}');
  for (const name of ['lending_pool', 'oracle_registry', 'oracle_firewall']) {
    const file = 'artifacts/wasm/' + name + '.wasm';
    if (hash(git('show', commit + ':' + file)) !== hash(fs.readFileSync(path.join(root, file)))) {
      throw Error(file + ' differs from source commit ' + commit);
    }
  }
  return commit;
}

if (require.main === module) {
  console.log('Matched three recorded WASM files at', checkSource(require('../evidence/manifest.json').source.source_commit));
}
module.exports = { checkSource };
