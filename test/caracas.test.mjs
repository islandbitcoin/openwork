import test from 'node:test'
import {assertVenueCount} from './helpers/venue-approvals.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {caracas,cleanCaracas} from '../src/caracas.js'
import {syncPosterGallery} from '../src/poster-gallery.js'
import {decode} from 'fast-png'
import {createHash} from 'node:crypto'
import {league} from '../src/league.js'
import worker from '../src/worker.js'
const board=async(env,id)=>(await league(new Request('https://local.test/api/league'),env,{id,json:o=>Response.json(o),fail:(status,m)=>{throw Object.assign(Error(m),{status})}})).json()
const bytes=fs.readFileSync(new URL('./posters.test.mjs',import.meta.url),'utf8').match(/const jpeg='([^']+)'/)[1]
function frame(i){let a=Buffer.from(bytes,'base64');a[a.indexOf(Buffer.from([255,219]))+5]+=i;return a.toString('base64')}
function setup(){
 const raw=new DatabaseSync(':memory:');for(const file of fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())raw.exec(fs.readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'))
 const db={prepare(sql){const p=raw.prepare(sql);function bind(...args){const a=args.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x);return {bind,first:async k=>{const r=p.get(...a);return k?r?.[k]:r},run:async()=>({meta:{changes:p.run(...a).changes}}),all:async()=>({results:p.all(...a)})}}return bind()},async batch(s){raw.exec('BEGIN');try{for(const i of s)await i.run();raw.exec('COMMIT')}catch(e){raw.exec('ROLLBACK');throw e}}}
 const key='f'.repeat(64),hash=x=>createHash('sha256').update(x).digest('hex'),env={DB:db,CARACAS_OWNER_HASH:hash(key),DEMO_ENTRY_HASH:hash('e'.repeat(64)),DEMO_FUND_HASH:hash('a'.repeat(64)),CAMPAIGN_ENABLED:'1'}
 for(const u of ['leo','worker','other'])raw.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)').run(u,u)
 const fail=(status,msg)=>{throw Object.assign(Error(msg),{status})}
 async function send(op,actor,x,vision='pass'){const req=new Request('https://local.test/api/caracas'+(op?'/'+op:''),{method:x?'POST':'GET',headers:{origin:'https://local.test','x-ow-work-enabled':'yes'}})
 try{return await caracas(req,env,{id:actor,hash,fail,json:(o,s)=>Response.json(o,{status:s??200}),body:async()=>x},{judge:async()=>({status:vision,reason:'Test',model:'stub'})})}catch(e){if(!e.status)throw e;return Response.json({error:e.message},{status:e.status})}}
 function fund({all250=false}={}){const now=Date.now();raw.exec("INSERT INTO wallet_funding VALUES('f',1,'open',1000,'t','t','t',100,NULL,1,1);UPDATE wallet_funding SET status='minting',outputs_enc='test';INSERT INTO wallet_keysets VALUES('k','sat',0,'{}',1)")
 function proofs(amount,origin){for(let a=1;a<=amount;a*=2)if(a&amount)raw.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,'k',?,'test',?)").run(crypto.randomUUID().replaceAll('-','').padEnd(66,'0'),a,origin)}
 proofs(1000,'f');raw.exec("UPDATE wallet_funding SET status='funded'")
 raw.prepare('INSERT INTO wallet_limits VALUES(1,?,5000000,5000000,?,?,2000000)').run(now,now,now)
 raw.prepare('INSERT INTO bundle_price VALUES(1,?,?,?,5000000,5000000,2000,120000)').run(now,now,now)
 raw.prepare("INSERT INTO bundle_deposits VALUES('venue-caracas-60-v1',120000,'open','test','invoice','hash',100,NULL,?)").run(now)
 raw.exec("UPDATE bundle_deposits SET state='minting',outputs_enc='test'")
 proofs(100000,'bundle:posters');proofs(2000,'bundle:demo');proofs(18000,'bundle:fees');raw.exec("UPDATE bundle_deposits SET state='funded';UPDATE caracas_job SET locked=1")
 if(all250){
  raw.exec('INSERT INTO poster_250_intent VALUES(1)')
  for(const [table,task,origin] of [['poster_topup','venezuela-final-100','final:posters'],['poster_250','venezuela-next-100','extra250:posters']]){
   raw.prepare(`INSERT INTO ${table} VALUES(?,200000,'open','test',?,?,100,NULL,?)`).run(task,task,task,now)
   raw.exec(`UPDATE ${table} SET state='minting',outputs_enc='test'`);proofs(200000,origin);raw.exec(`UPDATE ${table} SET state='funded'`)
  }
 }
 }
 return {send,fund,raw,key,env}
}
test('Caracas campaign requires funding, successful location check and authorized review for each credit; no public location or proofs',async()=>{
 const {send,fund,raw,key,env}=setup()
 assert.equal((await send('claim','worker',{})).status,409)
 assert.equal((await send('owner','leo',{key})).status,200);assert.equal((await send('owner','other',{key})).status,409)
 assert.equal((await send('areas','other',{city:'caracas',areas:[]})).status,403)
 assert.equal((await send('areas','leo',{areas:[{lat:11,lng:-67,radius:250}]})).status,422)
 fund();assert.equal((await send('claim','leo',{})).status,403);await send('claim','worker',{})
 const photo={permitted:true,aiConsent:true,jpeg:frame(0),takenAt:Date.now(),lat:10.49,lng:-66.89,accuracy:8}
 assert.equal((await send('placement','worker',{...photo,aiConsent:false})).status,400)
 assert.equal((await send('placement','worker',{...photo,lat:22})).status,422)
 const r=await send('placement','worker',photo);assert.equal(r.status,201);const {id}=await r.json()
 assert.equal((await send('placement','worker',photo)).status,200)
 assert.equal((await send('placement','worker',{...photo,jpeg:frame(1)})).status,422)
 assert.equal((await send('proof/'+id,'other')).status,404);assert.equal((await send('proof/'+id,'leo')).status,200)
 assert.equal((await send('review','other',{id,decision:'accept'})).status,403)
 await send('claim','other',{});const uncertain=await (await send('placement','other',{...photo,takenAt:Date.now(),lat:10.4915,jpeg:frame(2)},'review')).json()
 assert.equal((await send('dashboard?filter=pending','leo').then(r=>r.json())).activity.rows.find(r=>r.id===uncertain.id).canApprove,true)
 await send('review','leo',{id:uncertain.id,decision:'reject'});assert.equal((await send('proof/'+uncertain.id,'worker')).status,404)
 for(let i=0;i<2;i++)assert.equal((await send('review','leo',{id,decision:'accept'})).status,200)
 const worker=await (await send('','worker')).json();assert.equal(worker.approved,1);assert.equal(worker.mine.find(x=>x.id===id).earnedSats,2000)
 assert.equal((await send('dashboard',null)).status,403);assert.equal((await send('dashboard','worker')).status,403)
 const {posters}=await(await send('dashboard','leo')).json();assert.equal(posters.length,1);assert.deepEqual([posters[0].lat,posters[0].lng,posters[0].status],[10.5,-66.9,'credited']);assert.ok(!('worker' in posters[0]))
 const pub=await (await send('',null)).json();assert.deepEqual(pub.mine,[]);assert.deepEqual(pub.reviews,[]);assert(!JSON.stringify(pub).includes('-66.89'))
 assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,1);assert.equal(raw.prepare("SELECT amount FROM submissions WHERE worker='worker' AND state='accepted'").get().amount,2000)
 await assertVenueCount(env.DB,0)
 const lg=await board(env,'worker');assert.equal(lg.me.xp,10);assert.deepEqual(lg.rows.map(r=>[r.name,r.xp]),[['You',10]])
})
test('Passing proofs auto-credit once, while unclear and rejected photos stay uncredited',async()=>{
 const {send,fund,raw,key,env}=setup();
 env.CARACAS_AUTO_APPROVE='1';env.LIVE_PAYMENTS='on';
 await send('owner','leo',{key});fund();await send('claim','worker',{});
 const photo={aiConsent:true,jpeg:frame(0),takenAt:Date.now(),lat:10.49,lng:-66.89,accuracy:5};
 const r=await send('placement','worker',photo);
 assert.equal(r.status,201);
 const {id}=await r.json();
 assert.equal((await send('placement','worker',photo)).status,200);
 for(const [i,verdict] of [[1,'review'],[2,'reject']]){
  assert.equal((await send('placement','worker',{...photo,lat:10.49+i*.002,jpeg:frame(i)},verdict)).status,201);
 }
 assert.equal((await send('review','leo',{id,decision:'accept'})).status,200);
 await cleanCaracas(env);
 const worker=await (await send('','worker')).json();
 assert.equal(worker.approved,1);
 assert.deepEqual(worker.mine.map(r=>r.status).sort(),['approved','rejected','review']);
 assert.equal(worker.mine.find(row=>row.id===id).earnedSats,2000);
 assert.equal(raw.prepare('SELECT count(*) AS n FROM campaign_credit').get().n,1);
 assert.equal(raw.prepare('SELECT approval_source AS source FROM caracas_captures WHERE id=?').get(id).source,'automatic');
 assert.equal((await send('dashboard','worker')).status,403);
 const detail=await (await send('dashboard?filter=review','leo')).json();
 assert.equal(detail.summary.claimed,1);
 assert.equal(detail.summary.funded,50);
 assert.equal(detail.summary.submitted,3);
 assert.equal(detail.summary.creditedSats,2000);
 assert.equal(detail.summary.withdrawnSats,0);
 assert.equal(detail.summary.autoApprove,true);
 assert.equal(detail.activity.total,1);
 assert.equal(detail.activity.rows[0].status,'review');
 assert.equal(detail.activity.rows[0].hasPhoto,true);
 assert.ok(!('worker' in detail.activity.rows[0]));
 assert.ok(!('lat' in detail.activity.rows[0]));
 assert.equal((await send('dashboard?filter=unknown','leo')).status,400);
});

