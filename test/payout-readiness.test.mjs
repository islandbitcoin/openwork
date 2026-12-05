// Audit H3 acceptance: new paid work needs a working withdrawal route, while
// money and work already in the system keep their path out. Everything runs
// against in-memory SQLite and the local fake signing mint. No network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {hashToCurve,createBlindSignature,createDLEQProof,pointFromHex} from '@cashu/cashu-ts'
import {market} from '../src/market.js'
import {marketWork} from '../src/market-work.js'
import {forge,MAX_EXCESS} from '../src/forge.js'
import {payoutsReady,isReady,MIN_FEE_POOL_AT_CHECKOUT,PAYOUTS_UNAVAILABLE} from '../src/payout-access.js'
import {dbFixture} from './helpers/campaign-ledger.mjs'
import {Fake,invoice} from './helpers/cashu.mjs'

const origin='https://openwork.invalid',reward=2100
const fails=(status,message)=>{throw Object.assign(Error(message),{status})}
const status=p=>p.then(()=>200,e=>{if(!e.status)throw e;return e.status})

// The same ledger as dbFixture, without the launch wallet funding.
async function unfundedFixture(w){
 const d=new DatabaseSync(':memory:')
 for(const f of fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())d.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'))
 const db={prepare(sql){const s=d.prepare(sql);const b=(...v)=>({bind:b,all:async()=>({results:s.all(...v)}),first:async k=>{const row=s.get(...v);return k?row?.[k]:row},run:()=>s.run(...v)});return b()},
  async batch(items){d.exec('BEGIN');try{const r=[];for(const i of items)r.push(i.run());d.exec('COMMIT');return r}catch(e){d.exec('ROLLBACK');throw e}}}
 d.prepare("INSERT INTO wallet_keysets VALUES(?,'sat',0,?,1)").run(w.k.id,JSON.stringify(w.k.keys))
 d.exec("INSERT INTO workers(id,token_hash,created) VALUES('a','a',1),('b','b',1)")
 return {d,db}
}

// A melt stub that verifies each spent note against the fake mint's keys and
// returns signed change, as the campaign payout test does.
function meltMint(w,amount){
 const spent=new Set()
 return {
  restore:async()=>({outputs:[],signatures:[]}),
  getKeySets:async()=>({keysets:[{...w.k.toMintKeyset(),active:true}]}),
  createMeltQuoteBolt11:async({request})=>({quote:'payout-1',request,amount,unit:'sat',fee_reserve:1,state:'UNPAID',expiry:Math.floor(w.now/1000)+3600}),
  meltBolt11:async({inputs,outputs})=>{
   for(const p of inputs){
    const y=hashToCurve(new TextEncoder().encode(p.secret)),k=BigInt('0x'+Buffer.from(w.ks.privKeys[p.amount.toString()]).toString('hex'))
    assert.equal(y.multiply(k).toHex(true),p.C);assert.ok(!spent.has(p.secret));spent.add(p.secret)
   }
   let left=inputs.reduce((s,p)=>s+Number(p.amount.toString()),0)-amount-1;assert.ok(left>=0)
   const change=[]
   for(let v=1;left;v*=2,left=Math.floor(left/2))if(left%2){
    const o=outputs[change.length],B=pointFromHex(o.B_),priv=w.ks.privKeys[v],sig=createBlindSignature(B,priv,w.k.id),dleq=createDLEQProof(B,priv)
    change.push({id:w.k.id,amount:v,C_:sig.C_.toHex(true),dleq:{s:Buffer.from(dleq.s).toString('hex'),e:Buffer.from(dleq.e).toString('hex')}})
   }
   return {state:'PAID',quote:'payout-1',change}
  }
 }
}

