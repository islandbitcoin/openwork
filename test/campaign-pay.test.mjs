import {completedPosters} from '../src/room.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {exchange,dbFixture} from './helpers/campaign-ledger.mjs'
import {Fake,invoice} from './helpers/cashu.mjs'
import {forge} from '../src/forge.js'
import {hashToCurve,pointFromHex,createBlindSignature,createDLEQProof} from '@cashu/cashu-ts'
import {activateWalletLimit,campaignRate,campaignCheckout,fundingState,campaignCredit} from '../src/campaign-pay.js'
import {campaignDenoms} from '../src/market-pay.js'
test('fresh agreeing BTC/USD trades, rounded-up placement and rounded-down lifetime ceiling',async()=>{
 const t=Date.now(),p=await campaignRate({now:()=>t,fetcher:exchange(t,{coin:'79999.99',kraken:'79999.99'})})
 assert.equal(p.unitSats,1251);assert.equal(p.totalSats,62550);assert.equal(p.cap,1250000)
 for(const e of [{coinAt:t-120001},{krakenAt:t-120001},{coinAt:t+5001},{kraken:'81000'},{coin:'-12'},{code:500}]){
  await assert.rejects(campaignRate({now:()=>t,fetcher:exchange(t,e)}))
 }
 for(const unit of [1,512,921,1251,1900,65535,100000]){
  const coins=campaignDenoms(50*unit,unit);assert.ok(coins.length<=1000);assert.equal(coins.reduce((a,b)=>a+b,0),50*unit)
  for(const k of new Set(coins))assert.equal(coins.filter(x=>x===k).length,50)
 }
})
test('operator activation frozen, existing liabilities and fees counted, no refill or public side effects',async()=>{
 const {d,db}=await dbFixture(new Fake()),env={DB:db},t=Date.now(),o={now:()=>t,fetcher:exchange(t)}
 assert.equal(d.prepare('SELECT sats FROM lifetime_limit').get().sats,10000)
 assert.equal((await fundingState(env)).status,'disabled');assert.equal((await campaignCheckout(env)).status,'disabled')
 await assert.rejects(activateWalletLimit(env,o));assert.equal(d.prepare('SELECT count(*) n FROM wallet_limits').get().n,0)
 env.CAMPAIGN_ENABLED='1';assert.equal((await campaignCheckout(env)).status,'unpaid')
 const cap=(await activateWalletLimit(env,o)).cap;assert.equal(cap,1280000)
 assert.equal((await activateWalletLimit(env,{fetcher:()=>{throw Error('must not re-price')}})).cap,cap)
 assert.throws(()=>d.exec('UPDATE wallet_limits SET cap=cap-1'));assert.throws(()=>d.exec('DELETE FROM wallet_limits'))
 assert.equal(d.prepare('SELECT sats FROM lifetime_committed').get().sats,45);assert.equal(d.prepare('SELECT SUM(amount) n FROM wallet_proofs').get().n,1000)
 assert.equal(d.prepare('SELECT fees FROM wallet_pool').get().fees,180);assert.equal(d.prepare('SELECT count(*) n FROM bundle_deposits').get().n,0)
})
test('actual cryptographic mock issuance funds 50 independent dollar credits, no unapproved credit or repeated earn',async()=>{
 const w=new Fake(),{d,db}=await dbFixture(w),env={DB:db,WALLET_KEY:'f3'.repeat(32),CAMPAIGN_ENABLED:'1',LIVE_PAYMENTS:'on'},o={now:()=>w.now,fetcher:exchange(w.now),walletFactory:()=>w}
 await activateWalletLimit(env,o)
 const x=await campaignCheckout(env,{...o,create:true});assert.equal(x.status,'unpaid');assert.equal(x.unitSats,1280);assert.equal(x.totalSats,76800);assert.equal(x.campaignSats,64000);assert.equal(x.demoSats,1280);assert.equal(x.feeSats,11520)
 const again=await campaignCheckout(env,{...o,create:true,fetcher:()=>{throw Error('frozen quote')}});assert.equal(again.invoice,x.invoice);assert.equal(w.n,1)
 let pub=await fundingState(env);assert.equal(pub.status,'unpaid');assert.equal('invoice' in pub,false)
 const cap=()=>d.prepare('SELECT sats FROM lifetime_committed').get().sats;assert.equal(cap(),76845)
 assert.throws(()=>d.exec("INSERT INTO campaign_credit VALUES('not-approved','a',1)"))
 w.quotes.get('q1').state='PAID';w.drop=true
 assert.equal((await campaignCheckout(env,o)).status,'confirming');w.drop=false
 assert.equal((await campaignCheckout(env,o)).status,'funded');assert.equal(w.issues,1)
 assert.equal(d.prepare("SELECT sum(amount) n FROM wallet_proofs WHERE origin='bundle:posters'").get().n,64000)
 assert.equal((await fundingState(env)).status,'funded');assert.equal((await campaignCheckout(env,o)).status,'funded');assert.equal(w.issues,1)
 const approve=i=>{
 const worker=i===0?'a':i===1?'b':'worker'+i;
 if(i>=2){d.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)').run(worker,worker);d.prepare('INSERT INTO caracas_members VALUES(?,1)').run(worker)}
 d.prepare("INSERT INTO caracas_captures(id,worker,state,taken,uploaded,digest,ai_consent)VALUES(?,?,'pass',1,2,?,1)").run('photo'+i,worker,'digest'+i)
 return db.batch([db.prepare("UPDATE caracas_captures SET state='approved' WHERE id=? AND state='pass'").bind('photo'+i),campaignCredit(db,'photo'+i)])
 }
 for(let i=0;i<50;i++)await approve(i)
 await db.batch([campaignCredit(db,'photo1')]);assert.equal(cap(),65325)
 assert.equal(d.prepare('SELECT sats FROM wallet_available WHERE worker=\'a\'').get().sats,1280)
 assert.equal(d.prepare("SELECT COUNT(*) n FROM submissions WHERE state='accepted'").get().n,50)
 await assert.rejects(async()=>await approve(50));assert.equal(d.prepare("SELECT count(*) n FROM campaign_credit").get().n,50)
 // Exercise the actual legacy payout integration against the same isolated signing keys.
 const paidInvoice=invoice(1280,w.now,88),spent=new Set();let melts=0
 const mint={
  restore:async()=>({outputs:[],signatures:[]}),
  getKeySets:async()=>({keysets:[{...w.k.toMintKeyset(),active:true}]}),
  createMeltQuoteBolt11:async({request})=>({quote:'payout-1',request,amount:1280,unit:'sat',fee_reserve:1,state:'UNPAID',expiry:Math.floor(w.now/1000)+3600}),
  meltBolt11:async({inputs,outputs})=>{
   melts++
   for(const p of inputs){
    const y=hashToCurve(new TextEncoder().encode(p.secret)),k=BigInt('0x'+Buffer.from(w.ks.privKeys[p.amount.toString()]).toString('hex'))
    assert.equal(y.multiply(k).toHex(true),p.C);assert.ok(!spent.has(p.secret));spent.add(p.secret)
   }
   let left=inputs.reduce((sum,p)=>sum+Number(p.amount.toString()),0)-1281;assert.ok(left>=0)
   const change=[]
   for(let v=1;left;v*=2,left=Math.floor(left/2))if(left%2){
    const o=outputs[change.length],B=pointFromHex(o.B_),priv=w.ks.privKeys[v],sig=createBlindSignature(B,priv,w.k.id),dleq=createDLEQProof(B,priv)
    change.push({id:w.k.id,amount:v,C_:sig.C_.toHex(true),dleq:{s:Buffer.from(dleq.s).toString('hex'),e:Buffer.from(dleq.e).toString('hex')}})
   }
   return {state:'PAID',quote:'payout-1',change}
  }
 }
 const ctx={id:'a',json:(o)=>Response.json(o),body:req=>req.json(),fail:(code,msg)=>{throw Error(msg)}}
 const call=(path,post)=>forge(new Request('https://local.test/api/wallet/'+path,{method:post?'POST':'GET',headers:{origin:'https://local.test'},...(post?{body:JSON.stringify({invoice:paidInvoice})}:{})}),env,ctx,{mint,now:()=>w.now})
 assert.equal((await (await call('balance')).json()).available,1280)
 const receipt=await (await call('pay',true)).json();assert.deepEqual(receipt,{state:'paid',amount:1280,fee:1})
 await assert.rejects(call('pay',true));assert.equal(melts,1);assert.equal((await (await call('balance')).json()).available,0)
 assert.ok(cap()>65325);assert.equal(d.prepare('SELECT fees FROM wallet_pool').get().fees,180+11520-1)
 assert.equal(d.prepare('SELECT count(*) n FROM wallet_payouts').get().n,1)
 const results=await completedPosters(db);assert.equal(results.length,50);assert.equal(results.filter(r=>r.status==='paid').length,1);assert.equal(results.find(r=>r.status==='paid').sats,1280)
 assert.equal(results.reduce((sum,r)=>sum+r.withdrawnSats,0),1280)

})
test('campaign invoice never reaches the caller if historical rewards and fees leave insufficient room',async()=>{
 const w=new Fake(),{d,db}=await dbFixture(w),env={DB:db,WALLET_KEY:'f3'.repeat(32),CAMPAIGN_ENABLED:'1',LIVE_PAYMENTS:'on'}
 const o={now:()=>w.now,fetcher:exchange(w.now),walletFactory:()=>w}
 const {cap}=await activateWalletLimit(env,o)
 const fee=d.prepare('INSERT INTO network_fee_reserves VALUES(?,?)')
 for(let i=0;i<125;i++)fee.run('seed'+i,10000)
 assert.equal(cap,1280000);await assert.rejects(campaignCheckout(env,{...o,create:true}),/reserve combined funding/)
 assert.equal(d.prepare('SELECT count(*) n FROM bundle_price').get().n,0)
 assert.equal(d.prepare('SELECT count(*) n FROM bundle_deposits').get().n,0)
 assert.equal((await fundingState(env)).unitSats,null)
 fee.run('last1',10000);fee.run('last2',10000);fee.run('last3',9955)
 assert.throws(()=>fee.run('overflow',1),/lifetime fee cap/)
 d.prepare("UPDATE missions SET budget=99 WHERE id='place'").run()
 assert.throws(()=>d.exec("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES('s','a','place',10,1,'{}','unique')"),/lifetime reward cap/)
})
test('bundle checkout is refused while payments are switched off; an existing invoice still syncs and settles',async()=>{
 const w=new Fake(),{d,db}=await dbFixture(w),env={DB:db,WALLET_KEY:'f3'.repeat(32),CAMPAIGN_ENABLED:'1',LIVE_PAYMENTS:'on'},o={now:()=>w.now,fetcher:exchange(w.now),walletFactory:()=>w}
 await activateWalletLimit(env,o)
 const rows=()=>d.prepare('SELECT (SELECT count(*) FROM bundle_price)+(SELECT count(*) FROM bundle_deposits) n').get().n
 for(const LIVE_PAYMENTS of [undefined,'off','','ON']){
  await assert.rejects(campaignCheckout({...env,LIVE_PAYMENTS},{...o,create:true}),e=>e.status===503&&/switched off/.test(e.message))
  assert.equal(rows(),0);assert.equal(w.n,0)
 }
 // The switch alone decides: an empty fee pool does not block the funding that refills it.
 d.prepare('UPDATE wallet_pool SET fees=0 WHERE id=1').run()
 env.LIVE_PAYMENTS='pilot'
 const x=await campaignCheckout(env,{...o,create:true});assert.equal(x.status,'unpaid');assert.ok(x.invoice)
 env.LIVE_PAYMENTS='off'
 assert.equal((await campaignCheckout(env,{...o,create:true})).invoice,x.invoice);assert.equal(w.n,1)
 w.quotes.get('q1').state='PAID';assert.equal((await campaignCheckout(env,o)).status,'funded')
})