test('Auto-approval recovers passed proofs after credit failure and honors the payout pause',async()=>{
 const {send,fund,raw,env}=setup();
 env.CARACAS_AUTO_APPROVE='1';env.LIVE_PAYMENTS='off';
 fund();await send('claim','worker',{});
 const photo={aiConsent:true,jpeg:frame(0),takenAt:Date.now(),lat:10.49,lng:-66.89,accuracy:5};
 const {id}=await(await send('placement','worker',photo)).json();
 const state=()=>raw.prepare('SELECT state FROM caracas_captures WHERE id=?').get(id).state;
 assert.equal(state(),'pass');
 await cleanCaracas(env);
 assert.equal(state(),'pass');
 env.LIVE_PAYMENTS='on';
 raw.exec("CREATE TRIGGER test_credit_failure BEFORE INSERT ON campaign_credit BEGIN SELECT RAISE(ABORT,'test failure'); END;");
 await cleanCaracas(env);
 assert.equal(state(),'pass');
 assert.equal(raw.prepare('SELECT count(*) AS n FROM campaign_credit').get().n,0);
 raw.exec('DROP TRIGGER test_credit_failure');
 await cleanCaracas(env);await cleanCaracas(env);
 assert.equal(state(),'approved');
 assert.equal(raw.prepare('SELECT count(*) AS n FROM campaign_credit').get().n,1);
});

test('An unfunded venue never accepts photos or offers practice',async()=>{
 const {send,raw}=setup()
 const pin={lat:37.8,lng:-122.4};raw.prepare('INSERT INTO caracas_demo_venue VALUES(1,?,?,60)').run(pin.lat,pin.lng)
 const x={...pin,aiConsent:true,permitted:true,takenAt:Date.now(),accuracy:7,jpeg:frame(3)}
 for(const change of [{lat:10.49,lng:-66.89},{accuracy:70},{takenAt:Date.now()-601000}])assert.equal((await send('demo','worker',{...x,...change})).status,422)
 for(const path of ['demo','placement'])assert.equal((await send(path,'worker',x)).status,409)
 assert.equal((await send('claim','worker',{venuePosition:x,takenAt:x.takenAt})).status,409)
 assert.equal(raw.prepare('SELECT count(*) n FROM caracas_captures').get().n,0);assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,0)
})
test('One eligible demo phone earns once and can recover its receipt without using any Caracas placement',async()=>{
 const {send,raw,fund,env}=setup(),pin={lat:37.8,lng:-122.4}
 raw.prepare('INSERT INTO caracas_demo_venue VALUES(1,?,?,60)').run(pin.lat,pin.lng)
 assert.equal((await send('demo-entry','worker',{key:'e'.repeat(64)})).status,410)
 const x={...pin,aiConsent:true,permitted:true,takenAt:Date.now(),accuracy:5,jpeg:frame(7)}
 assert.equal((await send('demo','worker',x)).status,409);fund()
 assert.equal((await send('demo','other',x)).status,409)
 const reserve=await send('claim','worker',{venuePosition:{...pin,accuracy:5},takenAt:x.takenAt})
 assert.equal((await reserve.json()).paid,true)
 assert.equal((await (await send('demo','worker',x,'reject')).json()).credited,false)
 const inconclusive=await (await send('demo','worker',x,'review')).json();assert.equal(inconclusive.credited,false);assert.equal(inconclusive.rewardMode,'eligible')
 await assertVenueCount(env.DB,0)
 assert.equal((await (await send('demo','worker',x)).json()).earnedSats,2000)
 await assertVenueCount(env.DB,1)
 assert.equal((await (await send('demo','worker',x)).json()).replayed,true)
 await assertVenueCount(env.DB,1)
 assert.equal((await send('demo','worker',{...x,jpeg:frame(8)})).status,409)
 const s=await (await send('demo-status','worker')).json();assert(s.minePaid);assert(s.credited)
 assert.equal(raw.prepare('SELECT count(*) n FROM caracas_captures').get().n,0)
 assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,0)
 assert.equal(raw.prepare('SELECT count(*) n FROM demo_credit').get().n,1)
 const lg=await board(env,'worker');assert.equal(lg.me.xp,10);assert.equal(lg.rows.length,1)
})

test('Joining never reserves a placement, even with more than 51 concurrent participants',async()=>{
 const {raw,fund,send}=setup();fund({all250:true})
 const workers=Array.from({length:55},(_,i)=>'participant'+i)
 for(const w of workers)raw.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)').run(w,w)
 assert.ok((await Promise.all(workers.map(w=>send('claim',w,{})))).every(r=>r.status===200))
 assert.equal((await send('claim',workers[51],{})).status,200)
 const blank=await(await send('',null)).json()
 assert.deepEqual([blank.participantCount,blank.placementsRemaining,blank.fundedCount,blank.perWorkerLimit],[55,250,250,5])
 assert.ok(!('seatCap' in blank)&&!('seatsRemaining' in blank))
 assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,0)
})

test('Only one submission can take the 250th placement, a simultaneous new join sees it filled, and rejection reopens it',async()=>{
 const {raw,fund,send,key,env}=setup();fund({all250:true});await send('owner','leo',{key})
 const workers=Array.from({length:52},(_,i)=>'participant'+i)
 const addWorker=raw.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)')
 for(const w of workers){addWorker.run(w,w);assert.equal((await send('claim',w,{})).status,200)}
 const seed=raw.prepare('INSERT INTO caracas_captures(id,worker,state,taken,uploaded,digest,ai_consent) VALUES(?,?,?,1,1,?,1)')
 for(let i=0;i<249;i++){
  const id=crypto.randomUUID();seed.run(id,workers[Math.floor(i/5)],['checking','review','pass','approved'][i%4],id)
 }
 const publicSummary=async()=>await(await send('',null)).json()
 const reviewerSummary=async()=>(await(await send('dashboard','leo')).json()).summary
 const checkCounts=async(participants,remaining)=>{
  for(const summary of [await publicSummary(),await reviewerSummary()]){
   assert.deepEqual([summary.participantCount,summary.placementsRemaining],[participants,remaining])
   assert.ok(!('seatCap' in summary)&&!('seatsRemaining' in summary))
  }
 }
 await checkCounts(52,1)
 const photos=[0,1,2].map(i=>({aiConsent:true,jpeg:frame(i),takenAt:Date.now(),lat:10.49+i*.002,lng:-66.89,accuracy:4}))
 // Pause a new claim immediately before its write. The last placement is taken
 // after this request has read funding, but before it is admitted.
 const original=env.DB.prepare.bind(env.DB)
 let ready,resume
 const paused=new Promise(resolve=>{ready=resolve}),release=new Promise(resolve=>{resume=resolve})
 env.DB.prepare=sql=>{
  const stmt=original(sql)
  if(!sql.includes('INTO caracas_members'))return stmt
  return {bind(...args){
   const bound=stmt.bind(...args)
   return {...bound,run:async()=>{ready();await release;return bound.run()}}
  }}
 }
 const pendingJoin=send('claim','other',{})
 await paused
 const competitors=workers.slice(-2)
 let race
 try{race=await Promise.all(competitors.map((w,i)=>send('placement',w,photos[i])))}finally{resume();env.DB.prepare=original}
 assert.deepEqual(race.map(r=>r.status).sort(),[201,409])
 assert.equal((await pendingJoin).status,409)
 const winner=race.findIndex(r=>r.status===201),{id}=await race[winner].json()
 await checkCounts(52,0)
 assert.equal((await send('claim','worker',{})).status,409)
 assert.equal((await send('claim',competitors[winner],{})).status,200)
 assert.equal((await send('placement',competitors[winner],photos[winner])).status,200)
 assert.equal((await send('placement',competitors[1-winner],photos[2])).status,409)
 assert.equal((await send('review','leo',{id,decision:'reject'})).status,200)
 await checkCounts(52,1)
 assert.equal((await send('claim','other',{})).status,200)
 await checkCounts(53,1)
 assert.equal((await send('placement','other',{...photos[2],takenAt:Date.now()})).status,201)
 await checkCounts(53,0)
 assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,0)
})

