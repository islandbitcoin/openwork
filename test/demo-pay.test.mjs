import test from 'node:test'
import assert from 'node:assert/strict'
import {Fake} from './helpers/cashu.mjs'
import {dbFixture,exchange} from './helpers/campaign-ledger.mjs'
import {activateWalletLimit,campaignCheckout,fundingState} from '../src/campaign-pay.js'
import {demoFundingState,demoCheckout,demoCredit} from '../src/demo-pay.js'
async function setup(){
 const w=new Fake(),{db,d}=await dbFixture(w,{through:'0014.sql'}),env={DB:db,CAMPAIGN_ENABLED:'1',LIVE_PAYMENTS:'on',WALLET_KEY:'f3'.repeat(32)}
 const o={now:()=>w.now,walletFactory:()=>w,fetcher:exchange(w.now)}
 // Stub the venue verifier's private winner journal. Unlike 0015, the stub admits multiple
 // winners deliberately so this test checks the independent money-side global limit.
 d.exec('CREATE TABLE caracas_demo_winner(id TEXT PRIMARY KEY,worker TEXT NOT NULL REFERENCES workers);')
 const sql=q=>Object.values(d.prepare(q).get())[0]
 return {d,db,w,env,o,sql}
}
test('demo stays separate from paid poster seats, even when both requester and host check out',async()=>{
 const {d,db,w,env,o,sql}=await setup()
 assert.deepEqual(await demoFundingState(env),{status:'unpaid',unitSats:null,credited:false});assert.equal((await demoCheckout(env,o)).status,'unpaid');assert.equal(w.n,0)
 await assert.rejects(demoCheckout(env,{...o,create:true}),/ceiling/);assert.equal(w.n,0)
 await activateWalletLimit(env,o)
 const both=await Promise.all([campaignCheckout(env,{...o,create:true}),demoCheckout(env,{...o,create:true})])
 assert.equal(w.n,1)
 const camp=await campaignCheckout(env,{...o,create:true}),a=await demoCheckout(env,{...o,create:true,fetcher:()=>{throw Error('price immutable')}})
 assert.equal(camp.totalSats,76800);assert.equal(a.unitSats,1280);assert.equal(a.status,'unpaid');assert.equal(a.invoice,camp.invoice)
 assert.ok(both.some(b=>b.invoice===camp.invoice));const q=[...w.quotes.values()][0]
 const committed=()=>sql('SELECT sats FROM lifetime_committed')
 assert.equal(committed(),76845);assert.equal(sql('SELECT fees FROM wallet_pool'),180)
 d.exec("INSERT INTO caracas_demo_winner VALUES('first','a'),('second','b')")
 await assert.rejects(db.batch([demoCredit(db,'first')]),/not funded/)
 q.state='PAID';w.drop=true;assert.equal((await demoCheckout(env,o)).status,'confirming');w.drop=false
 assert.equal((await demoCheckout(env,o)).status,'funded');assert.equal(w.issues,1)
 assert.deepEqual(await demoFundingState(env),{status:'funded',unitSats:1280,credited:false})
 assert.equal((await fundingState(env)).status,'funded')
 assert.equal(sql("SELECT sum(amount) FROM wallet_proofs WHERE origin='bundle:demo'"),1280)
 assert.equal(sql("SELECT SUM(amount) FROM wallet_proofs WHERE origin='bundle:posters'"),64000)
 await db.batch([demoCredit(db,'first')]);await db.batch([demoCredit(db,'first')])
 await assert.rejects(db.batch([demoCredit(db,'second')]),/already claimed/)
 assert.deepEqual(await demoFundingState(env),{status:'funded',unitSats:1280,credited:true})
 assert.equal(sql('SELECT COUNT(*) FROM campaign_credit'),0);assert.equal(sql("SELECT sats FROM wallet_available WHERE worker='a'"),1280)
 assert.equal(sql("SELECT sats FROM wallet_available WHERE worker='b'"),0);assert.equal(committed(),65325)
 assert.equal(sql('SELECT COUNT(*) FROM wallet_payouts'),0);assert.equal(sql('SELECT fees FROM wallet_pool'),180+11520)
})
test('checked cap headroom includes the demo before anyone can see an invoice',async()=>{
 const {d,w,env,o,sql}=await setup();const {cap}=await activateWalletLimit(env,o)
 let left=cap-45-100
 for(let i=0;left>0;i++){const sats=Math.min(10000,left);d.prepare('INSERT INTO network_fee_reserves VALUES(?,?)').run('prior-'+i,sats);left-=sats}
 await assert.rejects(demoCheckout(env,{...o,create:true}),/cannot reserve/)
 assert.equal(sql('SELECT count(*) FROM bundle_deposits'),0);assert.equal(sql('SELECT count(*) FROM bundle_price'),0)
 assert.equal((await demoFundingState(env)).unitSats,null);assert.equal(w.issues,0)
})
test('lost provider creation response never generates a replacement payable invoice',async()=>{
 const {w,db,env,o,sql}=await setup()
 await activateWalletLimit(env,o)
 const create=w.createLockedMintQuote.bind(w)
 w.createLockedMintQuote=async(...args)=>{await create(...args);throw Error('Lost creation response')}
 await assert.rejects(campaignCheckout(env,{...o,create:true}),/Lost creation/)
 assert.equal(sql('SELECT count(*) FROM bundle_price'),1);assert.equal(sql('SELECT count(*) FROM bundle_deposits'),0)
 for(const f of [demoCheckout,campaignCheckout])for(const retry of [true,false]){
  const v=await f(env,{...o,create:retry});assert.equal(v.status,'confirming');assert.equal('invoice' in v,false)
 }
 assert.equal(w.n,1);assert.equal(w.issues,0);assert.equal(await db.prepare('SELECT sats FROM lifetime_committed').first('sats'),76845)
})
test('the right total in the wrong allocations cannot open either job or credit fees',async()=>{
 const {d,env,o,sql}=await setup()
 await activateWalletLimit(env,o)
 const x=await demoCheckout(env,{...o,create:true})
 assert.equal(x.campaignPrincipalSats+x.demoPrincipalSats+x.feePoolSats,x.invoiceSats)
 assert.equal(x.invoiceSats,x.totalSats)
 d.exec("UPDATE bundle_deposits SET state='minting',outputs_enc='fixture'")
 let v=x.invoiceSats
 for(let n=1;v;n*=2,v=Math.floor(v/2))if(v%2)d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) SELECT ?,id,?,'fixture','bundle:fees' FROM wallet_keysets LIMIT 1").run(crypto.randomUUID().padEnd(66,'0'),n)
 assert.throws(()=>d.exec("UPDATE bundle_deposits SET state='funded'"),/allocations do not match/)
 assert.equal(sql('SELECT fees FROM wallet_pool'),180)
 assert.equal(sql("SELECT count(*) FROM missions WHERE id LIKE 'demo:%' OR id LIKE 'campaign:%'"),0)
 assert.equal((await fundingState(env)).status,'confirming');assert.equal((await demoFundingState(env)).credited,false)
})
