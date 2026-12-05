import test from 'node:test'
import {assertVenueCount} from './helpers/venue-approvals.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {Fake} from './helpers/cashu.mjs'
import {exchange,dbFixture} from './helpers/campaign-ledger.mjs'
import {activateWalletLimit} from '../src/campaign-pay.js'
import {roomFunding,roomStatus,roomWork,completedPosters} from '../src/room.js'
import {league} from '../src/league.js'
const jpg=fs.readFileSync(new URL('./posters.test.mjs',import.meta.url),'utf8').match(/const jpeg='([^']+)'/)[1]
function frame(i){const a=Buffer.from(jpg,'base64');a[a.indexOf(Buffer.from([255,219]))+5]+=i;return a.toString('base64')}
test('separate room prepayment buys exactly 25 simultaneous rewards, excluding duplicate workers, repeat images and outdoor claims',async()=>{
 const w=new Fake(),{d,db}=await dbFixture(w),env={DB:db,WALLET_KEY:'f3'.repeat(32),CAMPAIGN_ENABLED:'1',LIVE_PAYMENTS:'on'};let t=w.now
 const o={now:()=>t,fetcher:exchange(t),walletFactory:()=>w},point={lat:37.8,lng:-122.4,accuracy:5,takenAt:t}
 d.prepare('INSERT INTO caracas_demo_venue VALUES(1,?,?,60)').run(point.lat,point.lng)
 for(let n=0;n<26;n++)d.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)').run('room'+n,'room'+n);
 const call=(id,op,x=point,status='pass')=>roomWork(env,id,op,x,{now:()=>t,judge:async()=>({status,reason:'fixture'})})
 await assert.rejects(call('room0','claim'),/not funded/)
 await activateWalletLimit(env,o);const quote=await roomFunding(env,true,o);assert.deepEqual([quote.status,quote.unitSats,quote.total,quote.feeReserve],['unpaid',1280,33600,1600]);assert.equal((await roomFunding(env,true,o)).invoice,quote.invoice)
 w.quotes.get('q1').state='PAID';assert.equal((await roomFunding(env,false,o)).status,'funded');assert.equal((await roomStatus(db,null,t)).remaining,25)
 await assert.rejects(call('room0','claim',{...point,lat:10}),/inside the hackathon/)
 const claims=await Promise.allSettled(Array.from({length:26},(_,n)=>call('room'+n,'claim')));assert.equal(claims.filter(x=>x.status==='fulfilled').length,25)
 const photo=n=>({...point,takenAt:t,aiConsent:true,jpeg:frame(n)})
 assert.equal((await call('room0','photo',photo(0),'reject')).credited,false)
 await assertVenueCount(db,0)
 assert.equal((await call('room0','photo',photo(0))).earnedSats,1280)
 await assertVenueCount(db,1)
 assert.equal((await call('room0','photo',photo(1))).already,true)
 await assert.rejects(call('room1','photo',photo(0)),/already used/)
 await assertVenueCount(db,1)
 for(let n=1;n<24;n++)assert.equal((await call('room'+n,'photo',photo(n))).credited,true)
 t+=16*60000;point.takenAt=t
 await assert.rejects(call('room24','photo',photo(24)),/Reserve/)
 assert.equal((await roomStatus(db,'room25',t)).remaining,1);await call('room25','claim');await call('room25','photo',photo(25))
 assert.deepEqual([(await roomStatus(db,null,t)).remaining,(await roomStatus(db,null,t)).credited],[0,25])
 await assertVenueCount(db,25)
 assert.equal(d.prepare("SELECT sum(amount) n FROM submissions WHERE mission='room:posters-25' AND state='accepted'").get().n,32000)
 assert.equal(d.prepare("SELECT count(*) n FROM campaign_credit").get().n,0)
 assert.deepEqual(await completedPosters(db),[]);assert.equal(w.issues,1)
 const board=async id=>(await league(new Request('https://local.test/api/league'),env,{id,json:o=>Response.json(o),fail:(s,m)=>{throw Object.assign(Error(m),{status:s})}})).json()
 const lg=await board('room0');assert.equal(lg.workers,25);assert.equal(lg.me.xp,10);assert(lg.rows.every(r=>r.xp===10));assert.equal((await board('room24')).me,null)
})
test('room funding is refused while payments are switched off; an existing invoice still syncs and settles',async()=>{
 const w=new Fake(),{d,db}=await dbFixture(w),env={DB:db,WALLET_KEY:'f3'.repeat(32),CAMPAIGN_ENABLED:'1'},t=w.now
 const o={now:()=>t,fetcher:exchange(t),walletFactory:()=>w}
 await activateWalletLimit(env,o)
 const rows=()=>d.prepare('SELECT (SELECT count(*) FROM room_price)+(SELECT count(*) FROM room_deposits) n').get().n
 for(const LIVE_PAYMENTS of [undefined,'off','','ON']){
  await assert.rejects(roomFunding({...env,LIVE_PAYMENTS},true,o),e=>e.status===503&&/switched off/.test(e.message))
  assert.equal(rows(),0)
 }
 assert.equal((await roomFunding(env,false,o)).status,'unfunded')
 // The switch alone decides: an empty fee pool does not block the funding that refills it.
 d.prepare('UPDATE wallet_pool SET fees=0 WHERE id=1').run()
 env.LIVE_PAYMENTS='on'
 const quote=await roomFunding(env,true,o);assert.equal(quote.status,'unpaid');assert.ok(quote.invoice)
 env.LIVE_PAYMENTS='off'
 assert.equal((await roomFunding(env,true,o)).invoice,quote.invoice)
 w.quotes.get('q1').state='PAID';assert.equal((await roomFunding(env,false,o)).status,'funded')
})