test('Five Caracas posters per worker, safe under concurrent submissions; rejection frees a place',async()=>{
 const {raw,send,key,fund}=setup();fund();await send('owner','leo',{key});await send('claim','worker',{})
 const images=Array.from({length:8},(_,i)=>({permitted:true,aiConsent:true,jpeg:frame(i),takenAt:Date.now(),lat:10.49+i*.002,lng:-66.89,accuracy:4}))
 for(let n=0;n<4;n++)assert.equal((await send('placement','worker',images[n])).status,201)
 const race=await Promise.all([send('placement','worker',images[4]),send('placement','worker',images[5])])
 assert.deepEqual(race.map(r=>r.status).sort(),[201,409])
 let d=await (await send('','worker')).json();assert.equal(d.myPlacementsUsed,5);assert.equal(d.placementsRemaining,45)
 assert.equal((await send('placement','worker',images[0])).status,200)
 assert.equal((await send('review','leo',{id:d.mine[0].id,decision:'reject'})).status,200)
 assert.equal((await send('placement','worker',images[6])).status,201)
 assert.equal((await send('placement','worker',images[7])).status,409)
 assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,0)
})
test('Published nationwide job accepts mainland and island locations, and rejects foreign proof',async()=>{
 const {send,fund}=setup();fund();await send('claim','worker',{})
 const summary=await(await send('','worker')).json();assert.equal(summary.city,'venezuela')
 for(const [i,[lat,lng,status]] of [[10.64,-71.62,201],[8.59,-71.15,201],[10.96,-63.85,201],[4.71,-74.07,422],[10.65,-61.52,422]].entries()){
 const x={aiConsent:true,takenAt:Date.now(),lat,lng,accuracy:8,jpeg:frame(i)}
 assert.equal((await send('placement','worker',x)).status,status)
 }
})

test('The 150-poster target only opens prepaid placements',async()=>{
 const {send,fund,raw}=setup()
 const read=async()=> (await send('',null)).json()
 const draft=await read();assert.deepEqual([draft.count,draft.fundedCount,draft.placementsRemaining],[150,0,0])
 fund()
 let s=await read();assert.deepEqual([s.count,s.fundedCount,s.placementsRemaining,s.participantCount,s.perWorkerLimit],[150,50,50,0,5])
 for(let n=0;n<10;n++){
  const w='participant'+n
  raw.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)').run(w,w)
  await send('claim',w,{})
  for(let i=0;i<5;i++) raw.prepare("INSERT INTO caracas_captures(id,worker,state,taken,uploaded,digest,ai_consent) VALUES(?,?,'approved',1,1,?,1)").run(w+i,w,w+i)
 }
 s=await read();assert.deepEqual([s.approved,s.state,s.placementsRemaining],[50,'awaiting_funding',0])
 assert.equal((await send('claim','other',{})).status,409)
})

test('One public venue reservation at a time, with expiry and no Venezuela participant added',async()=>{
 const {send,fund,raw}=setup();fund()
 const pin={lat:37.8,lng:-122.4,accuracy:5},x={venuePosition:pin,takenAt:Date.now()}
 raw.prepare('INSERT INTO caracas_demo_venue VALUES(1,?,?,60)').run(pin.lat,pin.lng)
 for(const [input,message] of [
  [{...x,venuePosition:{...pin,lat:0}},'fuera de la sede'],
  [{...x,venuePosition:{...pin,accuracy:61}},'límite de la sede'],
  [{...x,venuePosition:{...pin,accuracy:101}},'suficiente precisión'],
  [{...x,takenAt:Date.now()-601000},'la hora']
 ]){
  const denied=await send('claim','worker',input);assert.equal(denied.status,422);assert.match((await denied.json()).error,new RegExp(message))
 }
 const actors=['worker','other'],race=await Promise.all(actors.map(w=>send('claim',w,x)))
 assert.deepEqual(race.map(r=>r.status).sort(),[200,409])
 const i=race.findIndex(r=>r.ok),first=actors[i],next=actors[1-i],seat=await race[i].json()
 assert(seat.paid && seat.holdUntil>Date.now())
 assert.equal((await (await send('',first)).json()).myVenueHoldUntil,seat.holdUntil)
 assert.equal((await (await send('',next)).json()).myVenueHoldUntil,null)
 assert.equal((await (await send('demo-status',next)).json()).available,false)
 raw.prepare('UPDATE caracas_demo_seat SET created=?').run(Date.now()-16*60*1000)
 assert.equal((await send('claim',next,x)).status,200)
 const photo={...pin,takenAt:x.takenAt,aiConsent:true,jpeg:frame(3)}
 // An ordinary poster submission is never routed to a venue reward, even
 // with a valid venue fix and an active reservation.
 assert.equal((await send('placement',next,photo)).status,403)
 assert.equal((await send('demo',first,photo)).status,409)
 assert.equal((await (await send('demo',next,photo)).json()).earnedSats,2000)
 assert.equal((await (await send('demo-status',next)).json()).available,false)
 assert.equal((await send('claim',first,x)).status,409)
 assert.equal(raw.prepare('SELECT count(*) n FROM caracas_members').get().n,0)
 assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,0)
})

test('venue eligibility needs no session, writes nothing and returns only the result',async()=>{
 const {send,raw,fund}=setup();fund()
 raw.exec('INSERT INTO caracas_demo_venue VALUES(1,37.8,-122.4,60)')
 const position={lat:37.8,lng:-122.4,accuracy:4},before=raw.prepare('SELECT total_changes() n').get().n
 for(const [p,age,inside] of [[position,0,true],[{...position,lat:10.5,lng:-66.9},0,false],[{...position,lat:4.6,lng:-74.1},0,false],[{...position,accuracy:61},0,false],[position,700000,false]]){
  const r=await send('venue-check',null,{position:p,takenAt:Date.now()-age});assert.equal(r.status,200);assert.deepEqual(await r.json(),{inside})
 }
 assert.equal(raw.prepare('SELECT total_changes() n').get().n,before)
})

