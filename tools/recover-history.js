'use strict';
// Read-only scan from the previous checkpoint. Cache only public ledger files.
const fs = require('node:fs');
const {zstdDecompressSync} = require('node:zlib');
const {xdr,TransactionBuilder,Networks} = require('@stellar/stellar-sdk');
const assert = require('node:assert/strict');
const rows = require('../evidence/manifest.json').historical_incident.verified_transactions;
const base='https://aws-public-blockchain.s3.amazonaws.com/v1.1/stellar/ledgers/pubnet/FC5873FF--61312000-61375999/';
const dir='target/ledger-review/';
fs.mkdirSync(dir,{recursive:true});
async function get(url) {
 for(let i=0;i<4;i++)try {
  const r=await fetch(url,{signal:AbortSignal.timeout(60000)});
  assert(r.ok,String(r.status));return Buffer.from(await r.arrayBuffer());
 } catch(e){if(i===3)throw e}
}
async function fetchLedger(n) {
 const file=dir+n;
 if(!fs.existsSync(file))fs.writeFileSync(file,await get(base+(0xffffffff-n).toString(16).toUpperCase()+'--'+n+'.xdr.zst'));
}
const hex=b=>Buffer.from(b).toString('hex');
function id(k) {
 const v=k.value;
 if(k.type==='contractData')return [k.type,hex(v.contract.toXDR()),hex(v.key.toXDR()),v.durability].join('/');
 if(k.type==='contractCode')return k.type+'/'+hex(v.hash.value);
}
async function scan(){
 const targets={};
 for(const row of rows){
  const tx=JSON.parse(await get('https://horizon.stellar.org/transactions/'+row.tx_hash));
  const parsed=TransactionBuilder.fromXdr(tx.envelope_xdr,Networks.PUBLIC);
  assert.equal(hex(parsed.hash()),row.tx_hash);
  const fp=(parsed.innerTransaction||parsed).toEnvelope().value.tx.ext.value.resources.footprint;
  targets[row.tx_hash]={ledger:row.ledger,read_only:fp.readOnly.map(id).filter(Boolean),read_write:fp.readWrite.map(id).filter(Boolean)};
 }
 const current=new Map();
 function apply(changes) {
  for (const c of changes||[]) {
   if(c.type==='ledgerEntryState')continue;
   if(c.type==='ledgerEntryRemoved'){current.delete(id(c.value));continue}
   const key=id(c.value.data);
   if(key)current.set(key,c.value);
  }
 }
 for(let n=61340352;n<=61340408;n++){
  if((n-61340352)%4===0)await Promise.all([n,n+1,n+2,n+3].filter(i=>i<=61340408).map(fetchLedger));
  const l=xdr.LedgerCloseMetaBatch.fromXDR(zstdDecompressSync(fs.readFileSync(dir+n))).ledgerCloseMetas[0].value;
  assert.equal(l.ledgerHeader.header.ledgerSeq,n);
  for(const [index,t] of l.txProcessing.entries()){
   const target=targets[hex(t.result.transactionHash.value)];
   const m=t.txApplyProcessing.value;
   apply(m.txChangesBefore);
   if(target){
    assert.equal(n,target.ledger);
    const known=new Map(current);
    for(const op of m.operations)for(const c of op.changes)if(c.type==='ledgerEntryState')known.set(id(c.value.data),c.value);
    const keys=[...target.read_only,...target.read_write];
    target.tx_index=index;
    target.missing=keys.filter(k=>!known.has(k));
    target.recovered=keys.filter(k=>known.has(k)).map(k=>({key:k,last_modified:known.get(k).lastModifiedLedgerSeq,xdr:known.get(k).toXDR('base64')}));
    console.log(n,keys.length,'contract keys, unresolved',target.missing.length);
   }
   for(const op of m.operations)apply(op.changes);
   apply(m.txChangesAfter);
  }
  for(const key of l.evictedKeys)current.delete(id(key));
 }
 assert(Object.values(targets).every(t=>t.recovered && t.read_only.length));
 fs.writeFileSync('evidence/testnet-review/history.json',JSON.stringify({base,first:61340352,last:61340408,targets},null,2)+'\n');
}
scan().catch(e=>{console.error(e);process.exitCode=1});
