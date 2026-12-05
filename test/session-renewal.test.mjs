import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import worker from '../src/worker.js'
import front from '../front/entry.js'

function bind(db){return{async batch(q){db.exec('BEGIN');try{const result=[];for(const stmt of q)result.push(await stmt.run());db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}},prepare(sql){const stmt=db.prepare(sql);const b=(...vars)=>({bind:b,first:async k=>{const row=stmt.get(...vars);return k?(row?.[k]??null):row||null},all:async()=>({results:stmt.all(...vars)}),run:async()=>({meta:{changes:stmt.run(...vars.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x)).changes}})});return b()}}}
function freshDb(){const db=new DatabaseSync(':memory:');for(const f of fs.readdirSync(new URL('../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())db.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));return db}

// 400 days in seconds. Written out here on purpose, so a change to the constant has to change this test too.
const LIFETIME=34560000
const full=token=>'ow_session='+token+'; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age='+LIFETIME
const tokenOf=setCookie=>setCookie.match(/^ow_session=([a-f\d]{64});/)[1]

function setup(extra={}){
 const db=freshDb(),env={DB:bind(db),...extra},origin=extra.origin||'https://test.invalid'
 const call=(path,{cookie='',body}={})=>worker.fetch(new Request(origin+'/api/'+path,{method:body?'POST':'GET',headers:{cookie,origin,'content-type':'application/json'},body:body?JSON.stringify(body):undefined}),env)
 return {db,env,call}
}
const snapshot=db=>JSON.stringify(db.prepare('SELECT id,token_hash,recovery_hash,created FROM workers ORDER BY id').all())

test('a returning worker gets the same cookie back with the full attributes and the 400-day lifetime on the load call',async()=>{
 const {db,call}=setup()
 const token=tokenOf((await call('session',{body:{}})).headers.get('set-cookie'))
 const before=snapshot(db)
 const r=await call('nostr/status',{cookie:'other=1; ow_session='+token})
 assert.equal(r.status,200)
 assert.equal(r.headers.get('set-cookie'),full(token))
 assert.equal(r.headers.get('cache-control'),'no-store')
 assert.equal((await r.json()).signedIn,false)
 // The GET stays side-effect free: no new worker, no token rotation, nothing else written.
 assert.equal(snapshot(db),before)
})

test('an unknown or malformed cookie is not renewed and answers as before, while a known one in the same database is',async()=>{
 const {db,call}=setup()
 const known=tokenOf((await call('session',{body:{}})).headers.get('set-cookie'))
 const before=snapshot(db)
 const plain=await(await call('nostr/status')).json()
 for(const cookie of ['ow_session='+'a'.repeat(64),'ow_session=not-a-token','ow_session='+known.slice(1),'']){
  const r=await call('nostr/status',{cookie})
  assert.equal(r.status,200)
  assert.equal(r.headers.get('set-cookie'),null,cookie)
  assert.deepEqual(await r.json(),plain)
 }
 assert.equal(snapshot(db),before)
 assert.equal((await call('nostr/status',{cookie:'ow_session='+known})).headers.get('set-cookie'),full(known))
})

test('new, restored and renewed cookies share one lifetime; the loopback preview keeps its no-Secure cookie on renewal',async()=>{
 const {call}=setup()
 const created=(await call('session',{body:{}})).headers.get('set-cookie'),a=tokenOf(created)
 assert.equal(created,full(a))
 const {code}=await(await call('recovery/save',{body:{},cookie:'ow_session='+a})).json()
 const restored=(await call('recovery/restore',{body:{code}})).headers.get('set-cookie'),b=tokenOf(restored)
 assert.notEqual(b,a)
 assert.equal(restored,full(b))
 assert.equal((await call('nostr/status',{cookie:'ow_session='+b})).headers.get('set-cookie'),full(b))
 // The restored-away token no longer maps to a worker, so it is not renewed.
 assert.equal((await call('nostr/status',{cookie:'ow_session='+a})).headers.get('set-cookie'),null)

 const local=setup({PLANNER_LOCAL:'1',origin:'http://127.0.0.1:8787'})
 const preview=(await local.call('session',{body:{}})).headers.get('set-cookie'),t=tokenOf(preview)
 const expected='ow_session='+t+'; HttpOnly; SameSite=Strict; Path=/; Max-Age='+LIFETIME
 assert.equal(preview,expected)
 assert.equal((await local.call('nostr/status',{cookie:'ow_session='+t})).headers.get('set-cookie'),expected)
})

test('the public front passes the renewal Set-Cookie through on the load call, with work paused and open',async()=>{
 const {db,call}=setup()
 const token=tokenOf((await call('session',{body:{}})).headers.get('set-cookie'))
 const brain={fetch:r=>worker.fetch(r,{DB:bind(db)})}
 for(const open of ['no','yes']){
  const r=await front.fetch(new Request('https://brain.openwork.works/api/nostr/status',{headers:{cookie:'ow_session='+token}}),{BRAIN:brain,OPEN_FOR_WORK:open,PILOT_TOKEN:'0'.repeat(64)})
  assert.equal(r.status,200,open)
  assert.equal(r.headers.get('set-cookie'),full(token),open)
  const unknown=await front.fetch(new Request('https://brain.openwork.works/api/nostr/status',{headers:{cookie:'ow_session='+'b'.repeat(64)}}),{BRAIN:brain,OPEN_FOR_WORK:open,PILOT_TOKEN:'0'.repeat(64)})
  assert.equal(unknown.status,200,open)
  assert.equal(unknown.headers.get('set-cookie'),null,open)
 }
})