test('Nostr reviewer claim requires an assigned key, valid signature and unused session challenge',async()=>{
 const {send,env,key}=setup(),{schnorr}=await import('@noble/curves/secp256k1.js'),{bech32}=await import('@scure/base')
 const sk=schnorr.utils.randomSecretKey(),pk=schnorr.getPublicKey(sk);env.CARACAS_REVIEWER_NPUB=bech32.encode('npub',bech32.toWords(pk))
 assert.equal((await send('owner','other',{key})).status,403)
 const e=await (await send('reviewer-challenge','leo',{})).json();e.pubkey=Buffer.from(pk).toString('hex')
 e.id=createHash('sha256').update(JSON.stringify([0,e.pubkey,e.created_at,e.kind,e.tags,e.content])).digest('hex')
 e.sig=Buffer.from(schnorr.sign(Buffer.from(e.id,'hex'),sk)).toString('hex')
 assert.equal((await send('reviewer-login','other',{event:e})).status,403)
 assert.equal((await send('reviewer-login','leo',{event:{...e,sig:'0'.repeat(128)}})).status,403)
 assert.equal((await send('reviewer-login','leo',{event:e})).status,200)
 assert.equal((await send('reviewer-login','leo',{event:e})).status,403)
 assert.equal((await send('dashboard','leo')).status,200)
 assert.equal((await send('room-checkout','leo',{})).status,403)
})
const clear={response:{privacy:'clear'}}
test('approved opted-in posters publish on the scheduled sweep, for both approval paths, without a reviewer feature action',async()=>{
 const {send,fund,key,env,raw}=setup();await send('owner','leo',{key});fund();await send('claim','worker',{})
 let calls=0,candidate;env.AI={run:async(model,payload)=>{
  calls++;const image=payload.messages[1].content[1].image_url.url
  assert.match(image,/^data:image\/png;base64,/);candidate=Buffer.from(image.split(',')[1],'base64')
  assert.match(payload.messages[0].content,/printed portraits/i);assert.match(payload.messages[0].content,/real participant/i)
  assert.equal(JSON.stringify(payload).includes('-66.89'),false);assert.deepEqual([decode(candidate).width,decode(candidate).height],[160,120]);return clear
 }}
 const gallery=async()=>await(await send('gallery',null)).json()
 const shot={aiConsent:true,jpeg:frame(0),takenAt:Date.now(),lat:10.49,lng:-66.89,accuracy:5}
 for(const [i,share] of [[0,false],[1,true],[2,true]]){
  if(i===2){env.CARACAS_AUTO_APPROVE='1';env.LIVE_PAYMENTS='on'}
  const {id}=await(await send('placement','worker',{...shot,shareThumbnail:share,lat:shot.lat+i*.002,jpeg:frame(i)})).json()
  if(i!==2){await syncPosterGallery(env);assert.equal((await gallery()).photos.length,0);await send('review','leo',{id,decision:'accept'})}
  assert.equal((await send('feature','worker',{id})).status,403)
  await syncPosterGallery(env);await syncPosterGallery(env)
  const data=await gallery();assert.equal(data.approved,i+1);assert.equal(data.photos.length,share?1:0)
  if(share){
   const [publicId]=data.photos;assert.ok(publicId&&publicId!==id)
   const r=await send('gallery/'+publicId,null);assert.equal(r.headers.get('content-type'),'image/png');assert.equal(r.headers.get('cache-control'),'no-store');assert.deepEqual(Buffer.from(await r.arrayBuffer()),candidate)
   assert.equal((await send('proof/'+id,null)).status,404);assert.equal((await send('gallery/'+id,null)).status,404)
   assert.equal((await send('hide-photo','other',{id})).status,404)
   await send('hide-photo','worker',{id});await syncPosterGallery(env)
   assert.equal((await send('gallery/'+publicId,null)).status,404);assert.deepEqual(await gallery(),{approved:i+1,photos:[]})
  }
 }
 assert.equal(calls,2);assert.equal(raw.prepare('SELECT count(*) AS n FROM campaign_credit').get().n,3)
})
async function galleryDb(){
 const db=setup();db.fund();await db.send('claim','worker',{})
 const insert=db.raw.prepare("INSERT INTO caracas_captures(id,worker,state,taken,uploaded,checked,jpeg,digest,ai_consent,gallery_ok) VALUES(?,?,?,1,?,?,?,?,?,?)")
 const pngSource=Buffer.from(frame(0),'base64')
 const seed=(options={})=>{
  const id=crypto.randomUUID(),{worker='worker',state='approved',share=1,jpeg=pngSource,checked=Date.now(),uploaded=Date.now()}=options
  assert.equal(insert.run(id,worker,state,uploaded,checked,jpeg,id,1,share).changes,1);return id
 }
 const count=()=>db.raw.prepare('SELECT count(*) AS n FROM poster_gallery').get().n
 return {...db,seed,count}
}
test('catch-up processes at most four proofs per sweep, exposes all shared photos, and skips absent consent, originals and expired proofs',async()=>{
 const {env,raw,send,seed,count}=await galleryDb()
 for(let i=0;i<3;i++){
  const worker='prior'+i;raw.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)').run(worker,worker)
  await send('claim',worker,{})
  for(let j=0;j<5;j++)seed({worker,uploaded:i*5+j+1})
 }
 seed({state:'pass'});seed({state:'review'});seed({share:0});seed({jpeg:null});seed({checked:Date.now()-15*86400000})
 let calls=0;env.AI={run:async()=>{calls++;return clear}}
 for(const expected of [4,8,12,15,15]){await syncPosterGallery(env);assert.equal(count(),expected)}
 assert.equal(calls,15);const data=await(await send('gallery',null)).json()
 assert.equal(data.approved,18);assert.equal(data.photos.length,15);assert.equal(new Set(data.photos).size,15)
 const expired=data.photos[0];raw.prepare('UPDATE caracas_captures SET checked=0 WHERE id=(SELECT capture FROM poster_gallery WHERE public_id=?)').run(expired)
 assert.equal((await send('gallery/'+expired,null)).status,404)
 assert.equal((await(await send('gallery',null)).json()).photos.length,14)
 assert.equal(raw.prepare('SELECT count(*) AS n FROM campaign_credit').get().n,0)
})
test('privacy checks withhold sensitive or undecodable thumbnails and back off on incomplete model output',async()=>{
 const {raw,env,send,seed,count,key}=await galleryDb()
 await send('owner','leo',{key});const withheld=seed({uploaded:3}),broken=seed({jpeg:Uint8Array.of(0),uploaded:2}),retry=seed({uploaded:1})
 const check=id=>raw.prepare('SELECT gallery_next_ms, gallery_attempts FROM caracas_captures WHERE id=?').get(id)
 let calls=0;env.AI={run:async()=>++calls===1?{response:{privacy:'withhold'}}:{choices:[{finish_reason:'length',message:{content:'{"privacy":"clear"}'}}]}}
 await syncPosterGallery(env);assert.equal(calls,2);assert.equal(count(),0)
 assert.equal(check(withheld).gallery_next_ms,-1);assert.equal(check(broken).gallery_next_ms,-2);assert.ok(check(retry).gallery_next_ms>Date.now())
 assert.equal((await send('feature','leo',{id:withheld})).status,409)
 await syncPosterGallery(env);assert.equal(calls,2)
 for(const rawAnswer of [undefined,{response:'not JSON'},{response:{privacy:'clear',extra:true}},clear]){
  raw.prepare('UPDATE caracas_captures SET gallery_next_ms=0 WHERE id=?').run(retry)
  env.AI={run:async()=>{if(!rawAnswer)throw Error('unavailable');return rawAnswer}}
  await syncPosterGallery(env);assert.equal(count(),rawAnswer===clear?1:0)
 }
 assert.equal(check(retry).gallery_attempts,5)
})
test('overlapping sweeps share a lease, and consent withdrawal or proof deletion during screening defeats publication',async()=>{
 const {raw,env,send,seed,count}=await galleryDb()
 for(const change of ['revoke','delete','expire']){
  const id=seed();let start,finish,calls=0
  const started=new Promise(r=>start=r),done=new Promise(r=>finish=r)
  env.AI={run:async()=>{calls++;start();await done;return clear}}
  const first=syncPosterGallery(env);await started;await syncPosterGallery(env)
  if(change==='revoke')assert.equal((await send('hide-photo','worker',{id})).status,200)
  else if(change==='delete')raw.prepare('UPDATE caracas_captures SET jpeg=NULL WHERE id=?').run(id)
  else raw.prepare('UPDATE caracas_captures SET checked=0 WHERE id=?').run(id)
  finish();await first;assert.equal(calls,1);assert.equal(count(),0)
 }
})

test('Private capture status offers retries only after the cooldown or stale lock and before the third check',async t=>{
 const now=Date.now();t.mock.method(Date,'now',()=>now)
 const {send,fund,raw,key}=setup()
 await send('owner','leo',{key});fund();await send('claim','worker',{})
 const {id}=await(await send('placement','worker',{aiConsent:true,jpeg:frame(4),takenAt:now,lat:10.49,lng:-66.89,accuracy:8},'review')).json()
 const reason='The message qualifies. Include the poster edges and the wall around it.'
 for(const [state,tries,age,retryState] of [
  ['review',1,14999,'wait'],['review',2,15000,'ready'],['review',3,60000,'exhausted'],
  ['checking',1,119999,'wait'],['checking',1,120000,'ready'],['checking',3,119999,'wait'],['checking',3,120000,'exhausted'],
  ['pass',1,0,null],['rejected',1,0,null]]){
  raw.prepare('UPDATE caracas_captures SET state=?,tries=?,checked=?,reason=? WHERE id=?').run(state,tries,now-age,reason,id)
  const r=(await(await send('','worker')).json()).mine[0];assert.equal(r.retryState,retryState);assert.equal(r.reason,reason)
  assert.ok(!('tries' in r || 'checked' in r || 'lat' in r || 'worker' in r))
  const admin=(await(await send('','leo')).json()).reviews
  if(state!=='rejected')assert.equal(admin[0].retryState,retryState)
  assert.deepEqual((await(await send('',null)).json()).mine,[])
 }
 assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,0)
})

