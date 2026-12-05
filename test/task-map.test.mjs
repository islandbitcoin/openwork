import {seedPayoutReadiness} from './helpers/payout-readiness.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import worker from '../src/worker.js'
import {jobAdmin} from '../src/job-admin.js'
import {marketWork,expireMarketClaims} from '../src/market-work.js'

function migrated(){const db=new DatabaseSync(':memory:');for(const f of fs.readdirSync(new URL('../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())db.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));return db}
function bind(db){return{async batch(q){db.exec('BEGIN');try{const out=[];for(const s of q)out.push(await (s.readOnly?s.all():s.run()));db.exec('COMMIT');return out}catch(e){db.exec('ROLLBACK');throw e}},prepare(sql){const stmt=db.prepare(sql);const b=(...vars)=>({bind:b,readOnly:/^\s*(WITH|SELECT)\b/i.test(sql),first:async k=>{const row=stmt.get(...vars);return k?(row?.[k]??null):row||null},all:async()=>({results:stmt.all(...vars)}),run:async()=>({meta:{changes:stmt.run(...vars.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x)).changes}})});return b()}}}
import {schnorr} from '@noble/curves/secp256k1.js'
import {bech32} from '@scure/base'
import {taskMap} from '../src/task-map.js'
import {taskBounds,WORLD} from '../public/task-bounds.js'
const mapOf=env=>taskMap(env.DB)
test('world view fits empty, local, international and dateline completions',()=>{
 assert.deepEqual(taskBounds([]),WORLD)
 const one=taskBounds([[10,-66]]);assert.ok(one[0]<10&&one[1]>10&&one[2]<-66&&one[3]>-66)
 assert.ok(taskBounds([[5,179.9],[6,-179.9]])[3]-taskBounds([[5,179.9],[6,-179.9]])[2]<1)
 const many=taskBounds([[37,-122],[10,-66],[-1,36]]);assert.ok(many[0]<-1&&many[1]>37&&many[2]<-122&&many[3]>36)
})
test('worldwide approvals require a distinct signed Nostr session and keep only rounded locations',async()=>{
 const db=migrated()
 db.exec("INSERT INTO workers(id,token_hash,created) VALUES('w1','h1',1),('w2','h2',1),('w3','h3',1),('w4','h4',1); UPDATE missions SET budget=1000 WHERE id IN ('place','book')")
 // Submissions start pending at the mission's reward, then a reviewer decides.
 const submit=db.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) SELECT ?,?,id,reward,?,?,? FROM missions WHERE id=?")
 submit.run('s1','w1',1,JSON.stringify({position:{lat:10.4806123,lng:-66.9036789,accuracy:9}}),'a','place')
 submit.run('s2','w2',2,JSON.stringify({position:{lat:10.65,lng:-71.61,accuracy:9}}),'b','place')
 submit.run('s3','w3',3,JSON.stringify({position:{lat:7.89,lng:-72.5,accuracy:9}}),'c','place')   // Cúcuta, just over the border in Colombia
 submit.run('s4','w4',4,JSON.stringify({position:{lat:10.4787,lng:-66.9002,accuracy:9}}),'d','place') // ~400 m from s1, same 0.01° cell
 db.exec("UPDATE submissions SET state='accepted',reviewed=5 WHERE id IN ('s1','s3','s4')")
 const env={DB:bind(db),REVIEW_TOKEN:'test-only'}
 const sk=schnorr.utils.randomSecretKey(),pub=schnorr.getPublicKey(sk);env.WORLD_MAP_REVIEWER_NPUB=bech32.encode('npub',bech32.toWords(pub))
 const origin='https://test.invalid',call=(p,body,cookie='')=>worker.fetch(new Request(origin+'/api/'+p,{method:body?'POST':'GET',headers:{origin,cookie,'content-type':'application/json'},body:body?JSON.stringify(body):undefined}),env)
 assert.equal((await call('task-map')).status,401)
 assert.equal((await call('admin/jobs')).status,401)
 const r=await call('session',{}),cookie=r.headers.get('set-cookie').split(';')[0]
 assert.equal((await call('task-map',null,cookie)).status,403)
 assert.equal((await call('admin/jobs',null,cookie)).status,401)
 const e=await(await call('task-map/challenge',{},cookie)).json()
 assert.equal(e.tags[0][1],origin+'/api/task-map/login')
 e.pubkey=Buffer.from(pub).toString('hex');e.id=createHash('sha256').update(JSON.stringify([0,e.pubkey,e.created_at,e.kind,e.tags,e.content])).digest('hex')
 e.sig=Buffer.from(schnorr.sign(Buffer.from(e.id,'hex'),sk)).toString('hex')
 assert.equal((await call('task-map/login',{event:{...e,sig:'0'.repeat(128)}},cookie)).status,403)
 assert.equal((await call('task-map/login',{event:e},cookie)).status,200)
 assert.equal((await call('task-map/login',{event:e},cookie)).status,403)
 assert.equal(db.prepare('select count(*) as n from reviewer_login').get().n,0)
 const res=await call('task-map',null,cookie);assert.equal(res.status,200)
 db.exec('UPDATE map_reviewer_login SET until_ms=1');assert.equal((await call('task-map',null,cookie)).status,403)
 assert.equal((await call('league')).status,401)
 for(const [secret,allowed] of [[schnorr.utils.randomSecretKey(),false],[sk,true]]){
  const challenge=await(await call('nostr/challenge',{},cookie)).json()
  challenge.pubkey=Buffer.from(schnorr.getPublicKey(secret)).toString('hex')
  challenge.id=createHash('sha256').update(JSON.stringify([0,challenge.pubkey,challenge.created_at,challenge.kind,challenge.tags,challenge.content])).digest('hex')
  challenge.sig=Buffer.from(schnorr.sign(Buffer.from(challenge.id,'hex'),secret)).toString('hex')
  assert.equal((await call('nostr/login',{event:challenge},cookie)).status,200)
  assert.equal((await call('nostr/login',{event:challenge},cookie)).status,403)
  assert.deepEqual(await(await call('nostr/status',null,cookie)).json(),{signedIn:true,taskMap:allowed,campaignMap:false,testimonialReview:false})
  assert.equal((await call('league',null,cookie)).status,200)
  assert.equal((await call('task-map',null,cookie)).status,allowed?200:403)
  const jobs=await call('admin/jobs',null,cookie)
  assert.equal(jobs.status,allowed?200:403)
  assert.equal(jobs.headers.get('cache-control'),'no-store')
  if(allowed)assert.deepEqual((await jobs.json()).jobs,[])
 }
 const out=await res.json()
 // Sorted by value, so the order says nothing about when or where from each task came.
 assert.deepEqual(out,{withoutLocation:0,points:[[7.89,-72.5,'approved'],[10.48,-66.9,'approved'],[10.48,-66.9,'approved']]})
 // Nearby tasks are indistinguishable: s1 and s4 come back with identical coordinates
 assert.deepEqual(out.points[1],out.points[2])
 assert.ok(out.points.every(([lat,lng])=>Math.abs(Math.round(lat*100)-lat*100)<1e-9&&Math.abs(Math.round(lng*100)-lng*100)<1e-9))
 assert.ok(!JSON.stringify(out).match(/\bw[1-4]\b/))
})

test('task map maps poster placements and Caracas captures to outcomes',async()=>{
 const d=migrated(),env={DB:bind(d),REVIEW_TOKEN:'test-only'},origin='https://test.invalid'
 const person=()=>{const id=randomUUID();d.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,?)').run(id,createHash('sha256').update(id).digest('hex'),Date.now());return {id}}
 // A funded poster task, set up the way league.test.mjs funds one.
 d.exec("INSERT INTO wallet_keysets(id,unit,input_fee_ppk,keys,added) VALUES('fake-keys','sat',0,'{}',0)")
 const post=(owner,count)=>{const id=randomUUID()
  d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,state,created,request_key,poster) VALUES(?,?,'Task','Details',1,'draft',0,?,?)").run(id,owner.id,id,count===null?null:JSON.stringify({count}))
  d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,1,'open','sealed',?,?,1,0)").run(id,id,id)
  d.prepare("UPDATE market_deposits SET state='minting',outputs_enc='test' WHERE task=?").run(id)
  d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,'fake-keys',1,'test',?)").run(randomUUID().replaceAll('-','').padEnd(66,'0'),'market:'+id)
  d.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(id)
  return id}
 const work=async(task,action,who,data)=>{const req=new Request(origin+'/api/market/'+task+'/'+action,{method:'POST',headers:{origin}})
  try{return await marketWork(req,env,{id:who.id,payoutsReady:async()=>true,body:async()=>data??{},json:o=>({status:200,o}),fail:(status,msg)=>{throw Object.assign(Error(msg),{status})}},task,action)}catch(e){if(!e.status)throw e;return {status:e.status,o:{error:e.message}}}}
 const place=(task,lat,lng)=>{const a=d.prepare('SELECT id FROM market_attempts WHERE task=?').get(task),t=Date.now()
  d.prepare('INSERT INTO market_placements(id,attempt,digest,lat,lng,accuracy,taken,uploaded,permitted,jpeg) VALUES(?,?,?,?,?,5,?,?,1,?)').run(randomUUID(),a.id,createHash('sha256').update(randomUUID()).digest('hex'),lat,lng,t,t,new Uint8Array(32))}

 const owner=person(),w=person(),idle=person()
 const task=post(owner,2),open=post(owner,1),general=post(owner,null),draft=randomUUID()
 d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,state,created,request_key) VALUES(?,?,'Unpublished title','Private information',1,'draft',0,?)").run(draft,owner.id,draft)
 d.exec('INSERT INTO impression_price(id,unit,quoted) VALUES(1,1000,1)')
 assert.equal((await work(task,'claim',w)).status,200)
 assert.equal((await work(open,'claim',idle)).status,200)
 place(task,10.5,-66.85);place(task,10.5,-66.84)
 place(open,10.52,-66.8)   // its attempt stays claimed: never submitted, so never shown

 // Caracas captures: 'pass' passed the vision check but still waits for the owner.
 const c=person();d.prepare('INSERT INTO caracas_members(worker,joined) VALUES(?,1)').run(c.id)
 const capture=d.prepare("INSERT INTO caracas_captures(id,worker,state,lat,lng,taken,uploaded,digest,ai_consent) VALUES(?,?,?,?,?,1,1,?,1)")
 capture.run('cap-checking',c.id,'checking',10.4,-66.9,'d1')
 capture.run('cap-pass',c.id,'pass',10.41,-66.9,'d2')
 capture.run('cap-approved',c.id,'approved',10.42,-66.9,'d3')
 capture.run('cap-rejected',c.id,'rejected',null,null,'d4')   // rejection removes the location

 const captures=[[10.42,-66.9,'approved']]
 assert.deepEqual(await mapOf(env),{withoutLocation:0,points:captures})
 const v=await work(task,'submit',w,{text:'Both posters are up.'})
 assert.equal(v.status,200)
 assert.deepEqual(await mapOf(env),{withoutLocation:0,points:captures})
 assert.equal((await work(task,'review',owner,{submission:v.o.submission.id,decision:'accept'})).status,200)
 assert.deepEqual(await mapOf(env),{withoutLocation:0,points:[...captures,[10.5,-66.85,'approved'],[10.5,-66.84,'approved']]})

 const adminEnv={...env,CAMPAIGN_ENABLED:'1'}
 const report=search=>jobAdmin(adminEnv,new URLSearchParams(search),(status,error)=>{throw Object.assign(Error(error),{status})})
 const {summary,jobs}=await report('')
 assert.deepEqual({...summary},{jobs:5,open:1,inProgress:1,completed:1,drafts:1,awaitingFunding:2,toReview:2,fundedSats:3,creditedSats:1,withdrawnSats:0,filteredCount:5})
 assert.ok(!JSON.stringify(jobs).includes('Unpublished title'))
 assert.equal(jobs.find(job=>job.id===general).kind,'marketplace')
 const {job}=await report({job:task})
 assert.equal(job.kind,'poster_job')
 assert.equal(job.approved,1)
 assert.equal(job.creditedSats,1)
 assert.equal(job.fundedSlots,1)
 const pending=await report({filter:'needs_review'})
 assert.equal(pending.summary.filteredCount,1);assert.deepEqual(pending.jobs.map(j=>[j.id,j.review]),[['caracas-posters',2]])
 assert.notEqual(pending.jobs[0].state,'in_review');assert.equal((await report({filter:'needs_review',page:'2'})).jobs.length,0)
 assert.equal((await report({filter:'completed'})).jobs[0].id,task)
 assert.equal((await report({filter:'awaiting_funding'})).jobs.length,2)
 await assert.rejects(report({job:draft}),{status:404})
 await assert.rejects(report({filter:'invalid'}),{status:400})
 assert.equal((await work(general,'claim',w)).status,200)
 const textWork=await work(general,'submit',w,{text:'Text-only task complete.'})
 assert.equal((await work(general,'review',owner,{submission:textWork.o.submission.id,decision:'accept'})).status,200)
 const worldMap=await mapOf(env)
 assert.equal(worldMap.points.length,3);assert.equal(worldMap.withoutLocation,1)
})

