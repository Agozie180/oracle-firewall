const {rpc,Networks,Asset,Address,Keypair,Operation,TransactionBuilder,contract,nativeToScVal:v,scValToNative:n,Contract,xdr}=require('@stellar/stellar-sdk');
const fs=require('node:fs'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const networkPassphrase=Networks.TESTNET,rpcUrl='https://soroban-testnet.stellar.org',s=new rpc.Server(rpcUrl);
const pool='CCEBVDYM32YNYCVNRXQKDFFPISJJCV557CDZEIRBEE4NCV4KHPQ44HGF',feed='CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63',xlm=Asset.native().contractId(networkPassphrase),usdc='CAQCFVLOBK5GIULPNZRGATJJMIZL5BSP7X5YJVMGCPTUEPFM4AVSRCJU';
const read=async(id,m,a={})=>(await s.queryContract(id,m,a,networkPassphrase)).result;
const last=t=>read(feed,'lastprice',{asset:{tag:'Other',values:[t]}});
// Never append new calls to the historical review or reuse its owner.
const dir='evidence/renewal/', file=dir+'blend.json', secret='testnet-keys/renewal.secret';
const stringify=x=>JSON.stringify(x,(_,a)=>typeof a==='bigint'?a.toString():a,2)+'\n';
const log=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{networkPassphrase,pool,feed,xlm,usdc,receipts:{}};
const save=()=>fs.writeFileSync(file,stringify(log));
const wasm=fs.readFileSync('target/wasm32v1-none/release/blend_vault.wasm');
const hash=crypto.createHash('sha256').update(wasm).digest();
const addr=x=>new Address(x).toScVal(), num=(x,type='i128')=>v(BigInt(x),{type});
async function main(){
 const mode=process.argv[2];
 assert(['--deploy','--renew','--scenarios','--lend'].includes(mode),'Choose --deploy, --renew, --lend or --scenarios');
 assert.equal(hash.toString('hex'),fs.readFileSync(dir+'vault.sha256','utf8').split(/\s+/)[0]);
 if(mode!=='--deploy')assert(log.receipts.deploy && fs.existsSync(secret),'Deploy the renewable vault first');
 fs.mkdirSync('testnet-keys',{recursive:true});
 if(log.owner)assert(fs.existsSync(secret),'Missing renewal owner');
 if(!fs.existsSync(secret))fs.writeFileSync(secret,Keypair.random().secret(),{flag:'wx'});
 const key=Keypair.fromSecret(fs.readFileSync(secret,'utf8')), owner=key.publicKey();
 if(log.owner)assert.equal(log.owner,owner);
 log.owner=owner;
 if(log.sha256)assert.equal(hash.toString('hex'),log.sha256);
 log.sha256=hash.toString('hex');save();
 try{await s.getAccount(owner)}catch{
 const r=await fetch('https://friendbot.stellar.org/?addr='+owner);
 assert(r.ok,'friendbot '+r.status);
 }
 const build=async op=>new TransactionBuilder(await s.getAccount(owner),{fee:'10000',networkPassphrase}).addOperation(op).setTimeout(120).build();
 async function send(label,op,classic=false){
  if(log.receipts[label])return;
  const raw=await build(op);
  let tx=raw;
  if(!classic){
   const sim=await s.simulateTransaction(raw);
   if(sim.error)throw Error(label+' '+sim.error.slice(0,400));
   tx=rpc.assembleTransaction(raw,sim).build();
  }
  tx.sign(key);
  const sub=await s.sendTransaction(tx);
  assert.equal(sub.status,'PENDING',label+' '+sub.status);
  const got=await s.pollTransaction(sub.hash,{attempts:30});
  console.log(label,sub.hash,got.status);
  assert.equal(got.status,'SUCCESS');
  log.receipts[label]={hash:sub.hash,ledger:got.ledger,status:got.status,result:got.returnValue?n(got.returnValue):null};save();
 }
 const [code,issuer]=(await read(usdc,'name')).split(':');
 const token=new Asset(code,issuer);
 assert.equal(token.contractId(networkPassphrase),usdc);
 await send('trust',Operation.changeTrust({asset:token}),true);
 await send('upload',Operation.uploadContractWasm({wasm}));
 assert.equal(Buffer.from(Object.values(log.receipts.upload.result)).toString('hex'),log.sha256);
 if(!log.config){
  const q=await last('XLM');
  assert.equal(await read(feed,'decimals'),14);
  log.initial=q;
  log.config={owner,pool,feed,xlm,usdc,anchor:String(q.price/10000000n),expires:String(q.timestamp+86400n)};save();
 }
 const c=log.config;
 const config=xdr.ScVal.scvMap(Object.entries({owner:addr(owner),pool:addr(pool),feed:addr(feed),xlm:addr(xlm),usdc:addr(usdc),anchor:num(c.anchor),expires:num(c.expires,'u64')}).sort(([a],[b])=>a.localeCompare(b)).map(([k,val])=>new xdr.ScMapEntry({key:xdr.ScVal.scvSymbol(k),val})));
 await send('deploy',Operation.createCustomContract({address:new Address(owner),wasmHash:hash,salt:crypto.randomBytes(32),constructorArgs:[config]}));
 const vault=log.receipts.deploy.result;
 const reference=async()=>Array.from(await read(vault,'reference'),String);
 const before=await reference();
 assert.equal(before[0],c.anchor);
 if(mode==='--deploy'){
  console.log('Vault',vault,'reference',before);
  return;
 }
 if(mode==='--renew'){
  const expires=Number((await last('XLM')).timestamp)+86400;
  assert(Number.isSafeInteger(expires) && expires>Number(before[1]),'Expiry must advance');
  await send('renew_'+expires,new Contract(vault).call('renew',num(expires,'u64')));
  assert.deepEqual(await reference(),[c.anchor,String(expires)]);
  return;
 }
 const execute=(a,b)=>new Contract(vault).call('execute',v(a,{type:'u32'}),num(b));
 await send('collateral',execute(2,1000000000));
 await send('borrow',execute(4,10000000));
 await send('withdraw',execute(3,10000000));
 const inspect=async(ticker,anchor,max_age,min_cash)=>read(vault,'inspect',{ticker,anchor:BigInt(anchor),max_age:BigInt(max_age),min_cash:BigInt(min_cash)});
 log.diagnostics??={};
 for(const [test,t,a,age,cash,code] of [
  ['normal','XLM',c.anchor,900,1000000000,0],
  ['usdc','USDC',10000000,900,1000000000,0],
  ['missing','NOFEED',c.anchor,900,0,5],
  ['stale','XLM',c.anchor,0,0,8],
  ['spike','XLM',Math.floor(Number(c.anchor)/2),900,0,12],
  ['thin','XLM',c.anchor,900,10n**22n,10]]){
  if(log.diagnostics[test])continue;
  const quote=await inspect(t,a,age,cash);
  console.log(test,quote);
  assert.equal(quote.code,code);
  log.diagnostics[test]={ticker:t,anchor:a,max_age:age,min_cash:cash,quote};save();
 }
 const position=()=>read(pool,'get_positions',{address:vault});
 if(!log.before){log.before=await position();save()}
 const spec=mode==='--scenarios' ? (await contract.Client.from({contractId:pool,rpcUrl,networkPassphrase,publicKey:owner})).spec : null;
 for(const [action,amount] of [[4,40000000],[3,800000000]]){
  for(const direct of (mode==='--lend' ? [false] : [false,true])){
   const label=(direct?'direct':'limit')+(action===4?'Borrow':'Withdraw');
   if(log.receipts[label])continue;
   // A rejected invocation has no estimated resources. Estimate using a
   // small valid call to the same method on this test position.
   const op=direct?new Contract(pool).call('submit',...spec.funcArgsToScVals('submit',{
    from:vault,spender:owner,to:owner,requests:[{request_type:action,address:action===4?usdc:xlm,amount:1000000n}]
   })):execute(action,amount);
   const raw=await build(op);
   const sim=await s.simulateTransaction(raw);
   let estimate=sim;
   if(!direct){
    console.log(label,sim.error);
    assert.match(sim.error,/Contract, #15\b/);
    estimate=await s.simulateTransaction(await build(execute(action,1000000)));
    const auth=estimate.result.auth;
    assert.equal(auth.length,1);
    assert.equal(auth[0].credentials.type,'sorobanCredentialsSourceAccount');
    auth[0].rootInvocation.function.value.args[1]=num(amount);
    const nested=auth[0].rootInvocation.subInvocations;
    assert.equal(nested.length,1);
    const request=nested[0].function.value.args[3].vec[0].map;
    request.find(e=>n(e.key)==='amount').val=num(amount);
   }else{
    assert(!sim.error,sim.error);
    const required=sim.result.auth.map(a=>a.credentials.type.startsWith('sorobanCredentialsAddress')?Address.fromScAddress(a.credentials.value.address).toString():a.credentials.type);
    console.log('required',required);
    assert(required.includes(vault));
   }
   const tx=rpc.assembleTransaction(raw,estimate).build();
   tx.sign(key);
   const sub=await s.sendTransaction(tx);
   console.log(label,sub.status,sub.hash);
   assert.equal(sub.status,'PENDING');
   const got=await s.pollTransaction(sub.hash,{attempts:30});
   const after=await position();
   const diagnostics=(got.diagnosticEventsXdr||[]).map(e=>e.toXDR('base64'));
   log.receipts[label]={hash:sub.hash,ledger:got.ledger,status:got.status,simulation:sim.error||'vault authorization required',after,diagnostics};save();
   assert.equal(got.status,'FAILED');
   assert.equal(stringify(log.before),stringify(after));
  }
 }
}
main().catch(e=>{console.error(e.message.slice(0,600));process.exitCode=1});