async function reviewerRequests(env){
 const {schnorr}=await import('@noble/curves/secp256k1.js'),{bech32}=await import('@scure/base')
 const {default:worker}=await import('../src/worker.js')
 const makeKey=()=>schnorr.utils.randomSecretKey(),npub=key=>bech32.encode('npub',bech32.toWords(schnorr.getPublicKey(key)))
 const origin='https://local.test'
 const api=(path,cookie='',data,method=data?'POST':'GET')=>worker.fetch(new Request(origin+'/api/'+path,{method,
  headers:{cookie,origin,'content-type':'application/json','x-ow-work-enabled':'yes'},body:data?JSON.stringify(data):undefined}),env)
 async function session(){return (await api('session','',{})).headers.get('set-cookie').split(';')[0]}
 async function login(cookie,secret,type='nostr',expected=200){
  const prefix=type==='nostr'?'nostr/':'caracas/reviewer-'
  const event=await(await api(prefix+'challenge',cookie,{})).json()
  event.pubkey=Buffer.from(schnorr.getPublicKey(secret)).toString('hex')
  event.id=createHash('sha256').update(JSON.stringify([0,event.pubkey,event.created_at,event.kind,event.tags,event.content])).digest('hex')
  event.sig=Buffer.from(schnorr.sign(Buffer.from(event.id,'hex'),secret)).toString('hex')
  assert.equal((await api(prefix+'login',cookie,{event})).status,expected)
 }
 const who=cookie=>api('nostr/status',cookie).then(r=>r.json()),map=cookie=>api('caracas/completed-map',cookie)
 return {api,session,login,who,map,makeKey,npub}
}

test('one personal sign-in opens the assigned campaign dashboard, proofs, review queue and coarse map only',async()=>{
 const {raw,env,send,fund}=setup(),{api,session,login,who,map,makeKey,npub}=await reviewerRequests(env)
 const leo=makeKey(),admin=makeKey(),other=makeKey()
 env.WORLD_MAP_REVIEWER_NPUB=npub(admin);env.CARACAS_REVIEWER_NPUB=npub(leo)
 env.CARACAS_AUTO_APPROVE='1';env.LIVE_PAYMENTS='on'
 fund();await send('claim','worker',{})
 const photo={aiConsent:true,permitted:true,takenAt:Date.now(),lat:10.49321,lng:-66.89123,accuracy:5}
 const {id}=await(await send('placement','worker',{...photo,jpeg:frame(0)})).json()
 const {id:pending}=await(await send('placement','worker',{...photo,lat:10.4976,jpeg:frame(1)},'review')).json()
 await send('placement','worker',{...photo,lat:10.5016,jpeg:frame(2)},'reject')
 assert.equal(raw.prepare('SELECT state FROM caracas_captures WHERE id=?').get(id).state,'approved')
 const ordinary=await session(),scoped=await session()
 assert.equal((await map('')).status,401);assert.equal((await map(ordinary)).status,401)
 assert.equal((await api('caracas/dashboard',ordinary)).status,401)
 for(const [secret,isAdmin] of [[other,false],[admin,true]]){
  await login(ordinary,secret)
  assert.deepEqual(await who(ordinary),{signedIn:true,taskMap:isAdmin,campaignMap:false,testimonialReview:false})
  assert.equal((await map(ordinary)).status,403)
  assert.equal((await api('caracas/dashboard',ordinary)).status,403);assert.equal((await api('caracas/proof/'+id,ordinary)).status,404)
  assert.equal((await api('caracas/review',ordinary,{id:pending,decision:'reject'})).status,403)
 }
 await login(ordinary,leo)
 assert.deepEqual(await who(ordinary),{signedIn:true,taskMap:false,campaignMap:true,testimonialReview:true})
 const result=await map(ordinary);assert.equal(result.status,200);assert.equal(result.headers.get('cache-control'),'no-store')
 assert.deepEqual(await result.json(),{posters:[{lat:10.5,lng:-66.9,status:'credited'}]})
 assert.equal((await api('task-map',ordinary)).status,403)
 assert.equal((await api('admin/jobs',ordinary)).status,403)
 const queue=await api('caracas/dashboard?filter=pending',ordinary);assert.equal(queue.status,200)
 assert.deepEqual((await queue.json()).activity.rows.map(r=>r.id),[pending])
 const completed=await (await api('caracas/dashboard?filter=approved',ordinary)).json()
 assert.deepEqual(completed.activity.rows.map(r=>r.id),[id])
 assert.equal(completed.summary.canFundRoom,false);assert.equal(completed.summary.canReviewTestimonials,true)
 // Deleting the precise fix at retention leaves the stored, rounded cell usable.
 raw.prepare('UPDATE caracas_captures SET lat=NULL,lng=NULL WHERE id=?').run(id)
 assert.deepEqual(await (await map(ordinary)).json(),{posters:[{lat:10.5,lng:-66.9,status:'credited'}]})
 // Historical completions without a cell are counted, never placed at a made-up location.
 raw.prepare('DELETE FROM poster_map_cells WHERE capture=?').run(id)
 assert.deepEqual(await (await map(ordinary)).json(),{posters:[{lat:null,lng:null,status:'credited'}]})
 for(const capture of [id,pending]){
  const proof=await api('caracas/proof/'+capture,ordinary);assert.equal(proof.status,200);assert.equal(proof.headers.get('content-type'),'image/jpeg')
  assert.match(proof.headers.get('cache-control'),/no-store/);assert.ok((await proof.arrayBuffer()).byteLength>0)
 }
 assert.equal((await api('caracas/review',ordinary,{id:pending,decision:'accept'})).status,200,'the signed campaign reviewer can approve an inconclusive photo')
 assert.equal((await api('caracas/review',ordinary,{id:pending,decision:'accept'})).status,200)
 assert.equal((await api('caracas/review',ordinary,{id:pending,decision:'reject'})).status,409)
 assert.equal(raw.prepare("SELECT approval_source FROM caracas_captures WHERE id=? AND state='approved'").get(pending).approval_source,'reviewer')
 assert.equal((await api('caracas/room-checkout',ordinary,{})).status,403)
 assert.equal((await api('caracas/completed-map',ordinary,{})).status,405)
 assert.equal((await api('caracas/completed-map/other',ordinary)).status,404)
 assert.equal((await api('caracas/completed-map',ordinary,undefined,'HEAD')).status,405)
 // An existing campaign-only sign-in stays scoped; switching personal accounts hides its map.
 await login(scoped,leo,'campaign')
 assert.deepEqual(await who(scoped),{signedIn:false,taskMap:false,campaignMap:true,testimonialReview:true});assert.equal((await map(scoped)).status,200)
 assert.equal((await api('league',scoped)).status,401);assert.equal((await api('admin/jobs',scoped)).status,401)
 assert.equal((await api('caracas/dashboard',scoped)).status,200)
 await login(scoped,other);assert.equal((await map(scoped)).status,403)
 assert.equal((await api('caracas/dashboard',scoped)).status,403);assert.equal((await api('caracas/proof/'+id,scoped)).status,404)
 raw.exec('UPDATE nostr_login SET until_ms=0;UPDATE reviewer_login SET until_ms=0')
 assert.equal((await map(ordinary)).status,401);assert.equal((await map(scoped)).status,401)
 await login(ordinary,leo);env.CAMPAIGN_ENABLED='0'
 assert.equal((await who(ordinary)).campaignMap,false);assert.equal((await map(ordinary)).status,404)
 env.CAMPAIGN_ENABLED='1';delete env.CARACAS_REVIEWER_NPUB
 assert.equal((await who(ordinary)).campaignMap,false);assert.equal((await map(ordinary)).status,403)
})

