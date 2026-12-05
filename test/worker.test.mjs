import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import worker from '../src/worker.js'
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
