import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import worker from '../src/worker.js'
import {dbFixture} from './helpers/campaign-ledger.mjs'
import {Fake,invoice,meltMint} from './helpers/cashu.mjs'
function bind(db){return{async batch(q){db.exec('BEGIN');try{const result=[];for(const stmt of q)result.push(await stmt.run());db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}},prepare(sql){const stmt=db.prepare(sql);const b=(...vars)=>({bind:b,first:async k=>{const row=stmt.get(...vars);return k?(row?.[k]??null):row||null},all:async()=>({results:stmt.all(...vars)}),run:async()=>({meta:{changes:stmt.run(...vars.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x)).changes}})});return b()}}}
test('real Worker handler enforces private review, funding, sessions, duplication, recovery and earned credit',async()=>{
 const db=new DatabaseSync(':memory:');for(const f of fs.readdirSync(new URL('../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())db.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'))
 const env={DB:bind(db),REVIEW_TOKEN:'test-only'},origin='https://test.invalid'
 async function call(path,{cookie,body,admin,foreign}={}){return worker.fetch(new Request(origin+'/api/'+path,{method:body?'POST':'GET',headers:{cookie:cookie||'',origin:foreign?'https://other.invalid':origin,'content-type':'application/json',authorization:admin?'Bearer test-only':''},body:body?JSON.stringify(body):undefined}),env)}
 const session=async()=>(await call('session',{body:{}})).headers.get('set-cookie').split(';')[0]
 const a=await session(),b=await session()
 const body={mission:'place',takenAt:Date.now(),position:{lat:1,lng:1,accuracy:10},jpeg:Buffer.from([255,216,255,...Array(80).fill(4),255,217]).toString('base64')}
 assert.equal((await call('submit',{body,cookie:a})).status,409)
 db.exec("UPDATE missions SET budget=30 WHERE id='place'")
 assert.equal((await call('submit',{body,cookie:a,foreign:true})).status,403)
 assert.equal((await call('submit',{body,cookie:a})).status,201)
 assert.deepEqual(await(await call('submit',{body,cookie:a})).json(),{state:'pending',replayed:true});
 assert.equal((await call('submit',{body,cookie:b})).status,409)
 assert.equal((await call('review/queue')).status,403)
 const [row]=await (await call('review/queue',{admin:true})).json()
 assert.equal((await call('review/'+row.id+'/photo')).status,403)
 const approve=()=>call('review/'+row.id+'/accept',{admin:true,body:{}}).then(r=>r.json())
 assert.deepEqual(await approve(),{changed:true});assert.deepEqual(await approve(),{changed:false})
 assert.equal((await(await call('status',{cookie:a})).json()).earned,10)
 assert.equal((await(await call('status',{cookie:b})).json()).earned,0)
 const {code}=await(await call('recovery/save',{body:{},cookie:a})).json()
 const c=(await call('recovery/restore',{body:{code}})).headers.get('set-cookie').split(';')[0]
 assert.equal((await(await call('status',{cookie:c})).json()).earned,10)
 assert.equal((await(await call('status',{cookie:a})).json()).earned,0)
 assert.ok(!(await(await call('ranks')).text()).includes('position'))
})
test('Hackathon pin credits a fresh in-range photo on submission without an image reviewer',async()=>{
 const d=new DatabaseSync(':memory:');for(const f of fs.readdirSync(new URL('../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())d.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'))
 const env={DB:bind(d),PLACE_CHECK:'location'},origin='https://test.invalid';let cookie=''
 const call=(path,b)=>worker.fetch(new Request(origin+'/api/'+path,{method:b?'POST':'GET',headers:{cookie,origin,'content-type':'application/json'},body:b?JSON.stringify(b):undefined}),env)
 cookie=(await call('session',{})).headers.get('set-cookie').split(';')[0]
 d.exec("UPDATE missions SET budget=20 WHERE id='place'")
 const x={mission:'place',jpeg:Buffer.from([255,216,255,...Array(80).fill(3),255,217]).toString('base64'),takenAt:Date.now(),position:{lat:1,lng:2,accuracy:10}}
 assert.equal((await call('submit',x)).status,503)
 d.exec("INSERT INTO place_policy VALUES(1,'pin','Hackathon',1,2,60,NULL)")
 for(const position of [{lat:1.1,lng:2,accuracy:5},{lat:1,lng:2,accuracy:75}])assert.equal((await call('submit',{...x,position})).status,422)
 assert.equal((await call('submit',{...x,takenAt:0})).status,400)
 assert.equal(d.prepare('SELECT count(*) AS n FROM submissions').get().n,0)
 const page={...x,mission:'book',permission:true,jpeg:x.jpeg.replace('AwMD','AgIC')};d.exec("UPDATE missions SET budget=40 WHERE id='book'")
 assert.equal((await call('submit',page)).status,403)
 assert.deepEqual(await(await call('submit',x)).json(),{state:'accepted'})
 assert.deepEqual(await(await call('submit',x)).json(),{state:'accepted',replayed:true})
 const status=await(await call('status')).json();assert.equal(status.earned,10);assert.equal(status.level,2);assert.equal(status.firstPlace.amount,10);assert.equal(status.places,1);assert.deepEqual(await(await call('submit',page)).json(),{state:'pending'});assert.equal((await call('submit',{mission:'nuance',text:'a standing example'})).status,403);assert.equal(status.history[0].reviewReason,'location_only')
 assert.equal(d.prepare("SELECT budget FROM missions WHERE id='place'").get().budget,10)
 assert.equal((await call('place-review/next')).status,410)
 assert.equal(d.prepare('SELECT count(*) AS n FROM wallet_payouts').get().n,0)
})

test('sign out revokes every Nostr grant and challenge without disconnecting the worker balance',async()=>{
 const db=new DatabaseSync(':memory:')
 for(const f of fs.readdirSync(new URL('../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())
  db.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'))
 const env={DB:bind(db)},origin='https://test.invalid'
 const call=(path,{cookie='',post=false,site=origin}={})=>worker.fetch(new Request(origin+'/api/'+path,{
  method:post?'POST':'GET',headers:{cookie,origin:site}
 }),env)
 const cookie=(await call('session',{post:true})).headers.get('set-cookie').split(';')[0]
 const workerId=db.prepare('SELECT id FROM workers').get().id
 const tables=['nostr_login','reviewer_login','map_reviewer_login'],key='c'.repeat(64),until=Date.now()+3600000
 for(const name of tables)db.prepare('INSERT INTO '+name+' VALUES(?,?,?,?,?)').run(workerId,'challenge',until,key,until)
 db.exec("UPDATE missions SET budget=30 WHERE id='place'")
 db.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES('credited',?,'place',10,0,'{}','proof')").run(workerId)
 db.exec("UPDATE submissions SET state='accepted' WHERE id='credited'")
 assert.equal((await call('nostr/logout',{cookie,post:true,site:'https://other.invalid'})).status,403)
 assert.equal((await (await call('nostr/status',{cookie})).json()).signedIn,true)
 assert.equal((await call('nostr/logout',{cookie,post:true})).status,200)
 assert.equal((await call('nostr/logout',{cookie,post:true})).status,200)
 for(const name of tables)assert.deepEqual({...db.prepare('SELECT pubkey,nonce,deadline,until_ms FROM '+name).get()},{pubkey:key,nonce:null,deadline:0,until_ms:0})
 assert.equal((await (await call('nostr/status',{cookie})).json()).signedIn,false)
 assert.equal((await call('wallet/balance',{cookie})).status,401)
 assert.equal((await (await call('status',{cookie})).json()).earned,10)
})

test('account setup is shown only to the browser of an unlinked worker with available earnings',async()=>{
 const db=new DatabaseSync(':memory:')
 for(const f of fs.readdirSync(new URL('../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())
  db.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'))
 const env={DB:bind(db)},origin='https://test.invalid'
 const call=(path,cookie='',post=false)=>worker.fetch(new Request(origin+'/api/'+path,{
  method:post?'POST':'GET',headers:{cookie,origin}
 }),env)
 const session=async()=>(await call('session','',true)).headers.get('set-cookie').split(';')[0]
 const status=async cookie=>(await call('nostr/status',cookie)).json()
 const workerCookie=await session(),id=db.prepare('SELECT id FROM workers').get().id
 const visitorCookie=await session()
 assert.equal((await status(workerCookie)).earningsSetup,undefined)
 db.exec("UPDATE missions SET budget=30 WHERE id='place'")
 db.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES('setup',?,'place',10,0,'{}','setup')").run(id)
 db.exec("UPDATE submissions SET state='accepted' WHERE id='setup'")
 const targeted=await call('nostr/status',workerCookie)
 assert.equal(targeted.headers.get('cache-control'),'no-store')
 assert.deepEqual(await targeted.json(),{signedIn:false,taskMap:false,testimonialReview:false,campaignMap:false,earningsSetup:true})
 assert.equal((await status(visitorCookie)).earningsSetup,undefined)
 assert.equal((await status('')).earningsSetup,undefined)
 db.prepare('INSERT INTO nostr_login VALUES(?,NULL,0,?,?)').run(id,'c'.repeat(64),Date.now()+60000)
 assert.equal((await status(workerCookie)).earningsSetup,undefined)
 await call('nostr/logout',workerCookie,true)
 assert.equal((await status(workerCookie)).earningsSetup,undefined)
 assert.equal(db.prepare('SELECT sats FROM wallet_available WHERE worker=?').get(id).sats,10)
})

// Audit H2: a recovery restore is a new browser credential. It spends the code and
// signs out every Nostr grant and challenge until the signer signs again.
// `given`: a database that already holds every migration (and, for a withdrawal, a funded wallet).
async function recoveryFixture(given){
 const {createHash}=await import('node:crypto'),{schnorr}=await import('@noble/curves/secp256k1.js'),{bech32}=await import('@scure/base')
 const db=given||new DatabaseSync(':memory:')
 if(!given)for(const f of fs.readdirSync(new URL('../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())
  db.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'))
 const key=()=>schnorr.utils.randomSecretKey(),hex=secret=>Buffer.from(schnorr.getPublicKey(secret)).toString('hex')
 const npub=secret=>bech32.encode('npub',bech32.toWords(schnorr.getPublicKey(secret)))
 const admin=key(),campaign=key(),additional=key()
 // Like bind(), plus read batches, which the job dashboard uses.
 const read=sql=>/^\s*(select|with)\b/i.test(sql)
 const DB={async batch(q){db.exec('BEGIN');try{const out=q.map(s=>s.step());db.exec('COMMIT');return out}catch(e){db.exec('ROLLBACK');throw e}},prepare(sql){
  const st=db.prepare(sql),b=(...v)=>({bind:b,first:async k=>{const r=st.get(...v);return k?(r?.[k]??null):r||null},all:async()=>({results:st.all(...v)}),
   run:async()=>({meta:{changes:st.run(...v).changes}}),step:()=>read(sql)?{results:st.all(...v),meta:{}}:{results:[],meta:{changes:st.run(...v).changes}}})
  return b()}}
 const env={DB,LIVE_PAYMENTS:'on',PLANNER_ENABLED:'1',CAMPAIGN_ENABLED:'1',WORLD_MAP_REVIEWER_NPUB:npub(admin),
  CARACAS_REVIEWER_NPUB:npub(campaign),CARACAS_ADDITIONAL_REVIEWER_NPUB:npub(additional)},origin='https://test.invalid'
 const call=(path,cookie='',data)=>worker.fetch(new Request(origin+'/api/'+path,{method:data?'POST':'GET',
  headers:{cookie,origin,'content-type':'application/json','x-ow-work-enabled':'yes'},body:data?JSON.stringify(data):undefined}),env)
 const session=async()=>(await call('session','',{})).headers.get('set-cookie').split(';')[0]
 const challenge=async(cookie,prefix='nostr/')=>(await call(prefix+'challenge',cookie,{})).json()
 const sign=(event,secret)=>{
  event.pubkey=hex(secret)
  event.id=createHash('sha256').update(JSON.stringify([0,event.pubkey,event.created_at,event.kind,event.tags,event.content])).digest('hex')
  event.sig=Buffer.from(schnorr.sign(Buffer.from(event.id,'hex'),secret)).toString('hex')
  return {event}
 }
 const login=async(cookie,secret,prefix='nostr/')=>(await call(prefix+'login',cookie,sign(await challenge(cookie,prefix),secret))).status
 const status=async cookie=>(await call('nostr/status',cookie)).json()
 const workerOf=()=>db.prepare('SELECT id FROM workers ORDER BY rowid DESC').get().id
 const earn=(id,n)=>{
  db.exec("UPDATE missions SET budget=budget+10 WHERE id='place'")
  db.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES(?,?,'place',10,0,'{}',?)").run('earned-'+n,id,'proof-'+n)
  db.prepare("UPDATE submissions SET state='accepted' WHERE id=?").run('earned-'+n)
 }
 const restore=async code=>{const r=await call('recovery/restore','',{code});return {status:r.status,cookie:r.headers.get('set-cookie')?.split(';')[0]}}
 const saveCode=async cookie=>(await(await call('recovery/save',cookie,{})).json()).code
 const row=(table,id)=>({...db.prepare('SELECT pubkey,nonce,deadline,until_ms FROM '+table+' WHERE worker=?').get(id)})
 // The job dashboard's campaign summary needs a funded campaign; only its sign-in gate matters here.
 const adminJobs=async(cookie,body)=>{env.CAMPAIGN_ENABLED='0';try{const r=await call('admin/jobs',cookie);return body?r.json():r.status}finally{env.CAMPAIGN_ENABLED='1'}}
 return {db,env,call,adminJobs,session,challenge,sign,login,status,workerOf,earn,restore,saveCode,row,key,hex,admin,campaign,additional}
}

test('recovery spends its code once and signs out every role and challenge, keeping the historical signer',async()=>{
 const f=await recoveryFixture(),{call,adminJobs,status,login,restore,saveCode,row,hex}=f
 // Worker A: personal sign-in with the admin key (admin, planner organizer) plus the legacy task-map sign-in.
 const a=await f.session(),aid=f.workerOf();f.earn(aid,1)
 assert.equal(await login(a,f.admin),200);assert.equal(await login(a,f.admin,'task-map/'),200)
 // Worker B: the additional poster reviewer. Worker C: the campaign reviewer, no personal sign-in.
 const b=await f.session(),bid=f.workerOf();assert.equal(await login(b,f.additional),200)
 const c=await f.session(),cid=f.workerOf();assert.equal(await login(c,f.campaign,'caracas/reviewer-'),200)
 assert.deepEqual(await status(a),{signedIn:true,taskMap:true,testimonialReview:false,campaignMap:false})
 assert.equal(await adminJobs(a),200)
 assert.equal((await call('planner/campaigns',a)).status,200)
 assert.equal((await call('task-map',a)).status,200)
 assert.equal((await call('wallet/balance',a)).status,200)
 assert.equal((await status(b)).campaignMap,true)
 assert.equal((await status(c)).testimonialReview,true)
 // The operator's earnings setup cohort: A and B have signed in, C has only a campaign sign-in.
 f.db.prepare('INSERT INTO earnings_setup_baseline VALUES(1,?)').run(Date.now())
 for(const id of [aid,bid,cid])f.db.prepare('INSERT INTO earnings_setup_cohort VALUES(?)').run(id)
 const counts={total:3,signedIn:2,needsSetup:1,withdrew:0}
 assert.deepEqual({...(await adminJobs(a,true)).earningsSetup},counts)
 const codes=[await saveCode(a),await saveCode(b),await saveCode(c)]
 // Challenges outstanding at the moment of recovery.
 const personal=await f.challenge(a),world=await f.challenge(a,'task-map/'),campaign=await f.challenge(c,'caracas/reviewer-')
 // Two restores race on one code: exactly one wins.
 const race=await Promise.all([restore(codes[0]),restore(codes[0])])
 assert.deepEqual(race.map(r=>r.status).sort(),[200,403])
 const a2=race.find(r=>r.status===200).cookie
 assert.equal((await restore(codes[0])).status,403)
 assert.equal(f.db.prepare('SELECT recovery_hash FROM workers WHERE id=?').get(aid).recovery_hash,null)
 const b2=(await restore(codes[1])).cookie,c2=(await restore(codes[2])).cookie
 assert.equal((await restore(codes[1])).status,403);assert.equal((await restore(codes[2])).status,403)
 // Rows stay, with the signer, so admin counts and the setup prompt still see a past sign-in.
 for(const [table,id,secret] of [['nostr_login',aid,f.admin],['map_reviewer_login',aid,f.admin],['nostr_login',bid,f.additional],['reviewer_login',cid,f.campaign]])
  assert.deepEqual(row(table,id),{pubkey:hex(secret),nonce:null,deadline:0,until_ms:0})
 // The recovered browser holds no role until its signer signs again.
 assert.deepEqual(await status(a2),{signedIn:false,taskMap:false,testimonialReview:false,campaignMap:false})
 assert.equal(await adminJobs(a2),401)
 assert.equal((await call('planner/campaigns',a2)).status,401)
 assert.equal((await call('task-map',a2)).status,403)
 assert.equal((await call('wallet/balance',a2)).status,401)
 assert.equal((await status(b2)).campaignMap,false)
 assert.equal((await status(c2)).testimonialReview,false)
 assert.equal((await(await call('status',a2)).json()).earned,10)
 // The previous browsers are signed out.
 for(const old of [a,b,c]){
  assert.deepEqual(await status(old),{signedIn:false,taskMap:false,testimonialReview:false,campaignMap:false})
  assert.equal((await call('recovery/save',old,{})).status,401)
 }
 assert.equal(await adminJobs(a),401)
 // Challenges issued before the recovery are dead, whoever signs them.
 assert.equal((await call('nostr/login',a2,f.sign(personal,f.admin))).status,403)
 assert.equal((await call('task-map/login',a2,f.sign(world,f.admin))).status,403)
 assert.equal((await call('caracas/reviewer-login',c2,f.sign(campaign,f.campaign))).status,403)
 assert.equal(row('nostr_login',aid).until_ms,0)
 // A known worker who signed in before is not shown the first-time setup prompt.
 assert.equal((await status(a2)).earningsSetup,undefined)
 // Signing again restores each role in the recovered browser.
 assert.equal(await login(a2,f.admin),200);assert.equal(await login(c2,f.campaign,'caracas/reviewer-'),200)
 assert.deepEqual(await status(a2),{signedIn:true,taskMap:true,testimonialReview:false,campaignMap:false})
 assert.equal(await adminJobs(a2),200)
 assert.deepEqual({...(await adminJobs(a2,true)).earningsSetup},counts)
 assert.equal((await status(c2)).testimonialReview,true)
 assert.equal((await(await call('wallet/balance',a2)).json()).available,10)
})

test('a legacy worker with only a recovery code restores, signs in with any key, sees the balance and can withdraw',async()=>{
 const f=await recoveryFixture(),{call,status,restore}=f
 const legacy=await f.session(),id=f.workerOf();f.earn(id,1)
 assert.equal((await status(legacy)).earningsSetup,true)
 const code=await f.saveCode(legacy)
 const restored=(await restore(code)).cookie
 assert.equal((await restore(code)).status,403)
 assert.equal((await status(legacy)).earningsSetup,undefined)
 assert.equal((await status(restored)).earningsSetup,true)
 assert.equal((await call('wallet/balance',restored)).status,401)
 assert.equal(await f.login(restored,f.key()),200)
 assert.equal((await status(restored)).signedIn,true)
 assert.equal((await(await call('wallet/balance',restored)).json()).available,10)
 assert.equal((await call('wallet/pay',restored,{})).status,400) // Past every sign-in gate, at invoice validation.
 assert.equal((await call('wallet/pay',legacy,{})).status,401)
 // A new code can be saved for the next recovery.
 assert.match(await f.saveCode(restored),/^[a-f0-9]{64}$/)
})

// Audit H1: only the enrolled payout key, signed in the last five minutes, withdraws.
// wallet/pay with an empty body answers 400 (invoice validation) once every sign-in
// gate has passed, and 403 when the payout key gate refuses. No mint is reached.
const payoutKey=(f,id)=>f.db.prepare('SELECT payout_pubkey FROM workers WHERE id=?').get(id).payout_pubkey
const available=(f,id)=>f.db.prepare('SELECT sats FROM wallet_available WHERE worker=?').get(id)?.sats??0
const verified=async(f,cookie)=>(await(await f.call('wallet/balance',cookie)).json()).withdrawalVerified
const withdraw=async(f,cookie)=>(await f.call('wallet/pay',cookie,{})).status

test('only the enrolled payout key withdraws: another signer with the same cookie is refused',async()=>{
 const f=await recoveryFixture(),owner=f.key(),thief=f.key()
 const cookie=await f.session(),id=f.workerOf();f.earn(id,1)
 assert.equal(await f.login(cookie,owner),200)
 assert.equal(payoutKey(f,id),f.hex(owner))
 assert.equal(await verified(f,cookie),true)
 assert.equal(await withdraw(f,cookie),400)
 // Someone holding the same cookie signs in with their own key.
 assert.equal(await f.login(cookie,thief),200)
 assert.equal((await f.status(cookie)).signedIn,true)
 assert.equal(payoutKey(f,id),f.hex(owner))
 assert.equal(await verified(f,cookie),false)
 const r=await f.call('wallet/pay',cookie,{})
 assert.equal(r.status,403)
 assert.equal((await r.json()).error,'Sign again with the Nostr account linked to your earnings.')
 // The enrolled key signs again and withdraws.
 assert.equal(await f.login(cookie,owner),200)
 assert.equal(await withdraw(f,cookie),400)
 assert.equal(available(f,id),10)
})

test('a sign-in older than five minutes cannot withdraw until the enrolled key signs again',async()=>{
 const f=await recoveryFixture(),owner=f.key()
 const cookie=await f.session(),id=f.workerOf();f.earn(id,1)
 assert.equal(await f.login(cookie,owner),200)
 const age=ms=>f.db.prepare('UPDATE nostr_login SET until_ms=? WHERE worker=?').run(Date.now()+8*3600000-ms,id)
 age(4*60000);assert.equal(await withdraw(f,cookie),400)
 // Signed in six minutes ago: still signed in for the rest of the app, not for a withdrawal.
 age(6*60000)
 assert.equal((await f.status(cookie)).signedIn,true)
 assert.equal(await verified(f,cookie),false)
 assert.equal(await withdraw(f,cookie),403)
 // Signing out also ends it.
 assert.equal(await f.login(cookie,owner),200);assert.equal(await withdraw(f,cookie),400)
 await f.call('nostr/logout',cookie,{})
 assert.equal(await withdraw(f,cookie),401)
 assert.equal(await f.login(cookie,owner),200);assert.equal(await withdraw(f,cookie),400)
 assert.equal(available(f,id),10)
})

test('a worker with a balance and no key enrolls on the first personal sign-in, then withdraws',async()=>{
 const f=await recoveryFixture(),first=f.key()
 const cookie=await f.session(),id=f.workerOf();f.earn(id,1)
 assert.equal(payoutKey(f,id),null)
 // The setup prompt sends this worker to sign in; that sign-in is the enrollment.
 assert.equal((await f.status(cookie)).earningsSetup,true)
 assert.equal(await withdraw(f,cookie),401)
 assert.equal(await f.login(cookie,first),200)
 assert.equal(payoutKey(f,id),f.hex(first))
 assert.equal(await verified(f,cookie),true)
 assert.equal(await withdraw(f,cookie),400)
 assert.equal(available(f,id),10)
})

test('a reviewer-only sign-in does not enroll a payout key or authorize a withdrawal',async()=>{
 const f=await recoveryFixture()
 const cookie=await f.session(),id=f.workerOf();f.earn(id,1)
 // The task-map reviewer counts as signed in for the app, and the campaign reviewer signs in too.
 assert.equal(await f.login(cookie,f.admin,'task-map/'),200)
 assert.equal(await f.login(cookie,f.campaign,'caracas/reviewer-'),200)
 assert.equal((await f.status(cookie)).signedIn,true)
 assert.equal(payoutKey(f,id),null)
 assert.equal(await verified(f,cookie),false)
 assert.equal(await withdraw(f,cookie),403)
 // A personal sign-in enrolls.
 assert.equal(await f.login(cookie,f.admin),200)
 assert.equal(payoutKey(f,id),f.hex(f.admin))
 assert.equal(await withdraw(f,cookie),400)
})

test('an enrolled payout key cannot be changed by any code path or by a direct UPDATE',async()=>{
 const f=await recoveryFixture(),owner=f.key(),other=f.key()
 const cookie=await f.session(),id=f.workerOf();f.earn(id,1)
 assert.equal(await f.login(cookie,owner),200)
 const enrolled=f.hex(owner)
 // Code paths: another personal key, reviewer sign-ins, sign-out, recovery, a new recovery code.
 assert.equal(await f.login(cookie,other),200)
 assert.equal(await f.login(cookie,f.admin,'task-map/'),200)
 assert.equal(await f.login(cookie,f.campaign,'caracas/reviewer-'),200)
 await f.call('nostr/logout',cookie,{})
 const restored=(await f.restore(await f.saveCode(cookie))).cookie
 assert.equal(await f.login(restored,other),200)
 assert.match(await f.saveCode(restored),/^[a-f0-9]{64}$/)
 assert.equal(payoutKey(f,id),enrolled)
 // Direct writes.
 assert.throws(()=>f.db.prepare('UPDATE workers SET payout_pubkey=? WHERE id=?').run(f.hex(other),id),/payout key already enrolled/)
 assert.throws(()=>f.db.prepare('UPDATE workers SET payout_pubkey=NULL WHERE id=?').run(id),/payout key already enrolled/)
 assert.throws(()=>f.db.prepare('UPDATE workers SET token_hash=token_hash,payout_pubkey=? WHERE id=?').run(f.hex(other),id),/payout key already enrolled/)
 f.db.prepare('UPDATE workers SET payout_pubkey=? WHERE id=?').run(enrolled,id) // Same value: no change, allowed.
 assert.equal(payoutKey(f,id),enrolled)
 assert.equal(await withdraw(f,restored),403)
 assert.equal(available(f,id),10)
})

test('migration 0054 backfills each payout key from the personal signer already on record',()=>{
 const db=new DatabaseSync(':memory:'),files=fs.readdirSync(new URL('../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort()
 assert.ok(files.includes('0054.sql'))
 const run=f=>db.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'))
 for(const f of files.filter(f=>f<'0054.sql'))run(f)
 const k=c=>c.repeat(64),worker=id=>db.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,0)').run(id,'t-'+id)
 const sign=(table,id,pubkey,until=Date.now()+60000)=>db.prepare('INSERT INTO '+table+' VALUES(?,NULL,0,?,?)').run(id,pubkey,until)
 for(const id of ['personal','map','both','none','campaign','signedout','challenge'])worker(id)
 sign('nostr_login','personal',k('a'))
 sign('map_reviewer_login','map',k('b'))
 sign('nostr_login','both',k('c'));sign('map_reviewer_login','both',k('d'))
 sign('reviewer_login','campaign',k('e'))
 sign('nostr_login','signedout',k('f'),0) // Signed out or recovered: 0052 keeps the pubkey.
 db.prepare('INSERT INTO nostr_login VALUES(?,?,?,NULL,0)').run('challenge','nonce',Date.now()+60000) // Challenge only, never signed.
 sign('map_reviewer_login','challenge',k('9'))
 run('0054.sql')
 const got=Object.fromEntries(db.prepare('SELECT id,payout_pubkey FROM workers').all().map(r=>[r.id,r.payout_pubkey]))
 // A map reviewer sign-in is not a personal sign-in: those workers enroll on their first personal one.
 assert.deepEqual(got,{personal:k('a'),map:null,both:k('c'),none:null,campaign:null,signedout:k('f'),challenge:null})
 // The backfilled key is held by the guard like any enrolled key.
 assert.throws(()=>db.prepare("UPDATE workers SET payout_pubkey=? WHERE id='personal'").run(k('1')),/payout key already enrolled/)
 // After the migration, a map reviewer sign-in no longer enrolls; a personal sign-in does.
 sign('map_reviewer_login','none',k('2'))
 db.prepare("UPDATE map_reviewer_login SET pubkey=? WHERE worker='none'").run(k('2'))
 assert.equal(db.prepare("SELECT payout_pubkey FROM workers WHERE id='none'").get().payout_pubkey,null)
 db.prepare("INSERT INTO nostr_login VALUES('none','n',1,NULL,0)").run()
 db.prepare("UPDATE nostr_login SET nonce=NULL,pubkey=?,until_ms=? WHERE worker='none'").run(k('3'),Date.now()+60000)
 assert.equal(db.prepare("SELECT payout_pubkey FROM workers WHERE id='none'").get().payout_pubkey,k('3'))
})

test('after a recovery restore, a legacy worker enrolls and withdraws and an enrolled worker must use that key, with balances unchanged',async()=>{
 const f=await recoveryFixture(),enrolledKey=f.key(),other=f.key(),newcomer=f.key()
 const legacy=await f.session(),lid=f.workerOf();f.earn(lid,1)
 const known=await f.session(),kid=f.workerOf();f.earn(kid,2)
 assert.equal(await f.login(known,enrolledKey),200)
 const total=()=>f.db.prepare('SELECT sum(sats) AS n FROM wallet_available').get().n
 const before={legacy:available(f,lid),known:available(f,kid),total:total()}
 const check=()=>assert.deepEqual({legacy:available(f,lid),known:available(f,kid),total:total()},before)
 const legacyBack=(await f.restore(await f.saveCode(legacy))).cookie
 const knownBack=(await f.restore(await f.saveCode(known))).cookie
 check()
 // Legacy worker: no key on record, so the first personal sign-in after recovery enrolls.
 assert.equal(payoutKey(f,lid),null)
 assert.equal(await withdraw(f,legacyBack),401)
 assert.equal(await f.login(legacyBack,newcomer),200)
 assert.equal(payoutKey(f,lid),f.hex(newcomer))
 assert.equal(await withdraw(f,legacyBack),400)
 check()
 // Enrolled worker: recovery signed every key out; a different key cannot withdraw.
 assert.equal(await withdraw(f,knownBack),401)
 assert.equal(await f.login(knownBack,other),200)
 assert.equal(await verified(f,knownBack),false)
 assert.equal(await withdraw(f,knownBack),403)
 assert.equal(await f.login(knownBack,enrolledKey),200)
 assert.equal(await verified(f,knownBack),true)
 assert.equal(await withdraw(f,knownBack),400)
 assert.equal(payoutKey(f,kid),f.hex(enrolledKey))
 check()
 // Balances never move between accounts: each worker sees only its own.
 assert.equal((await(await f.call('wallet/balance',legacyBack)).json()).available,10)
 assert.equal((await(await f.call('wallet/balance',knownBack)).json()).available,10)
})

// Audit H1 evidence on the step D pattern: a funded launch wallet and a real melt
// through the Worker route, the Forge transport and the repo's fake mint.
test('end to end: the enrolled signer withdraws and the balance drops; another signer with the same cookie moves nothing',async t=>{
 const mint=new Fake(),{d}=await dbFixture(mint),f=await recoveryFixture(d)
 f.env.WALLET_KEY='f3'.repeat(32)
 const owner=f.key(),other=f.key(),cookie=await f.session(),id=f.workerOf();f.earn(id,1)
 // Only the Forge transport calls fetch here; it reaches the melt stub, nothing else.
 const stub=meltMint(mint,10),calls=[],realFetch=globalThis.fetch;t.after(()=>{globalThis.fetch=realFetch})
 // Over HTTP the melt answer carries the quote's fields, as a real mint's does.
 let quote
 const routes={'GET /v1/keysets':()=>stub.getKeySets(),'POST /v1/melt/quote/bolt11':async b=>(quote=await stub.createMeltQuoteBolt11(b)),
  'POST /v1/melt/bolt11':async b=>({...quote,...await stub.meltBolt11(b)}),'POST /v1/restore':b=>stub.restore(b)}
 globalThis.fetch=async(url,init={})=>{const u=new URL(url),k=(init.method||'GET')+' '+u.pathname;calls.push(k);return routes[k]?Response.json(await routes[k](init.body?JSON.parse(init.body):undefined)):Response.json({detail:'unexpected '+k},{status:500})}
 const pay=salt=>f.call('wallet/pay',cookie,{invoice:invoice(10,Date.now(),salt)})
 const ledger=()=>({available:available(f,id),payouts:d.prepare('SELECT count(*) n FROM wallet_payouts').get().n,unspent:d.prepare("SELECT count(*) n FROM wallet_proofs WHERE state='unspent'").get().n})
 assert.equal(await f.login(cookie,owner),200)
 assert.equal(payoutKey(f,id),f.hex(owner))
 // A different signer with the same cookie: refused before any mint call, nothing recorded or spent.
 assert.equal(await f.login(cookie,other),200)
 const before=ledger();assert.equal(before.available,10)
 const refused=await pay(77)
 assert.equal(refused.status,403)
 assert.deepEqual(ledger(),before);assert.deepEqual(calls,[])
 // The enrolled signer signs again and the withdrawal completes against the mint.
 assert.equal(await f.login(cookie,owner),200)
 const done=await pay(78)
 assert.equal(done.status,200)
 assert.deepEqual(await done.json(),{state:'paid',amount:10,fee:1})
 assert.ok(calls.includes('POST /v1/melt/bolt11'))
 assert.equal(available(f,id),before.available-10)
 assert.equal(d.prepare("SELECT count(*) n FROM wallet_payouts WHERE worker=? AND state='paid' AND amount=10").get(id).n,1)
 // Nothing left: a second payment is refused on the balance, and the other signer still moves nothing.
 assert.equal(await f.login(cookie,other),200)
 assert.equal((await pay(79)).status,403)
 assert.equal(available(f,id),0)
})