test('additional personal signer reviews eligible poster photos without testimonial, admin or funding privileges',async t=>{
 const {env,raw,send,fund}=setup();t.after(()=>raw.close())
 const {api,session,login,who,map,makeKey,npub}=await reviewerRequests(env)
 const primary=makeKey(),extra=makeKey(),other=makeKey()
 env.CARACAS_REVIEWER_NPUB=npub(primary);env.CARACAS_ADDITIONAL_REVIEWER_NPUB=npub(extra);env.WORLD_MAP_REVIEWER_NPUB=npub(makeKey())
 fund();await send('claim','worker',{})
 const placement=await send('placement','worker',{aiConsent:true,jpeg:frame(0),lat:10.49,lng:-66.89,accuracy:5,takenAt:Date.now()},'review')
 assert.equal(placement.status,201)
 const {id}=await placement.json(),account=await session(),legacy=await session()
 const review=()=>api('caracas/review',account,{id,decision:'accept'})
 const dashboard=()=>api('caracas/dashboard?filter=pending',account),proof=()=>api('caracas/proof/'+id,account)
 async function denied(signedIn){
  assert.deepEqual(await who(account),{signedIn,taskMap:false,campaignMap:false,testimonialReview:false})
  assert.equal((await map(account)).status,signedIn?403:401)
  assert.ok([401,403].includes((await dashboard()).status))
  assert.equal((await proof()).status,404);assert.equal((await review()).status,403)
 }
 await login(legacy,extra,'campaign',403)
 assert.equal((await api('caracas/dashboard',legacy)).status,401)
 await login(account,extra)
 assert.deepEqual(await who(account),{signedIn:true,taskMap:false,campaignMap:true,testimonialReview:false})
 const queue=await dashboard();assert.equal(queue.status,200)
 const {activity,summary}=await queue.json()
 assert.deepEqual(activity.rows.map(r=>[r.id,r.canApprove]),[[id,true]])
 assert.equal(summary.canFundRoom,false);assert.equal(summary.canReviewTestimonials,false)
 const photo=await proof();assert.equal(photo.status,200);assert.match(photo.headers.get('cache-control'),/no-store/)
 assert.equal(photo.headers.get('content-type'),'image/jpeg')
 assert.deepEqual(new Uint8Array(await photo.arrayBuffer()),raw.prepare('SELECT jpeg FROM caracas_captures WHERE id=?').get(id).jpeg)
 for(const [path,data] of [['admin/jobs'],['admin/jobs/remove',{job:crypto.randomUUID()}],['task-map'],['caracas/room-checkout',{}],
  ['impressions/review'],['impressions/approved'],['impressions/review',{id:'test-answer',state:'accepted'}]]){
  assert.equal((await api(path,account,data)).status,403,path)
 }
 const impressions=await (await api('impressions',account)).json()
 assert.equal(impressions.reviewer,false);assert.deepEqual(impressions.queue,[])
 // Replacing the personal account, expiration, and configuration rotation all revoke private reads and decisions.
 await login(account,other);await denied(true)
 await login(account,extra);raw.exec('UPDATE nostr_login SET until_ms=0');await denied(false)
 await login(account,extra)
 for(const [name,values] of [['CARACAS_ADDITIONAL_REVIEWER_NPUB',[undefined,'not-an-npub',npub(other)]],
  ['CARACAS_REVIEWER_NPUB',[undefined,'not-an-npub']]]){
  const original=env[name]
  for(const value of values){if(value===undefined)delete env[name];else env[name]=value;await denied(true)}
  env[name]=original
 }
 assert.equal(raw.prepare('SELECT state FROM caracas_captures WHERE id=?').get(id).state,'review')
 assert.equal((await review()).status,200);assert.equal((await review()).status,200)
 const credit=raw.prepare("SELECT s.worker,s.amount FROM campaign_credit c JOIN submissions s ON s.id='campaign:'||c.capture WHERE c.capture=? AND s.state='accepted'").all(id)
 assert.deepEqual(credit.map(r=>[r.worker,r.amount]),[['worker',2000]])
 assert.deepEqual(await (await map(account)).json(),{posters:[{lat:10.5,lng:-66.9,status:'credited'}]})
 await login(account,primary)
 env.CARACAS_ADDITIONAL_REVIEWER_NPUB='not-an-npub'
 assert.deepEqual(await who(account),{signedIn:true,taskMap:false,campaignMap:true,testimonialReview:true})
 assert.equal((await proof()).status,200);assert.equal((await api('impressions/review',account)).status,200)
})

test('worldwide map keeps a pending poster private through GPS purge, moves only approvals onto the coarse map, and never invents missing locations',async()=>{
 const {send,fund,raw,key,env}=setup(),{taskMap}=await import('../src/task-map.js')
 await send('owner','leo',{key});fund();await send('claim','worker',{});await send('claim','other',{})
 const photo={aiConsent:true,jpeg:frame(0),takenAt:Date.now(),lat:10.49264,lng:-66.89244,accuracy:5}
 const good=await(await send('placement','worker',photo)).json(),rejected=await(await send('placement','other',{...photo,lat:10.495,jpeg:frame(1)},'review')).json()
 raw.exec("UPDATE caracas_captures SET lat=NULL,lng=NULL")
 assert.equal(raw.prepare('SELECT count(*) AS n FROM pending_poster_map_cells').get().n,2)
 assert.deepEqual(await taskMap(env.DB),{points:[],withoutLocation:0})
 assert.equal((await send('review','leo',{id:rejected.id,decision:'reject'})).status,200)
 assert.equal((await send('review','leo',{id:good.id,decision:'accept'})).status,200)
 assert.equal(raw.prepare('SELECT count(*) AS n FROM pending_poster_map_cells').get().n,0)
 assert.deepEqual(await taskMap(env.DB),{points:[[10.5,-66.9,'approved']],withoutLocation:0})
 raw.prepare('DELETE FROM poster_map_cells WHERE capture=?').run(good.id)
 assert.deepEqual(await taskMap(env.DB),{points:[],withoutLocation:1})

})

test('manual inconclusive review checks scope, GPS receipt, photo and settled credit and remains idempotent',async()=>{
 const {send,fund,raw,key,env}=setup();await send('owner','leo',{key});fund()
 await send('claim','worker',{})
 const photo={aiConsent:true,lat:10.49,lng:-66.89,accuracy:8,takenAt:Date.now(),jpeg:frame(0)}
 const {id}=await (await send('placement','worker',photo,'review')).json()
 const claim=()=>send('review','leo',{id,decision:'accept'})
 const eligible=async()=>(await (await send('dashboard?filter=pending','leo')).json()).activity.rows.find(r=>r.id===id)?.canApprove
 const creditCount=()=>raw.prepare("SELECT count(*) n FROM submissions WHERE id=? AND worker='worker' AND state='accepted'").get('campaign:'+id).n
 assert.equal(creditCount(),0);assert.equal(await eligible(),true)
 assert.equal((await send('review','worker',{id,decision:'accept'})).status,403)
 // Leases for in-flight checks and definite rejections cannot be overridden.
 for(const state of ['checking','rejected']){
  raw.prepare('UPDATE caracas_captures SET state=? WHERE id=?').run(state,id)
  assert.equal((await claim()).status,409);assert.equal(Boolean(await eligible()),false)
 }
 raw.prepare("UPDATE caracas_captures SET state='review',accuracy=NULL WHERE id=?").run(id)
 assert.equal((await claim()).status,409);assert.equal(await eligible(),false)
 const bytes=raw.prepare('SELECT jpeg FROM caracas_captures WHERE id=?').get(id).jpeg
 raw.prepare('UPDATE caracas_captures SET accuracy=8,jpeg=NULL WHERE id=?').run(id)
 assert.equal((await claim()).status,409);assert.equal(await eligible(),false)
 raw.prepare('UPDATE caracas_captures SET jpeg=?,lat=NULL,lng=NULL WHERE id=?').run(bytes,id)
 // Even pre-retention-table uploads remain eligible after their coordinates were removed.
 raw.prepare('DELETE FROM pending_poster_map_cells WHERE capture=?').run(id)
 assert.equal(await eligible(),true)
 const oldRawBudget=raw.prepare("SELECT budget FROM missions WHERE id='campaign:caracas-50-v1'").get().budget
 raw.prepare("UPDATE missions SET budget=0 WHERE id='campaign:caracas-50-v1'").run()
 assert.equal((await claim()).status,409);assert.equal(creditCount(),0)
 assert.equal(raw.prepare('SELECT state FROM caracas_captures WHERE id=?').get(id).state,'review')
 raw.prepare("UPDATE missions SET budget=? WHERE id='campaign:caracas-50-v1'").run(oldRawBudget)
 // As in D1, write batches execute serially even when two HTTP requests overlap.
 let serial=Promise.resolve();const batch=env.DB.batch.bind(env.DB)
 env.DB.batch=statements=>{const r=serial.then(()=>batch(statements));serial=r.catch(()=>{});return r}
 for(const result of await Promise.all([claim(),claim()]))assert.equal(result.status,200)
 assert.equal(creditCount(),1);assert.equal(raw.prepare("SELECT budget FROM missions WHERE id='campaign:caracas-50-v1'").get().budget,oldRawBudget-2000)
 assert.equal(raw.prepare('SELECT approval_source FROM caracas_captures WHERE id=?').get(id).approval_source,'reviewer')
})
test('a concurrent retry or rejection wins over a stale manual approval without a false success',async()=>{
 const {send,fund,raw,key,env}=setup();await send('owner','leo',{key});fund();await send('claim','worker',{})
 const {id}=await(await send('placement','worker',{aiConsent:true,lat:10.49,lng:-66.89,accuracy:8,takenAt:Date.now(),jpeg:frame(0)},'review')).json()
 const batch=env.DB.batch.bind(env.DB)
 for(const concurrent of ['checking','rejected']){
  raw.prepare("UPDATE caracas_captures SET state='review' WHERE id=?").run(id)
  env.DB.batch=statements=>{raw.prepare('UPDATE caracas_captures SET state=? WHERE id=?').run(concurrent,id);return batch(statements)}
  assert.equal((await send('review','leo',{id,decision:'accept'})).status,409)
  assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,0)
 }
 // An AI credit committed while Leo was looking at the photo remains a single automatic credit.
 raw.prepare("UPDATE caracas_captures SET state='review' WHERE id=?").run(id)
 env.DB.batch=async statements=>{
  env.DB.batch=batch;raw.prepare("UPDATE caracas_captures SET state='pass' WHERE id=?").run(id)
  env.LIVE_PAYMENTS='on';env.CARACAS_AUTO_APPROVE='1';await cleanCaracas(env)
  return batch(statements)
 }
 assert.equal((await send('review','leo',{id,decision:'accept'})).status,200)
 assert.equal(raw.prepare('SELECT approval_source FROM caracas_captures WHERE id=?').get(id).approval_source,'automatic')
 assert.equal(raw.prepare('SELECT count(*) n FROM campaign_credit').get().n,1)
})

