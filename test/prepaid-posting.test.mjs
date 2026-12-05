// End to end against a local signing mint. No public network or wallet is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import {market} from '../src/market.js'
import {dbFixture} from './helpers/campaign-ledger.mjs'
import {Fake} from './helpers/cashu.mjs'
test('a saved 2,100-sat job can be prepaid alongside 2,001 sats in outstanding invoices, published, and paid to its worker once',async()=>{
 const mint=new Fake(),{db,d}=await dbFixture(mint)
 const origin='https://openwork.invalid',env={DB:db,WALLET_KEY:'f3'.repeat(32)}
 const fails=(code,message)=>{throw Object.assign(Error(message),{status:code})}
 async function call(worker,path,body){
  const req=new Request(origin+'/api/market'+path,{method:body==null?'GET':'POST',headers:{origin,'x-ow-work-enabled':'yes'}})
  return market(req,env,{id:worker,payoutsReady:async()=>true,json:o=>o,body:async()=>body,fail:fails},{walletFactory:()=>mint,now:()=>mint.now})
 }
 const draft=(worker,reward)=>call(worker,'',{title:'Public notice',details:'Photograph the posted notice.',reward,requestKey:crypto.randomUUID()})
 const other=await draft('b',2001);assert.equal((await call('b','/'+other.id+'/checkout',{})).status,'unpaid')
 const t=await draft('a',2100),path='/'+t.id
 assert((await call('a','')).mine.some(x=>x.id===t.id&&x.state==='draft'))
 const [invoice,retry]=await Promise.all([call('a',path+'/checkout',{}),call('a',path+'/checkout',{})])
 assert.equal(invoice.status,'unpaid');assert.equal(retry.invoice,invoice.invoice)
 assert(!(await call('b','')).tasks.some(x=>x.id===t.id))
 await assert.rejects(call('b',path+'/checkout',{}),{status:404})
 const q=[...mint.quotes.values()].find(x=>x.request===invoice.invoice);q.state='PAID'
 assert.deepEqual(await call('a',path+'/sync',{}),{status:'funded'})
 assert.equal((await call('b','')).tasks.filter(x=>x.id===t.id&&x.reward===2100).length,1)
 assert.equal((await call('b',path+'/claim',{})).state,'claimed')
 const submitted=await call('b',path+'/submit',{text:'The public notice is posted.'})
 const review={submission:submitted.submission.id,decision:'accept'}
 assert.equal((await call('a',path+'/review',review)).state,'completed')
 assert.equal((await call('a',path+'/review',review)).state,'completed')
 assert.equal(d.prepare("SELECT sats FROM wallet_available WHERE worker='b'").get().sats,2100)
 assert.equal(d.prepare('SELECT count(*) n FROM wallet_payouts').get().n,0)
 assert.equal(d.prepare('SELECT state FROM market_deposits WHERE task=?').get(other.id).state,'open')
})
