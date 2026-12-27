'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict');
const {xdr,rpc,Address,scValToNative}=require('@stellar/stellar-sdk');
const dir='evidence/testnet-review/';
const load=name=>JSON.parse(fs.readFileSync(dir+name+'.json'));
const run=load('testnet_e2e'),blend=load('blend'),review=load('review');
const uploaded=Buffer.from(Object.values(blend.receipts.upload.result)).toString('hex');
assert.equal(uploaded,blend.sha256,'historical Blend upload hash');
const {firewall,pool_protected:pool}=run.contracts;
assert.deepEqual(load('test_report').totals,{passed:110,failed:0,ignored:0});
assert.equal(load('original-verification').all_passed,true);
const targets=Object.values(load('history').targets).sort((a,b)=>a.ledger-b.ledger);
assert.deepEqual(targets.map(t=>[t.ledger,t.recovered.length,t.missing.length]),
 [[61340384,8,14],[61340408,9,17]]);
const {collateral,borrow,withdraw}=blend.receipts;
assert.equal(collateral.status,'SUCCESS');
assert(BigInt(borrow.result.liabilities[3])>0n);
assert(BigInt(withdraw.result.collateral[0])<BigInt(borrow.result.collateral[0]));
for(const key of ['collateral','liabilities','supply']){
 assert.deepEqual(Object.fromEntries(blend.before[key]),withdraw.result[key]);
}
assert.equal(run.all_assertions_passed,true);
assert.equal(run.assertions.length,174);
assert.equal(run.expected_vs_actual.length,33);
assert([...run.assertions,...run.expected_vs_actual].every(a=>a.passed===true));
assert.equal(run.verification.transactions.length,112);
assert(run.verification.transactions.every(t=>t.match));
for(const id of [firewall.contract_id,pool.contract_id])assert.equal(review[id].reviewer,review.reviewer);
assert.equal(review.guard,firewall.contract_id);
assert.deepEqual(review.reference,['10000000',String(review.expiry)]);
for(const [key,code] of Object.entries({normal:0,usdc:0,missing:5,stale:8,spike:12,thin:10}))
 assert.equal(blend.diagnostics[key].quote.code,code);
function checkFailure(label,events){
 const decoded=events.map(e=>xdr.DiagnosticEvent.fromXDR(e,'base64').event);
 if(label.startsWith('limit')){
  assert(decoded.some(e=>e.body.v0.topics[1]?.error?.contractCode===15 &&
   Address.contract(e.contractId.value).toString()===blend.receipts.deploy.result),label);
 }else{
  assert(events.some(e=>Buffer.from(e,'base64').includes('failed account authentication')),label);
 }
}
for(const action of ['Borrow','Withdraw']){
 assert.equal(blend.receipts[action.toLowerCase()].status,'SUCCESS');
 for(const prefix of ['direct','limit']){
  const label=prefix+action,r=blend.receipts[label];
  assert.equal(r.status,'FAILED');
  assert.deepEqual(r.after,blend.before);
  checkFailure(label,r.diagnostics);
 }
}
for(const label of ['pool','firewall','reference'])assert.equal(review.receipts[label].status,'SUCCESS');
for(const label of ['singleGuard','singleReference']){
 assert.equal(review.receipts[label].status,'FAILED');
 checkFailure(label,review.receipts[label].diagnostics);
}
const rows=run.transactions.filter(r=>r.tx_hash).map(r=>({...r,hash:r.tx_hash}));
for(const group of [blend,review])for(const [label,r] of Object.entries(group.receipts))rows.push({...r,label});
assert.equal(rows.length,131);
assert.equal(new Set(rows.map(r=>r.hash)).size,rows.length);
console.log('Recorded decisions, diagnostics and position checks passed');
async function live(){
 const s=new rpc.Server('https://soroban-testnet.stellar.org');
 for(let i=0;i<rows.length;i+=4)await Promise.all(rows.slice(i,i+4).map(async r=>{
  const t=await s.getTransaction(r.hash);
  assert.equal(t.status,r.status,r.label);
  assert.equal(t.ledger,r.ledger,r.label);
  if(r.hash===blend.receipts.upload.hash)
   assert.equal(Buffer.from(scValToNative(t.returnValue)).toString('hex'),uploaded,'live Blend upload hash');
  if(/^(limit|direct[A-Z]|single[A-Z])/.test(r.label))checkFailure(r.label,t.diagnosticEventsXdr.map(e=>e.toXDR('base64')));
 }));
 console.log('Verified',rows.length,'unique testnet transactions');
}
if(process.argv.includes('--live'))live().catch(e=>{console.error(e);process.exitCode=1});