test('only a full admin sign-in can remove a posted task; funds and the original claimant survive',async()=>{
 const d=migrated(),origin='https://test.invalid',env={DB:bind(d),LIVE_PAYMENTS:'on'}
 seedPayoutReadiness(d)
 const pk=Buffer.from(schnorr.getPublicKey(schnorr.utils.randomSecretKey())),other=Buffer.from(schnorr.getPublicKey(schnorr.utils.randomSecretKey()))
 env.WORLD_MAP_REVIEWER_NPUB=bech32.encode('npub',bech32.toWords(pk))
 const make=(key,scope='nostr_login')=>{
  const id=randomUUID(),token=createHash('sha256').update(id).digest('hex')
  d.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)').run(id,createHash('sha256').update(token).digest('hex'))
  if(key)d.prepare('INSERT INTO '+scope+'(worker,deadline,pubkey,until_ms) VALUES(?,0,?,?)').run(id,key.toString('hex'),Date.now()+60000)
  return {id,token}
 }
 const admin=make(pk),readOnly=make(pk,'map_reviewer_login'),stranger=make(other),poster=make(),workerA=make()
 d.exec("INSERT INTO wallet_keysets(id,unit,input_fee_ppk,keys,added) VALUES('fake-keys','sat',0,'{}',0)")
 const post=()=>{const id=randomUUID()
  d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,created,request_key) VALUES(?,?,'Post','details',1,0,?)").run(id,poster.id,id)
  d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,1,'open','sealed',?,?,1,0)").run(id,id,id)
  d.prepare("UPDATE market_deposits SET state='minting',outputs_enc='test' WHERE task=?").run(id)
  d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,'fake-keys',1,'test',?)").run(randomUUID().replaceAll('-','').padEnd(66,'0'),'market:'+id)
  d.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(id)
  return id}
 const request=(path,person,data,site=origin)=>worker.fetch(new Request(origin+'/api/'+path,{method:data===undefined?'GET':'POST',headers:{origin:site,'x-ow-work-enabled':'yes','content-type':'application/json',...(person?{cookie:'ow_session='+person.token}:{})},body:JSON.stringify(data)}),env)
 const del=(person,job,site)=>request('admin/jobs/remove',person,{job},site)
 const task=post(),path='market/'+task,unrelated=post()
 const details=(id,who)=>request('admin/jobs?job='+id,who).then(r=>r.json()).then(v=>v.job)
 assert.equal((await details(task,readOnly)).canRemove,false);assert.equal((await details(task,admin)).canRemove,true)
 for(const [person,status] of [[null,401],[stranger,403],[readOnly,403],[poster,401]])assert.equal((await del(person,task)).status,status)
 assert.equal((await del(admin,task,'https://elsewhere.invalid')).status,403)
 assert.equal((await del(admin,'caracas-posters')).status,400);assert.equal((await del(admin,'first-impressions')).status,400)
 assert.equal((await del(admin,randomUUID())).status,404)
 assert.ok((await (await request('market')).json()).tasks.some(j=>j.id===task))
 assert.equal((await request(path+'/claim',workerA,{})).status,200)
 for(let i=0;i<2;i++)assert.deepEqual(await(await del(admin,task)).json(),{removed:true})
 assert.equal((await details(task,admin)).canRemove,false)
 const ownerView=await(await request(path,poster)).json();assert.equal(ownerView.task.removed,true)
 assert.equal((await request(path,workerA)).status,200)
 for(const suffix of ['','/work','/media'])assert.equal((await request(path+suffix,stranger)).status,404)
 assert.equal((await request(path+'/claim',stranger,{})).status,404)
 assert.equal(d.prepare('SELECT admin FROM market_removals WHERE task=?').get(task).admin,admin.id)
 assert.equal(d.prepare('SELECT state FROM market_reward_holds WHERE task=?').get(task).state,'held')
 const submit=await(await request(path+'/submit',workerA,{text:'work done'})).json()
 assert.equal(submit.state,'submitted')
 assert.equal((await request(path+'/review',poster,{submission:submit.submission.id,decision:'accept'})).status,200)
 assert.equal(d.prepare('SELECT state FROM market_reward_holds WHERE task=?').get(task).state,'credited')
 assert.equal(d.prepare('SELECT sats FROM wallet_available WHERE worker=?').get(workerA.id).sats,1)
 for(const close of ['rejected','expired','unclaimed']){
  const job=post(),p='market/'+job
  if(close!=='unclaimed')assert.equal((await request(p+'/claim',workerA,{})).status,200)
  assert.equal((await del(admin,job)).status,200)
  if(close==='rejected'){
   const s=await(await request(p+'/submit',workerA,{text:'second answer'})).json()
   assert.equal((await request(p+'/review',poster,{submission:s.submission.id,decision:'reject'})).status,200)
  }else if(close==='expired'){
   await expireMarketClaims(env.DB,Date.now()+2*86400000,job)
  }
  const list=await(await request('market')).json();assert.ok(!list.tasks.some(j=>j.id===job));assert.ok(list.tasks.some(j=>j.id===unrelated))
  assert.equal((await request(p+'/claim',stranger,{})).status,404)
  assert.throws(()=>d.prepare("INSERT INTO market_attempts(id,task,worker,state,created,expires) VALUES(?,?,?,'claimed',0,100)").run(randomUUID(),job,stranger.id),/task not available/)
  assert.equal((await(await request(p,poster)).json()).task.state,'removed')
  assert.equal(d.prepare('SELECT state FROM market_reward_holds WHERE task=?').get(job).state,'held')
 }
 const archived=await(await request('admin/jobs?filter=removed',admin)).json()
 assert.equal(archived.jobs.length,4);assert.equal(archived.summary.open,1)
 assert.equal(archived.summary.creditedSats,1);assert.equal(archived.summary.fundedSats,5)
 assert.equal(d.prepare('SELECT count(*) AS n FROM wallet_payouts').get().n,0)
})

