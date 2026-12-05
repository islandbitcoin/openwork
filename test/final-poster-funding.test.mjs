import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {Fake} from './helpers/cashu.mjs'
import {exchange,dbFixture} from './helpers/campaign-ledger.mjs'
import {activateWalletLimit,campaignCheckout,fundingState,finalPosterFunding,expandTo250} from '../src/campaign-pay.js'
test('one additional invoice funds exactly 100 posters only after spendable ecash is verified',async()=>{
 const w=new Fake(),{db,d}=await dbFixture(w,{through:"0032.sql"}),env={DB:db,WALLET_KEY:'f3'.repeat(32),CAMPAIGN_ENABLED:'1'},o={now:()=>w.now,fetcher:exchange(w.now),walletFactory:()=>w,payoutsReady:async()=>true}
 await activateWalletLimit(env,o);await campaignCheckout({...env,LIVE_PAYMENTS:'on'},{...o,create:true});w.quotes.get('q1').state='PAID';await campaignCheckout(env,o)
 const committed=()=>d.prepare('SELECT sats FROM lifetime_committed').get().sats,base=committed(),unit=(await fundingState(env)).unitSats
 const q=await finalPosterFunding(env,{...o,create:true});assert.equal(q.status,'unpaid');assert.equal((await finalPosterFunding(env,{...o,create:true})).invoice,q.invoice);assert.equal(w.n,2);assert.equal(w.quotes.get('q2').amount,unit*100);assert.equal(committed(),base+unit*100);assert.equal((await fundingState(env)).totalSats,unit*50)
 w.quotes.get('q2').state='PAID';await finalPosterFunding(env,o);assert.equal((await fundingState(env)).totalSats,unit*150);assert.equal(d.prepare("SELECT budget FROM missions WHERE id='campaign:caracas-50-v1'").get().budget,150*unit);assert.equal(committed(),base+unit*100);assert.equal((await finalPosterFunding(env,{...o,create:true})).status,'funded')
 assert.equal(await expandTo250(env,o),undefined)
 d.exec('INSERT INTO poster_250_intent VALUES(1)')
 // H3: with no working withdrawal route (no LIVE_PAYMENTS here) no expansion invoice opens.
 assert.equal(await expandTo250(env,{...o,payoutsReady:undefined}),undefined);assert.equal(d.prepare('SELECT count(*) n FROM poster_250').get().n,0)
 const extra=await expandTo250(env,o);assert.equal(extra.status,'unpaid');assert.equal((await expandTo250(env,o)).invoice,extra.invoice)
 assert.equal(w.quotes.get('q3').amount,unit*100);assert.equal(d.prepare('SELECT seat_cap FROM caracas_job').get().seat_cap,50)
 w.quotes.get('q3').state='PAID';await expandTo250(env,o)
 assert.equal((await fundingState(env)).totalSats,unit*250);assert.equal(d.prepare('SELECT seat_cap FROM caracas_job').get().seat_cap,51)
 assert.equal(await expandTo250(env,o),undefined);assert.equal(w.n,3)
 for(let i=0;i<53;i++){const id='worker'+i;d.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)').run(id,id);d.prepare('INSERT INTO caracas_members VALUES(?,1)').run(id)}
 const participants=()=>d.prepare('SELECT count(*) n FROM caracas_members').get().n
 assert.equal(participants(),51)
 const reserved=committed()
 d.exec(fs.readFileSync(new URL('../migrations/0033.sql',import.meta.url),'utf8'))
 assert.equal(participants(),51)
 for(let i=0;i<53;i++)d.prepare('INSERT OR IGNORE INTO caracas_members VALUES(?,1)').run('worker'+i)
 assert.equal(participants(),55) // includes the two original fixture participants
 assert.equal(committed(),reserved);assert.equal((await fundingState(env)).totalSats,unit*250)
})