// Step B: consent while paused, retention cutoffs and cleanup during a pause.
const day=86400000
async function sharedPhotos(){
 const db=setup(),{send,fund,key,env,raw}=db
 await send('owner','leo',{key});fund();await send('claim','worker',{});await send('claim','other',{})
 env.AI={run:async()=>clear}
 const shot={aiConsent:true,shareThumbnail:true,takenAt:Date.now(),lng:-66.89,accuracy:5}
 const ids=[]
 for(const [i,actor] of ['worker','other','worker'].entries()){
  const r=await send('placement',actor,{...shot,lat:10.49+i*.002,jpeg:frame(i)});assert.equal(r.status,201)
  const {id}=await r.json();assert.equal((await send('review','leo',{id,decision:'accept'})).status,200);ids.push(id)
 }
 for(let i=0;i<3;i++)await syncPosterGallery(env)
 const publicId=id=>raw.prepare('SELECT public_id FROM poster_gallery WHERE capture=?').get(id)?.public_id
 assert.ok(ids.every(publicId))
 // A request that arrives while paid work is paused or unfunded.
 async function paused(op,actor,x,e=env){
  const req=new Request('https://local.test/api/caracas/'+op,{method:'POST',headers:{origin:'https://local.test','x-ow-work-enabled':'no'}})
  try{return await caracas(req,e,{id:actor,hash:x=>createHash('sha256').update(x).digest('hex'),fail:(s,m)=>{throw Object.assign(Error(m),{status:s})},json:(o,s)=>Response.json(o,{status:s??200}),body:async()=>x})}catch(err){if(!err.status)throw err;return Response.json({error:err.message},{status:err.status})}
 }
 return {...db,ids,publicId,paused}
}
test('a contributor takes a shared photo down while work is unfunded; the public link stops at once; only their own photo, and the reviewer still moderates',async()=>{
 const {send,raw,ids:[mine,theirs,second],publicId,paused}=await sharedPhotos()
 const link=publicId(mine)
 assert.equal((await send('gallery/'+link,null)).status,200)
 // Paid work stays closed while paused.
 assert.equal((await paused('claim','worker',{})).status,503)
 assert.equal((await paused('placement','worker',{})).status,503)
 // No session, a bad id, or someone else's photo: nothing changes.
 assert.equal((await paused('hide-photo',null,{id:mine})).status,401)
 assert.equal((await paused('hide-photo','worker',{id:'not-a-capture'})).status,404)
 assert.equal((await paused('hide-photo','other',{id:mine})).status,404)
 assert.equal(raw.prepare('SELECT gallery_ok FROM caracas_captures WHERE id=?').get(mine).gallery_ok,1)
 // The contributor's own take-down works, and the old public link is gone with its bytes.
 assert.equal((await paused('hide-photo','worker',{id:mine})).status,200)
 assert.equal((await send('gallery/'+link,null)).status,404)
 assert.equal(publicId(mine),undefined)
 assert.equal((await (await send('gallery',null)).json()).photos.includes(link),false)
 assert.equal((await paused('hide-photo','worker',{id:mine})).status,200)
 // The campaign reviewer keeps a moderation take-down for any entry.
 const moderated=publicId(second)
 assert.equal((await paused('hide-photo','leo',{id:second})).status,200)
 assert.equal((await send('gallery/'+moderated,null)).status,404)
 assert.equal((await send('gallery/'+publicId(theirs),null)).status,200)
 // The contributor's own list stays readable and says work is not being accepted.
 const view=await(await send('','worker')).json()
 assert.equal(view.mine.find(r=>r.id===mine).gallery_ok,0)
})
test('with the campaign switched off, the worker route still forwards only reading your entries and taking a photo down',async()=>{
 const {send,raw,env,ids:[,theirs],publicId}=await sharedPhotos()
 const tok='c'.repeat(64);raw.prepare('UPDATE workers SET token_hash=? WHERE id=?').run(createHash('sha256').update(tok).digest('hex'),'other')
 const off={...env,CAMPAIGN_ENABLED:'0'},link=publicId(theirs)
 const call=(path,method='GET',data)=>worker.fetch(new Request('https://local.test/api/caracas'+path,{method,headers:{origin:'https://local.test',cookie:'ow_session='+tok,'content-type':'application/json','x-ow-work-enabled':'no'},body:data?JSON.stringify(data):undefined}),off)
 const summary=await call('');assert.equal(summary.status,200)
 const body=await summary.json();assert.equal(body.acceptingWork,false);assert.equal(body.mine.find(r=>r.id===theirs).gallery_ok,1)
 for(const [path,method] of [['/claim','POST'],['/gallery','GET'],['/gallery/'+link,'GET'],['/proof/'+theirs,'GET'],['/hide-photo','GET']])assert.equal((await call(path,method,method==='POST'?{}:undefined)).status,404)
 assert.equal((await call('/hide-photo','POST',{id:theirs})).status,200)
 assert.equal(publicId(theirs),undefined)
 assert.equal((await send('gallery/'+link,null)).status,404)
 // Turned back on with intake open, the summary reports work as accepted again.
 assert.equal((await(await send('','other')).json()).acceptingWork,true)
})
test('scheduled cleanup runs while the campaign is paused and never auto-approves',async()=>{
 const {env,raw,seed}=await galleryDb(),old=Date.now()-15*day
 const stale=seed({state:'review',uploaded:old,checked:old}),expired=seed({uploaded:old,checked:old}),waiting=seed({state:'pass'})
 const off={...env,CAMPAIGN_ENABLED:'0',CARACAS_AUTO_APPROVE:'1',LIVE_PAYMENTS:'on'},jobs=[]
 await worker.scheduled({scheduledTime:Date.UTC(2026,0,1,0,7)},off,{waitUntil:p=>jobs.push(p)})
 await Promise.allSettled(jobs)
 const row=id=>raw.prepare('SELECT state,jpeg FROM caracas_captures WHERE id=?').get(id)
 // Nobody can review while the campaign is off, so a pending entry keeps its evidence.
 assert.equal(row(stale).state,'review');assert.ok(row(stale).jpeg)
 assert.equal(row(expired).jpeg,null)
 assert.equal(row(waiting).state,'pass');assert.ok(row(waiting).jpeg)
 // Back on, the review deadline applies again.
 await cleanCaracas({...env,CAMPAIGN_ENABLED:'1'})
 assert.equal(row(stale).state,'rejected');assert.equal(row(stale).jpeg,null)
})
test('retention cutoffs purge photos at 30 days and keep approved GPS only while the open campaign needs it for spacing',async()=>{
 const {send,fund,key,raw,env}=setup();await send('owner','leo',{key});fund();await send('claim','worker',{});await send('claim','other',{})
 const {CAMPAIGN_CAPTURE_RETENTION_MS}=await import('../src/caracas.js');assert.equal(CAMPAIGN_CAPTURE_RETENTION_MS,30*day)
 const now=Date.now(),png=Buffer.from(frame(0),'base64')
 const insert=raw.prepare("INSERT INTO caracas_captures(id,worker,state,lat,lng,accuracy,taken,uploaded,checked,jpeg,digest,ai_consent,gallery_ok) VALUES(?,?,?,?,?,?,1,?,?,?,?,1,?)")
 const add=(who,state,uploaded,checked,lat,share=1)=>{const id=crypto.randomUUID();insert.run(id,who,state,lat,-66.89,5,uploaded,checked,state==='rejected'?null:png,id,share);return id}
 // Synthetic media only: one shared test frame and invented coordinates.
 const oldSpot=add('worker','approved',now-31*day,now-31*day,10.49)
 const recheck=add('worker','approved',now-31*day,now-5*day,10.495)
 const recent=add('worker','approved',now-10*day,now-10*day,10.5)
 const rejected=add('worker','rejected',now-31*day,now-31*day,10.51)
 const freshReject=add('worker','rejected',now-2*day,now-2*day,10.52)
 // A thumbnail left behind for a photo whose consent is already withdrawn.
 const hidden=add('other','approved',now-day,now-day,10.53,0)
 raw.prepare('INSERT INTO poster_gallery(capture,public_id,thumb) VALUES(?,?,?)').run(hidden,crypto.randomUUID(),png)
 const shown=add('other','approved',now-day,now-day,10.54)
 raw.prepare('INSERT INTO poster_gallery(capture,public_id,thumb) VALUES(?,?,?)').run(shown,crypto.randomUUID(),png)
 await cleanCaracas(env)
 const row=id=>({...raw.prepare('SELECT jpeg IS NOT NULL AS photo,lat IS NOT NULL AS gps FROM caracas_captures WHERE id=?').get(id)})
 assert.deepEqual(row(oldSpot),{photo:0,gps:1})
 assert.deepEqual(row(recheck),{photo:0,gps:1})
 assert.deepEqual(row(recent),{photo:1,gps:1})
 assert.deepEqual(row(rejected),{photo:0,gps:0})
 assert.deepEqual(row(freshReject),{photo:0,gps:1})
 const gallery=id=>raw.prepare('SELECT count(*) n FROM poster_gallery WHERE capture=?').get(id).n
 assert.equal(gallery(hidden),0);assert.equal(gallery(shown),1)
 // The open campaign still measures a new photo against the 31-day-old approved spot.
 const near=await send('placement','other',{aiConsent:true,jpeg:frame(7),takenAt:Date.now(),lat:10.4901,lng:-66.89,accuracy:5})
 assert.equal(near.status,422);assert.match((await near.json()).error,/50/)
 // Once the approved count reaches the goal, approved GPS stays for the grace period.
 const {CAMPAIGN_CLOSED_GPS_GRACE_MS}=await import('../src/caracas.js');assert.equal(CAMPAIGN_CLOSED_GPS_GRACE_MS,14*day)
 const approved=raw.prepare("SELECT count(*) n FROM caracas_captures WHERE state='approved'").get().n
 const goal=raw.prepare('SELECT poster_goal FROM caracas_job WHERE id=1').get().poster_goal
 raw.prepare('UPDATE caracas_job SET poster_goal=? WHERE id=1').run(approved)
 await cleanCaracas(env)
 for(const id of [oldSpot,recheck,recent,shown])assert.equal(row(id).gps,1)
 assert.equal(row(recent).photo,1)
 // A top-up inside the window reopens the campaign with its spacing references intact.
 raw.prepare('UPDATE caracas_job SET poster_goal=? WHERE id=1').run(goal)
 const reopened=await send('placement','other',{aiConsent:true,jpeg:frame(8),takenAt:Date.now(),lat:10.4901,lng:-66.89,accuracy:5})
 assert.equal(reopened.status,422);assert.match((await reopened.json()).error,/50/)
 // Closed again: still kept 12 days after the latest approval, gone after 16.
 raw.prepare('UPDATE caracas_job SET poster_goal=? WHERE id=1').run(approved)
 await cleanCaracas(env,now+12*day)
 for(const id of [oldSpot,recheck,recent,shown])assert.equal(row(id).gps,1)
 await cleanCaracas(env,now+16*day)
 for(const id of [oldSpot,recheck,recent,shown])assert.equal(row(id).gps,0)
})
test('approved GPS has a 180-day ceiling even while the campaign stays open below its goal',async()=>{
 const {send,fund,key,raw,env}=setup();await send('owner','leo',{key});fund();await send('claim','worker',{});await send('claim','other',{})
 const {CAMPAIGN_APPROVED_GPS_CEILING_MS}=await import('../src/caracas.js');assert.equal(CAMPAIGN_APPROVED_GPS_CEILING_MS,180*day)
 const now=Date.now(),insert=raw.prepare("INSERT INTO caracas_captures(id,worker,state,lat,lng,accuracy,taken,uploaded,checked,jpeg,digest,ai_consent,gallery_ok) VALUES(?,'worker','approved',?,-66.89,5,1,?,?,NULL,?,1,0)")
 const add=(age,lat)=>{const id=crypto.randomUUID();insert.run(id,lat,now-age,now-age,id);return id}
 // Synthetic coordinates only.
 const stale=add(181*day,10.49),kept=add(179*day,10.5)
 assert.ok(raw.prepare("SELECT count(*) n FROM caracas_captures WHERE state='approved'").get().n<raw.prepare('SELECT poster_goal FROM caracas_job WHERE id=1').get().poster_goal)
 await cleanCaracas(env)
 const gps=id=>raw.prepare('SELECT lat IS NOT NULL AND lng IS NOT NULL AS g FROM caracas_captures WHERE id=?').get(id).g
 assert.equal(gps(stale),0);assert.equal(gps(kept),1)
 // The 179-day-old spot is still a spacing reference for the open campaign.
 const near=await send('placement','other',{aiConsent:true,jpeg:frame(9),takenAt:Date.now(),lat:10.5001,lng:-66.89,accuracy:5})
 assert.equal(near.status,422);assert.match((await near.json()).error,/50/)
})
test('a late top-up after the GPS grace period sends a passing photo to manual review; intact references still auto-pass',async()=>{
 const {send,fund,key,raw,env}=setup();env.CARACAS_AUTO_APPROVE='1';env.LIVE_PAYMENTS='on'
 await send('owner','leo',{key});fund();await send('claim','worker',{});await send('claim','other',{})
 const shot=(i,lat)=>({aiConsent:true,jpeg:frame(20+i),takenAt:Date.now(),lat,lng:-66.89,accuracy:5})
 const state=async r=>{assert.equal(r.status,201);const {id}=await r.json();return raw.prepare('SELECT state,reason,lat IS NOT NULL AS gps FROM caracas_captures WHERE id=?').get(id)}
 // Intact references: a passing photo far from them is approved automatically.
 assert.equal((await state(await send('placement','worker',shot(0,10.49)))).state,'approved')
 assert.equal((await state(await send('placement','worker',shot(1,10.5)))).state,'approved')
 // The goal is reached, then the grace period runs out and the approved GPS goes.
 const goal=raw.prepare('SELECT poster_goal FROM caracas_job WHERE id=1').get().poster_goal
 raw.prepare('UPDATE caracas_job SET poster_goal=2 WHERE id=1').run()
 await cleanCaracas(env,Date.now()+16*day)
 assert.equal(raw.prepare("SELECT count(*) n FROM caracas_captures WHERE state='approved' AND lat IS NULL").get().n,2)
 // A top-up reopens the campaign. A photo on the old spot cannot be compared, so
 // it is neither refused as if the spot were at 0,0 nor passed automatically.
 raw.prepare('UPDATE caracas_job SET poster_goal=? WHERE id=1').run(goal)
 const late=await state(await send('placement','other',shot(2,10.4901)))
 assert.equal(late.state,'review');assert.match(late.reason,/distancia/)
 assert.equal(raw.prepare("SELECT count(*) n FROM campaign_credit").get().n,2)
 await cleanCaracas(env)
 assert.equal(raw.prepare("SELECT count(*) n FROM caracas_captures WHERE state='approved'").get().n,2)
})