test('Jobs admin tracks the fixed earnings group and counts only settled withdrawals since its baseline',async()=>{
 const {Fake}=await import('./helpers/cashu.mjs')
 const {dbFixture}=await import('./helpers/campaign-ledger.mjs')
 const {d}=await dbFixture(new Fake())
 const adminKey=schnorr.getPublicKey(schnorr.utils.randomSecretKey()),adminHex=Buffer.from(adminKey).toString('hex')
 const env={DB:bind(d),WORLD_MAP_REVIEWER_NPUB:bech32.encode('npub',bech32.toWords(adminKey))}
 const token='a'.repeat(64),blank='b'.repeat(64)
 const insert=d.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)')
 for(const id of ['admin','ordinary','paid','pending','untouched','outside-group']){
  insert.run(id,createHash('sha256').update(id==='admin'?token:id==='ordinary'?blank:id).digest('hex'))
 }
 const signin=d.prepare('INSERT INTO nostr_login VALUES(?,NULL,0,?,?)')
 signin.run('admin',adminHex,Date.now()+60000)
 signin.run('ordinary','f'.repeat(64),Date.now()+60000)
 const call=(cookie)=>worker.fetch(new Request('https://test.invalid/api/admin/jobs',{headers:{cookie:cookie?'ow_session='+cookie:''}}),env)
 assert.equal((await call()).status,401)
 assert.equal((await call(blank)).status,403)
 assert.equal((await (await call(token)).json()).earningsSetup,null)
 d.exec("INSERT INTO earnings_setup_baseline VALUES(1,1000); INSERT INTO earnings_setup_cohort VALUES('paid'),('pending'),('untouched')")
 signin.run('paid','d'.repeat(64),0) // A worker who already signed out still counts.
 signin.run('pending','c'.repeat(64),Date.now()+60000)
 signin.run('outside-group','e'.repeat(64),Date.now()+60000)
 d.exec("UPDATE missions SET budget=30 WHERE id='place'")
 for(const id of ['paid','pending','outside-group']){
  d.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES(?,?,'place',10,0,'{}',?)").run(id,id,id)
  d.prepare("UPDATE submissions SET state='accepted' WHERE id=?").run(id)
 }
 const fund=(workerId,id,stamp,settled)=>{
  const y=randomUUID().replaceAll('-','').padEnd(66,'0'),task=randomUUID()
  d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,created,request_key) VALUES(?,'ordinary','Test','Test',1,0,?)").run(task,task)
  d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,1,'open','test',?,?,1,0)").run(task,task,task)
  d.prepare("UPDATE market_deposits SET state='minting',outputs_enc='test' WHERE task=?").run(task)
  d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) SELECT ?,id,1,'test','market:'||? FROM wallet_keysets LIMIT 1").run(y,task)
  d.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(task)
  d.prepare("INSERT INTO wallet_payouts VALUES(?,?,1,1,1,0,NULL,?,?,?,'seal','seal',100000,'new',?,?)").run(id,workerId,id,id,id,stamp,stamp)
  d.prepare("UPDATE wallet_proofs SET state='reserved',payout=? WHERE y=?").run(id,y)
  d.prepare("UPDATE wallet_payouts SET state='reserved' WHERE id=?").run(id)
  if(settled)d.prepare("UPDATE wallet_payouts SET state='paid',change=0 WHERE id=?").run(id)
 }
 fund('pending','old-payment',900,true)
 fund('pending','not-paid',1100,false)
 fund('paid','first',1100,true)
 fund('paid','second',1200,true)
 fund('outside-group','untracked',1200,true)
 const result=await (await call(token)).json()
 assert.deepEqual(result.earningsSetup,{total:3,signedIn:2,needsSetup:1,withdrew:1})
})