async function scenario(kind){
 const mint=new Fake(),{db,d}=kind==='unfunded'?await unfundedFixture(mint):await dbFixture(mint)
 const env={DB:db,WALLET_KEY:'f3'.repeat(32),LIVE_PAYMENTS:'on'}
 // Before the condition: deposits, claims and submissions that already exist,
 // including any made before this gate was released.
 let ready=async()=>true
 const call=(worker,path,body)=>market(new Request(origin+'/api/market'+path,{method:body==null?'GET':'POST',headers:{origin,'x-ow-work-enabled':'yes'}}),env,
  {id:worker,payoutsReady:o=>ready(o),json:o=>o,body:async()=>body,fail:fails},{walletFactory:()=>mint,now:()=>mint.now})
 const draft=async()=>(await call('a','',{title:'Public notice',details:'Photograph the posted notice.',reward,requestKey:crypto.randomUUID()})).id
 const markPaid=inv=>{[...mint.quotes.values()].find(q=>q.request===inv).state='PAID'}
 const prepay=async id=>{const bill=await call('a','/'+id+'/checkout',{});markPaid(bill.invoice);return call('a','/'+id+'/sync',{})}
 const submittedTask=await draft();assert.deepEqual(await prepay(submittedTask),{status:'funded'})
 assert.equal((await call('b','/'+submittedTask+'/claim',{})).state,'claimed')
 const attempt=await call('b','/'+submittedTask+'/submit',{text:'The public notice is posted.'})
 const openTask=await draft(),bill=await call('a','/'+openTask+'/checkout',{});assert.equal(bill.status,'unpaid')
 const unclaimedTask=await draft();assert.deepEqual(await prepay(unclaimedTask),{status:'funded'})
 const freshTask=await draft()

 // The condition. From here on the production check decides.
 if(kind==='paused')env.LIVE_PAYMENTS='off'
 if(kind==='exhausted')d.exec('UPDATE wallet_pool SET fees=0 WHERE id=1')
 ready=o=>payoutsReady(env,o)
 const enabled=kind==='enabled'
 assert.equal(await payoutsReady(env),enabled,kind)
 assert.equal(await payoutsReady(env,{reward}),enabled,kind)

 // A NEW checkout opens an invoice only when withdrawals work.
 const checkout=call('a','/'+freshTask+'/checkout',{})
 if(enabled)assert.equal((await checkout).status,'unpaid')
 else await assert.rejects(checkout,{status:503,message:PAYOUTS_UNAVAILABLE})
 assert.equal(d.prepare('SELECT count(*) n FROM market_deposits WHERE task=?').get(freshTask).n,enabled?1:0,kind)

 // A NEW claim is accepted only when withdrawals work.
 assert.equal(await status(call('b','/'+unclaimedTask+'/claim',{})),enabled?200:503,kind)
 assert.equal(d.prepare('SELECT count(*) n FROM market_attempts WHERE task=?').get(unclaimedTask).n,enabled?1:0,kind)

 // An invoice that already exists is returned again and still syncs once paid.
 assert.equal((await call('a','/'+openTask+'/checkout',{})).invoice,bill.invoice,kind)
 markPaid(bill.invoice)
 assert.deepEqual(await call('a','/'+openTask+'/sync',{}),{status:'funded'},kind)

 // Work already submitted is still reviewed and credited.
 assert.equal((await call('a','/'+submittedTask+'/review',{submission:attempt.submission.id,decision:'accept'})).state,'completed',kind)
 assert.equal(d.prepare("SELECT sats FROM wallet_available WHERE worker='b'").get().sats,reward,kind)

 // Withdrawal of the earned credit.
 if(kind==='paused')env.LIVE_PAYMENTS='on' // payments resume; the credit is still there to withdraw
 const ctx={id:'b',json:(o,s=200)=>Response.json(o,{status:s}),body:r=>r.json(),fail:fails}
 const pay=()=>forge(new Request(origin+'/api/wallet/pay',{method:'POST',headers:{origin},body:JSON.stringify({invoice:invoice(reward,mint.now,77)})}),env,ctx,{mint:meltMint(mint,reward),now:()=>mint.now})
 if(enabled||kind==='paused'){
  const receipt=await (await pay()).json()
  assert.deepEqual(receipt,{state:'paid',amount:reward,fee:1},kind)
  assert.equal(d.prepare("SELECT sats FROM wallet_available WHERE worker='b'").get().sats,0,kind)
 }else{
  // No route out yet: the request is refused and the credit stays intact.
  assert.equal(await status(pay()),409,kind)
  assert.equal(d.prepare("SELECT sats FROM wallet_available WHERE worker='b'").get().sats,reward,kind)
  assert.equal(d.prepare('SELECT count(*) n FROM wallet_payouts').get().n,0,kind)
 }
}

for(const kind of ['enabled','paused','unfunded','exhausted'])
 test(`deposit through withdrawal with payouts ${kind}: new checkout and claim gated, existing invoice syncs, submitted work settles`,()=>scenario(kind))

