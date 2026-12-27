'use strict';
// Run only after the isolated --fresh-build scenarios finish.
const {rpc,Networks,Keypair,TransactionBuilder,Address,Contract,authorizeEntry,nativeToScVal:v}=require('@stellar/stellar-sdk');
const fs=require('node:fs'),assert=require('node:assert/strict');
const dir='evidence/testnet-review/',file=dir+'review.json';
const run=JSON.parse(fs.readFileSync(dir+'testnet_e2e.json'));
const original=require('../evidence/testnet_e2e.json');
const {firewall,pool_protected:pool,assets}=run.contracts;
const keys=JSON.parse(fs.readFileSync('testnet-keys/fresh-build/keys.json')).keys;
const admin=Keypair.fromSecret(keys.admin),second=Keypair.fromSecret(keys.liquidator);
const reviewer=second.publicKey(),networkPassphrase=Networks.TESTNET;
const s=new rpc.Server('https://soroban-testnet.stellar.org');
const addr=x=>new Address(x).toScVal();
const data=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{reviewer,receipts:{}};
const save=()=>fs.writeFileSync(file,JSON.stringify(data,null,2)+'\n');
async function main(){
 assert(run.all_assertions_passed);
 assert.equal(run.accounts.admin.public_key,admin.publicKey());
 assert.equal(data.reviewer,reviewer);
 for(const {contract_id:id} of [firewall,pool]){
  assert(!JSON.stringify(original.contracts).includes(id));
  if(!data[id])data[id]={};
 }
 async function invoke(label,id,method,args,sign=true){
  if(data.receipts[label]){assert.equal(data.receipts[label].id,id);return}
  const raw=new TransactionBuilder(await s.getAccount(admin.publicKey()),{fee:'100000',networkPassphrase})
   .addOperation(new Contract(id).call(method,...args)).setTimeout(120).build();
  const sim=await s.simulateTransaction(raw);
  assert(!sim.error,sim.error);
  const auth=sim.result.auth;
  assert.equal(auth.length,2);
  const i=auth.findIndex(e=>e.credentials.type.startsWith('sorobanCredentialsAddress'));
  assert.equal(Address.fromScAddress(auth[i].credentials.value.address).toString(),reviewer);
  if(sign)auth[i]=await authorizeEntry(auth[i],second,sim.latestLedger+100,networkPassphrase);
  const tx=rpc.assembleTransaction(raw,sim).build();
  tx.sign(admin);
  const sub=await s.sendTransaction(tx);
  assert.equal(sub.status,'PENDING');
  const got=await s.pollTransaction(sub.hash,{attempts:30});
  console.log(label,got.status,sub.hash);
  const diagnostics=(got.diagnosticEventsXdr||[]).map(e=>e.toXDR('base64'));
  data.receipts[label]={id,method,sign,hash:sub.hash,ledger:got.ledger,status:got.status,diagnostics:sign?[]:diagnostics};save();
  assert.equal(got.status,sign?'SUCCESS':'FAILED');
 }
 for(const [label,id] of [['firewall',firewall.contract_id],['pool',pool.contract_id]]){
  await invoke(label,id,'enable_review',[addr(reviewer)]);
  data[id].reviewer=(await s.queryContract(id,'reviewer',{},networkPassphrase)).result;
  assert.equal(data[id].reviewer,reviewer);save();
 }
 const fw=firewall.contract_id;
 data.expiry??=Math.floor(Date.now()/1000)+86400;save();
 const reference=p=>[addr(assets.usdc.sac),v(BigInt(p),{type:'i128'}),v(BigInt(data.expiry),{type:'u64'})];
 await invoke('reference',fw,'set_reference',reference(10000000));
 await invoke('singleReference',fw,'set_reference',reference(20000000),false);
 await invoke('singleGuard',pool.contract_id,'set_guard',[addr(reviewer)],false);
 const query=async(id,m,a={})=>(await s.queryContract(id,m,a,networkPassphrase)).result;
 data.guard=await query(pool.contract_id,'guard');
 data.reference=(await query(fw,'reference',{asset:assets.usdc.sac})).map(String);
 assert.equal(data.guard,fw);
 assert.deepEqual(data.reference,['10000000',String(data.expiry)]);save();
}
main().catch(e=>{console.error(e.message.slice(0,500));process.exitCode=1});