test('readiness thresholds: live payments, funded wallet, unspent proof, fee pool and capacity',async()=>{
 assert.equal(MIN_FEE_POOL_AT_CHECKOUT,MAX_EXCESS)
 const mint=new Fake(),{d,db}=await dbFixture(mint),env={DB:db,LIVE_PAYMENTS:'on'}
 assert.equal(await payoutsReady(env),true)
 assert.equal(await payoutsReady({...env,LIVE_PAYMENTS:'pilot'}),true)
 for(const LIVE_PAYMENTS of [undefined,'off','','ON'])assert.equal(await payoutsReady({...env,LIVE_PAYMENTS}),false)
 const room=d.prepare('SELECT (SELECT sats FROM lifetime_limit)-(SELECT sats FROM lifetime_committed) n').get().n
 assert.equal(await payoutsReady(env,{reward:room}),true)
 assert.equal(await payoutsReady(env,{reward:room+1}),false)
 for(const reward of [0,-1,1.5,'5',null])assert.equal(await payoutsReady(env,{reward}),false)
 d.exec(`UPDATE wallet_pool SET fees=${MIN_FEE_POOL_AT_CHECKOUT-1} WHERE id=1`)
 assert.equal(await payoutsReady(env),true) // a claim needs only a non-empty pool
 assert.equal(await payoutsReady(env,{reward:1}),false) // a checkout needs one maximum fee hold
 d.exec(`UPDATE wallet_pool SET fees=${MIN_FEE_POOL_AT_CHECKOUT} WHERE id=1`)
 assert.equal(await payoutsReady(env,{reward:1}),true)
})

test('the gate fails closed when the readiness check is absent, throws or answers anything but true',async()=>{
 assert.equal(await isReady(undefined),false)
 assert.equal(await isReady(null),false)
 assert.equal(await isReady(async()=>{throw Error('database unavailable')}),false)
 for(const answer of ['yes',1,{},undefined])assert.equal(await isReady(async()=>answer),false)
 assert.equal(await isReady(async()=>true),true)

 const mint=new Fake(),{d,db}=await dbFixture(mint),env={DB:db,WALLET_KEY:'f3'.repeat(32),LIVE_PAYMENTS:'on'}
 assert.equal(await payoutsReady(env),true) // the ledger itself is ready; only the caller omits the check
 const c=(id,extra={})=>({id,json:o=>o,body:async()=>({}),fail:fails,...extra})
 const req=path=>new Request(origin+'/api/market'+path,{method:'POST',headers:{origin,'x-ow-work-enabled':'yes'}})
 const call=(id,path,body,extra)=>market(new Request(origin+'/api/market'+path,{method:body==null?'GET':'POST',headers:{origin,'x-ow-work-enabled':'yes'}}),env,{...c(id,extra),body:async()=>body},{walletFactory:()=>mint,now:()=>mint.now})
 const ok={payoutsReady:async()=>true}
 const task=(await call('a','',{title:'Public notice',details:'Photograph the posted notice.',reward,requestKey:crypto.randomUUID()},ok)).id
 for(const extra of [{},{payoutsReady:async()=>{throw Error('down')}},{payoutsReady:'true'}]){
  await assert.rejects(call('a','/'+task+'/checkout',{},extra),{status:503,message:PAYOUTS_UNAVAILABLE})
 }
 assert.equal(d.prepare('SELECT count(*) n FROM market_deposits').get().n,0)
 // Publish it with a ready check, then claims without one are refused.
 const bill=await call('a','/'+task+'/checkout',{},ok);[...mint.quotes.values()].find(q=>q.request===bill.invoice).state='PAID'
 assert.deepEqual(await call('a','/'+task+'/sync',{},{}),{status:'funded'}) // sync is never gated
 for(const extra of [{},{payoutsReady:async()=>{throw Error('down')}}])
  await assert.rejects(marketWork(req('/'+task+'/claim'),env,c('b',extra),task,'claim'),{status:503,message:PAYOUTS_UNAVAILABLE})
 assert.equal(d.prepare('SELECT count(*) n FROM market_attempts').get().n,0)
 assert.equal((await marketWork(req('/'+task+'/claim'),env,c('b',ok),task,'claim')).state,'claimed')
})

test('the requester and the worker see the pause in English and Spanish',async()=>{
 const {translate}=await import('../public/language.js')
 const es='Los retiros no están disponibles por ahora. Inténtalo más tarde.'
 assert.equal(translate(PAYOUTS_UNAVAILABLE,'es'),es)
 assert.equal(translate(es,'en'),PAYOUTS_UNAVAILABLE)
})
