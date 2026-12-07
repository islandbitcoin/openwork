import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import {recoveryFixture} from './helpers/worker-fixture.mjs'

// Changing the withdrawal key (migration 0055, src/payout-key.js).
// "Withdraws" = /api/wallet/pay, signed by the cookie's last personal signer over a
// placeholder invoice, answers 400 (every gate passed, stopped at invoice validation);
// "refused" = 403. No mint is reached. `verified` is the balance's payoutKeyFresh (the
// old withdrawalVerified): a sign-in by the enrolled key in the last five minutes.
const DAY=86400000,WAIT=14*DAY
const payoutKey=(f,id)=>f.db.prepare('SELECT payout_pubkey FROM workers WHERE id=?').get(id).payout_pubkey
const withdraw=async(f,cookie)=>(await f.withdraw(cookie)).status
const verified=async(f,cookie)=>(await(await f.call('wallet/balance',cookie)).json()).payoutKeyFresh
const changes=(f,id)=>f.db.prepare('SELECT * FROM payout_key_changes WHERE worker=? ORDER BY id').all(id).map(r=>({...r}))
const latest=(f,id)=>changes(f,id).at(-1)
const hex=b=>b instanceof Uint8Array?Buffer.from(b).toString('hex'):b
const dump=(db,sql)=>JSON.stringify(db.prepare(sql).all(),(k,v)=>hex(v))
// Every recorded balance, their total, and every ledger row. Nothing in this
// procedure may change any of them.
function ledger(db){
 const names=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name GLOB 'wallet_*' OR name='submissions') ORDER BY name").all().map(r=>r.name)
 // New sessions add zero rows to the view; any balance that moves shows here.
 const out={available:dump(db,'SELECT worker,sats FROM wallet_available WHERE sats!=0 ORDER BY worker'),total:db.prepare('SELECT sum(sats) AS n FROM wallet_available').get().n}
 for(const name of names)out[name]=dump(db,'SELECT * FROM '+name+' ORDER BY 1')
 return out
}
const frozen=f=>{const before=ledger(f.db);return()=>assert.deepEqual(ledger(f.db),before)}
let earned=0
// A worker with 10 sats whose key `owner` is enrolled by a personal sign-in.
async function enrolled(f){
 const owner=f.key(),cookie=await f.session(),id=f.workerOf();f.earn(id,'k'+(++earned))
 assert.equal(await f.login(cookie,owner),200)
 assert.equal(payoutKey(f,id),f.hex(owner))
 return {owner,cookie,id}
}
// The database clock: unixepoch() in every trigger and route query reads this
// override, so a test moves time instead of backdating rows. clock(ms) sets the
// offset from the real time.
const clockOf=f=>{let off=0;f.db.function('unixepoch',{varargs:true,deterministic:false},()=>Math.floor((Date.now()+off)/1000));return ms=>{off=ms}}
// A waiting request written straight to the table, asked `ago` ms ago by the DB clock
// (the DB refuses one more than a minute in the past or the future).
const askRaw=(f,id,pubkey,ago=0)=>f.db.prepare(`INSERT INTO payout_key_changes(worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state)
 SELECT id,'wait',payout_pubkey,?,unixepoch()*1000-?,unixepoch()*1000-?+1209600000,'waiting' FROM workers WHERE id=?`).run(pubkey,ago,ago,id)
const nowRaw=(f,id,pubkey)=>f.db.prepare(`INSERT INTO payout_key_changes(worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state,ended_ms)
 SELECT id,'now',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000,'done',unixepoch()*1000 FROM workers WHERE id=?`).run(pubkey,id)
const ageGrant=(f,id,ms)=>f.db.prepare('UPDATE nostr_login SET until_ms=? WHERE worker=?').run(Date.now()+8*3600000-ms,id)

test('migration 0055: one waiting request per worker, also for a direct INSERT',async()=>{
 const f=await recoveryFixture(),{id}=await enrolled(f),check=frozen(f)
 askRaw(f,id,f.hex(f.key()))
 assert.throws(()=>askRaw(f,id,f.hex(f.key())),/key change already waiting/)
 // The partial unique index holds even without the trigger's check.
 f.db.exec('DROP TRIGGER check_payout_key_change')
 assert.throws(()=>askRaw(f,id,f.hex(f.key())),/UNIQUE/)
 assert.equal(changes(f,id).length,1)
 check()
})

test('migration 0055: a direct key write aborts while a change waits, after it is done and after a later one is stopped',async()=>{
 const f=await recoveryFixture(),clock=clockOf(f),{owner,id}=await enrolled(f),admin=await enrolled(f),next=f.key(),third=f.key(),check=frozen(f)
 const writes=key=>{
  for(const k of [f.hex(f.key()),f.hex(owner),f.hex(next),f.hex(third)].filter(k=>k!==key)){
   assert.throws(()=>f.db.prepare('UPDATE workers SET payout_pubkey=? WHERE id=?').run(k,id),/payout key already enrolled/)
   assert.throws(()=>f.db.prepare('UPDATE workers SET token_hash=token_hash,payout_pubkey=? WHERE id=?').run(k,id),/payout key already enrolled/)
  }
  assert.throws(()=>f.db.prepare('UPDATE workers SET payout_pubkey=NULL WHERE id=?').run(id),/payout key already enrolled/)
  assert.equal(payoutKey(f,id),key)
 }
 askRaw(f,id,f.hex(next));writes(f.hex(owner))
 // A matured request: the direct write to its own new key still aborts; only completing it moves the key.
 f.db.exec('DROP INDEX one_waiting_payout_key_change');f.db.exec('DROP TRIGGER check_payout_key_change')
 f.db.prepare("UPDATE payout_key_changes SET state='cancelled',ended_ms=unixepoch()*1000,ended_by='old_key' WHERE worker=?").run(id)
 askRaw(f,id,f.hex(next));clock(WAIT+DAY)
 assert.throws(()=>f.db.prepare('UPDATE workers SET payout_pubkey=? WHERE id=?').run(f.hex(next),id),/payout key already enrolled/)
 f.db.prepare("UPDATE payout_key_changes SET state='done',ended_ms=unixepoch()*1000 WHERE worker=? AND state='waiting'").run(id)
 assert.equal(payoutKey(f,id),f.hex(next));writes(f.hex(next))
 askRaw(f,id,f.hex(third))
 f.db.prepare("UPDATE payout_key_changes SET state='stopped',ended_ms=unixepoch()*1000,ended_by='admin',stopped_by=? WHERE worker=? AND state='waiting'").run(admin.id,id)
 writes(f.hex(next))
 check()
})

test('migration 0055: request rows complete only when due, are fixed once written, never deleted, and a now needs a fresh grant',async()=>{
 const f=await recoveryFixture(),{owner,id}=await enrolled(f),admin=await enrolled(f),next=f.hex(f.key())
 const other=await enrolled(f),third=await enrolled(f),fresh=await enrolled(f),clock=clockOf(f),check=frozen(f)
 ageGrant(f,id,6*60000)
 askRaw(f,id,next);clock(WAIT-60000)
 assert.throws(()=>f.db.prepare("UPDATE payout_key_changes SET state='done',ended_ms=unixepoch()*1000 WHERE worker=?").run(id),/key change not due/)
 assert.equal(payoutKey(f,id),f.hex(owner))
 for(const [col,v] of [['worker',admin.id],['kind',"'now'"],['old_pubkey',"'"+'1'.repeat(64)+"'"],['new_pubkey',"'"+'2'.repeat(64)+"'"],['requested_ms','requested_ms-1'],['due_ms','due_ms-1'],['id','id+100']])
  assert.throws(()=>f.db.prepare(`UPDATE payout_key_changes SET ${col}=${col==='worker'?'?':v} WHERE worker=?`).run(...(col==='worker'?[v,id]:[id])),/key change record is fixed/,col)
 f.db.prepare("UPDATE payout_key_changes SET state='cancelled',ended_ms=unixepoch()*1000,ended_by='old_key' WHERE worker=?").run(id)
 // A terminal row never changes again, to any state.
 for(const set of ["state='waiting',ended_ms=NULL,ended_by=NULL","state='done'","state='stopped',ended_by='admin',stopped_by='"+admin.id+"'","ended_ms=0"])
  assert.throws(()=>f.db.prepare('UPDATE payout_key_changes SET '+set+' WHERE worker=?').run(id),/key change record is fixed/,set)
 assert.throws(()=>f.db.prepare('DELETE FROM payout_key_changes WHERE worker=?').run(id),/key change records are kept/)
 // A matured request can no longer be cancelled or stopped: it completes.
 askRaw(f,other.id,next);clock(2*WAIT)
 assert.throws(()=>f.db.prepare("UPDATE payout_key_changes SET state='cancelled',ended_ms=unixepoch()*1000,ended_by='old_key' WHERE worker=?").run(other.id),/key change is due/)
 assert.throws(()=>f.db.prepare("UPDATE payout_key_changes SET state='stopped',ended_ms=unixepoch()*1000,ended_by='admin',stopped_by=? WHERE worker=?").run(admin.id,other.id),/key change is due/)
 // A given id must be above every earlier id of the worker (the guard reads the latest by id),
 // and an id below 1 is refused, so no row can sit under the one that set the key.
 const ownId=latest(f,id).id
 assert.throws(()=>f.db.prepare(`INSERT INTO payout_key_changes(id,worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state)
  SELECT ?,id,'wait',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000+1209600000,'waiting' FROM workers WHERE id=?`).run(ownId,next,id),/key change out of order/)
 clock(0)
 assert.throws(()=>f.db.prepare(`INSERT INTO payout_key_changes(id,worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state,ended_ms)
  SELECT -1,id,'now',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000,'done',unixepoch()*1000 FROM workers WHERE id=?`).run(next,fresh.id),/CHECK constraint/)
 // An immediate change: the enrolled key's personal grant six minutes old, signed out,
 // or only a reviewer sign-in with that key, is not enough.
 ageGrant(f,third.id,6*60000)
 assert.throws(()=>nowRaw(f,third.id,next),/old key must sign/)
 await f.call('nostr/logout',third.cookie,{})
 assert.throws(()=>nowRaw(f,third.id,next),/old key must sign/)
 f.db.prepare('INSERT INTO map_reviewer_login VALUES(?,NULL,0,?,?)').run(third.id,payoutKey(f,third.id),Date.now()+8*3600000)
 f.db.prepare('INSERT INTO reviewer_login VALUES(?,NULL,0,?,?)').run(third.id,payoutKey(f,third.id),Date.now()+8*3600000)
 assert.throws(()=>nowRaw(f,third.id,next),/old key must sign/)
 // A 'wait' row cannot be written as already done, and a 'now' row cannot wait,
 // even for a worker whose enrolled key signed in just now.
 assert.throws(()=>f.db.prepare(`INSERT INTO payout_key_changes(worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state,ended_ms)
  SELECT id,'wait',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000+1209600000,'done',unixepoch()*1000 FROM workers WHERE id=?`).run(next,fresh.id),/key change must wait/)
 assert.throws(()=>f.db.prepare(`INSERT INTO payout_key_changes(worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state)
  SELECT id,'now',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000,'waiting' FROM workers WHERE id=?`).run(next,fresh.id),/CHECK constraint/)
 assert.throws(()=>nowRaw(f,fresh.id,payoutKey(f,fresh.id)),/key change to the same key/)
 assert.equal(changes(f,fresh.id).length,0)
 // A wait shorter than 14 days, a request from the future or the past, and an old key that is not the enrolled one.
 assert.throws(()=>f.db.prepare(`INSERT INTO payout_key_changes(worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state)
  SELECT id,'wait',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000+1209599999,'waiting' FROM workers WHERE id=?`).run(next,third.id),/CHECK constraint/)
 assert.throws(()=>askRaw(f,third.id,next,-120000),/key change in the future/)
 assert.throws(()=>askRaw(f,third.id,next,120000),/key change in the past/)
 assert.throws(()=>askRaw(f,third.id,next,WAIT+DAY),/key change in the past/)
 assert.throws(()=>f.db.prepare(`INSERT INTO payout_key_changes(worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state)
  VALUES(?,'wait',?,?,unixepoch()*1000,unixepoch()*1000+1209600000,'waiting')`).run(third.id,'3'.repeat(64),next),/old key mismatch/)
 assert.equal(changes(f,third.id).length,0)
 assert.equal(payoutKey(f,id),f.hex(owner))
 check()
})

test('migration 0055: each completed change authorizes one key move only',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),b=f.key(),check=frozen(f)
 nowRaw(f,id,f.hex(b))
 assert.equal(payoutKey(f,id),f.hex(b))
 assert.equal(await f.login(cookie,b),200)
 nowRaw(f,id,f.hex(owner))
 assert.equal(payoutKey(f,id),f.hex(owner))
 // Both rows are done; neither moves the key again.
 assert.throws(()=>f.db.prepare('UPDATE workers SET payout_pubkey=? WHERE id=?').run(f.hex(b),id),/payout key already enrolled/)
 assert.deepEqual(changes(f,id).map(r=>[r.kind,r.state]),[['now','done'],['now','done']])
 check()
})

test('migration 0055 changes no existing row, keeps the guard name and fails on a second apply',()=>{
 const db=new DatabaseSync(':memory:'),dir=new URL('../migrations/',import.meta.url)
 const files=fs.readdirSync(dir).filter(x=>x.endsWith('.sql')).sort(),run=f=>db.exec(fs.readFileSync(new URL(f,dir),'utf8'))
 for(const f of files.filter(f=>f<'0055.sql'))run(f)
 const k=c=>c.repeat(64)
 for(const [id,rec] of [['a','r1'],['b',null],['c','r3']])db.prepare('INSERT INTO workers(id,token_hash,created,recovery_hash) VALUES(?,?,0,?)').run(id,'t-'+id,rec)
 db.exec("UPDATE missions SET budget=budget+40 WHERE id='place'")
 for(const [n,w] of [[1,'a'],[2,'a'],[3,'b'],[4,'c']]){
  db.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES(?,?,'place',10,0,'{}',?)").run('s'+n,w,'h'+n)
  db.prepare("UPDATE submissions SET state='accepted' WHERE id=?").run('s'+n)
 }
 // The ledger's coverage trigger needs a funded wallet; it is set aside for this one seed row and put back as it was.
 const cover=db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='wallet_payouts' AND sql LIKE '%payout not covered%'").all()
 for(const t of cover)db.exec('DROP TRIGGER '+t.name)
 db.prepare(`INSERT INTO wallet_payouts(id,worker,amount,input_sum,input_count,fee_hold,change,payment_hash,invoice_hash,quote_hash,quote_enc,blanks_enc,expiry,state,created,updated)
  VALUES('p1','a',5,6,1,1,0,'ph','ih','qh','q','b',0,'paid',0,0)`).run()
 for(const t of cover)db.exec(t.sql)
 assert.ok(cover.length>0)
 db.prepare('INSERT INTO nostr_login VALUES(?,NULL,0,?,?)').run('a',k('a'),Date.now()+60000)
 db.prepare("UPDATE nostr_login SET pubkey=? WHERE worker='a'").run(k('a'))
 db.prepare('INSERT INTO nostr_login VALUES(?,?,?,NULL,0)').run('b','nonce',Date.now()+60000)
 db.prepare('INSERT INTO map_reviewer_login VALUES(?,NULL,0,?,?)').run('c',k('c'),Date.now()+60000)
 assert.equal(db.prepare("SELECT payout_pubkey FROM workers WHERE id='a'").get().payout_pubkey,k('a'))
 const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all().map(r=>r.name)
 const all=()=>Object.fromEntries(tables.map(t=>[t,dump(db,'SELECT * FROM "'+t+'" ORDER BY 1')]))
 const before=all(),balances=ledger(db)
 assert.equal(balances.total,35)
 run('0055.sql')
 assert.deepEqual(all(),before)
 assert.deepEqual(ledger(db),balances)
 assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='keep_enrolled_payout_key'").get())
 assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name='payout_key_guard_0055'").get().n,0)
 for(const t of ['payout_key_changes','payout_key_nonce','retired_sessions'])assert.equal(db.prepare('SELECT count(*) AS n FROM '+t).get().n,0)
 assert.throws(()=>db.prepare("UPDATE workers SET payout_pubkey=? WHERE id='a'").run(k('9')),/payout key already enrolled/)
 assert.throws(()=>run('0055.sql'),/already exists/)
 assert.deepEqual(all(),before)
})

// ---- Routes (src/payout-key.js through the real Worker handler) ----
const origin='https://test.invalid'
// `secret` (the new key) signs `event`. With `old`, that key also signs the same
// challenge with ['p', <new key>] as its fourth tag, as the screen sends it.
// `oldEvent(template,newHex)` builds a different old event instead.
async function askChange(f,cookie,secret,{old,oldEvent,template}={}){
 template=template||await(await f.call('payout-key/challenge',cookie,{})).json()
 const data=f.sign(structuredClone(template),secret)
 if(old)data.old=f.sign({...structuredClone(template),tags:[...template.tags,['p',f.hex(secret)]]},old).event
 if(oldEvent)data.old=oldEvent(structuredClone(template),f.hex(secret))
 const r=await f.call('payout-key/change',cookie,data)
 return {status:r.status,body:await r.json()}
}
// The scheduled handler; returns the key change warnings it logged.
async function cron(f){
 const waits=[],warns=[],warn=console.warn,{default:worker}=await import('../src/worker.js')
 console.warn=(...a)=>warns.push(a.join(' '))
 try{
  await worker.scheduled({scheduledTime:Date.UTC(2026,0,1,0,2)},{...f.env,CAMPAIGN_ENABLED:'0'},{waitUntil:p=>waits.push(p)})
  await Promise.allSettled(waits)
 }finally{console.warn=warn}
 return warns.filter(w=>/Key change/i.test(w))
}
const keepEvent=(f,secret,{tags=[['u',origin+'/api/payout-key/keep'],['method','POST']],at=Math.floor(Date.now()/1000)}={})=>f.sign({kind:27235,created_at:at,tags,content:''},secret)
const keep=async(f,signed)=>{const r=await f.call('payout-key/keep','',signed);return {status:r.status,body:await r.json()}}

test('both keys: the enrolled key signs old over the same challenge and the new key signs, so the key changes at once',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),next=f.key(),check=frozen(f)
 const r=await askChange(f,cookie,next,{old:owner})
 assert.deepEqual([r.status,r.body],[200,{state:'done'}])
 assert.equal(payoutKey(f,id),f.hex(next))
 assert.deepEqual([latest(f,id).kind,latest(f,id).state],['now','done'])
 // The old key's grant is still live, but it is no longer the enrolled key.
 assert.equal(await withdraw(f,cookie),403)
 assert.equal(await f.login(cookie,owner),200);assert.equal(await withdraw(f,cookie),403)
 assert.equal(await f.login(cookie,next),200);assert.equal(await withdraw(f,cookie),400)
 assert.equal((await f.status(cookie)).keyChange.state,'done')
 check()
})

test('both keys with an enrolled grant six minutes old: the database refuses the immediate change and records nothing',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),check=frozen(f)
 ageGrant(f,id,6*60000)
 const r=await askChange(f,cookie,f.key(),{old:owner})
 assert.deepEqual(r,{status:403,body:{error:'Sign again with the Nostr account linked to your earnings.'}})
 assert.equal(changes(f,id).length,0)
 assert.equal(payoutKey(f,id),f.hex(owner))
 check()
})

test('two holders of one cookie: the owner signs in, and the other holder sending only its own key gets a wait, then a pause, never the key',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),intruder=f.key(),check=frozen(f)
 // The owner just signed in, so the cookie holds a fresh grant of the enrolled key.
 assert.equal(await verified(f,cookie),true)
 const r=await askChange(f,cookie,intruder)
 assert.equal(r.status,202);assert.equal(r.body.state,'waiting')
 assert.deepEqual([latest(f,id).kind,latest(f,id).state],['wait','waiting'])
 assert.equal(payoutKey(f,id),f.hex(owner))
 // The owner signs in again, which cancels it; the next ask on the same cookie is paused.
 assert.equal(await f.login(cookie,owner),200)
 assert.equal(latest(f,id).state,'cancelled')
 assert.equal(await verified(f,cookie),true)
 assert.equal((await askChange(f,cookie,intruder)).status,429)
 assert.equal(changes(f,id).length,1)
 assert.equal(payoutKey(f,id),f.hex(owner))
 check()
})

test('an old event that is present but invalid answers 403 and records nothing',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),b=await enrolled(f),intruder=f.key(),check=frozen(f)
 assert.equal(await f.login(cookie,owner),200)
 const signOld=(secret,tags,at)=>(t,newHex)=>f.sign({...t,created_at:at??t.created_at,tags:tags?tags(t,newHex):[...t.tags,['p',newHex]]},secret).event
 const bad=[
  // Signed by a key that is not the enrolled one (the new key itself, or a stranger).
  signOld(intruder),signOld(f.key()),
  // A 'p' tag naming another key, no 'p' tag, the 'p' tag out of place.
  signOld(owner,t=>[...t.tags,['p',f.hex(f.key())]]),signOld(owner,t=>t.tags),signOld(owner,(t,n)=>[['p',n],...t.tags]),
  // Bound to another route.
  signOld(owner,(t,n)=>[['u',origin+'/api/payout-key/keep'],t.tags[1],t.tags[2],['p',n]]),
  // Stale.
  signOld(owner,undefined,Math.floor(Date.now()/1000)-121),
  // Not an event at all.
  ()=>({}),()=>'old',
 ]
 for(const oldEvent of bad){
  const r=await askChange(f,cookie,intruder,{oldEvent})
  assert.deepEqual(r,{status:403,body:{error:'Invalid or expired signature.'}})
 }
 // Over another worker's challenge: the old event and the new event name b's nonce.
 const foreign=await(await f.call('payout-key/challenge',b.cookie,{})).json()
 assert.equal((await askChange(f,cookie,intruder,{old:owner,template:foreign})).status,403)
 // The new event on this worker's challenge, the old event on b's.
 const other=await askChange(f,cookie,intruder,{oldEvent:(t,n)=>f.sign({...structuredClone(foreign),tags:[...foreign.tags,['p',n]]},owner).event})
 assert.equal(other.status,403)
 assert.equal(changes(f,id).length+changes(f,b.id).length,0)
 assert.equal(payoutKey(f,id),f.hex(owner))
 // The same challenge with a valid old event still works afterwards.
 assert.deepEqual(await askChange(f,cookie,intruder,{old:owner}),{status:200,body:{state:'done'}})
 check()
})

test('cookie only: the new key asks, waits 14 days by the DB clock, and cannot withdraw meanwhile',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),next=f.key(),check=frozen(f)
 await f.call('nostr/logout',cookie,{})
 const r=await askChange(f,cookie,next)
 assert.equal(r.status,202)
 const row=latest(f,id)
 assert.equal(row.kind,'wait');assert.equal(row.state,'waiting')
 assert.equal(r.body.due,row.requested_ms+WAIT);assert.equal(row.due_ms,row.requested_ms+WAIT)
 assert.ok(Math.abs(row.requested_ms-Date.now())<5000)
 assert.equal(payoutKey(f,id),f.hex(owner))
 // During the wait the new key, signed in, is refused.
 assert.equal(await f.login(cookie,next),200)
 assert.equal(await verified(f,cookie),false)
 assert.equal(await withdraw(f,cookie),403)
 assert.equal(latest(f,id).state,'waiting')
 const change=(await f.status(cookie)).keyChange
 assert.equal(change.state,'waiting');assert.equal(change.kind,'wait');assert.equal(change.due,row.due_ms)
 assert.match(change.newKey,/^npub1.{7}….{6}$/);assert.equal(change.askAgain,null)
 const {shortNpub}=await import('../src/payout-key.js')
 assert.equal(change.linkedKey,shortNpub(f.hex(owner)))
 // The enrolled key signs in: the request is cancelled and that key withdraws.
 assert.equal(await f.login(cookie,owner),200)
 assert.deepEqual([latest(f,id).state,latest(f,id).ended_by],['cancelled','old_key'])
 assert.equal(await withdraw(f,cookie),400)
 const shown=(await f.status(cookie)).keyChange
 assert.equal(shown.linkedKey,null)
 assert.equal(shown.state,'cancelled');assert.equal(shown.endedBy,'old_key');assert.equal(shown.askAgain,shown.endedAt+WAIT)
 check()
})

test('after a recovery restore the new key asks and the same wait rules hold; restore alone never withdraws',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),next=f.key(),stranger=f.key()
 const code=await f.saveCode(cookie,owner),check=frozen(f)
 const back=(await f.restore(code)).cookie
 // The Dec 6 rule: any other key signed in on the restored cookie is refused.
 assert.equal(await f.login(back,stranger),200)
 assert.equal(await withdraw(f,back),403)
 // No fresh enrolled grant, so the route never gives an immediate change, and the DB refuses one.
 assert.throws(()=>nowRaw(f,id,f.hex(next)),/old key must sign/)
 const r=await askChange(f,back,next)
 assert.equal(r.status,202)
 assert.equal(payoutKey(f,id),f.hex(owner))
 assert.equal(await f.login(back,next),200);assert.equal(await withdraw(f,back),403)
 assert.equal(await f.login(back,owner),200)
 assert.equal(latest(f,id).state,'cancelled')
 assert.equal(await withdraw(f,back),400)
 check()
})

test('a matured request completes on the status call, by the cron, or on any sign-in, never cancelled by the old key',async()=>{
 const f=await recoveryFixture(),clock=clockOf(f),a=await enrolled(f),b=await enrolled(f),c=await enrolled(f),na=f.key(),nb=f.key(),nc=f.key(),check=frozen(f)
 for(const [w,k] of [[a,na],[b,nb]]){await f.call('nostr/logout',w.cookie,{});askRaw(f,w.id,f.hex(k))}
 clock(15*DAY)
 // a: the status call settles it.
 assert.equal((await f.status(a.cookie)).keyChange.state,'done')
 assert.equal(payoutKey(f,a.id),f.hex(na))
 assert.equal(await f.login(a.cookie,na),200);assert.equal(await withdraw(f,a.cookie),400)
 assert.equal(await f.login(a.cookie,a.owner),200);assert.equal(await withdraw(f,a.cookie),403)
 // b: the cron, with no visit.
 assert.deepEqual(await cron(f),[])
 assert.equal(latest(f,b.id).state,'done');assert.equal(payoutKey(f,b.id),f.hex(nb))
 // c: asked after the cron ran; the old key signs in at maturity: the sign-in completes the change, it does not cancel it.
 await f.call('nostr/logout',c.cookie,{});askRaw(f,c.id,f.hex(nc));clock(30*DAY)
 assert.equal(latest(f,c.id).state,'waiting')
 assert.equal(await f.login(c.cookie,c.owner),200)
 assert.deepEqual([latest(f,c.id).state,latest(f,c.id).ended_by],['done',null])
 assert.equal(payoutKey(f,c.id),f.hex(nc))
 assert.equal(await withdraw(f,c.cookie),403)
 check()
})

test('the cron settles other workers past a row the database refuses, and logs the error text',async()=>{
 const f=await recoveryFixture(),clock=clockOf(f),a=await enrolled(f),d=await enrolled(f),x=f.key(),check=frozen(f)
 // d's key moved by a done request with a high id; a's request comes after it.
 f.db.prepare(`INSERT INTO payout_key_changes(id,worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state,ended_ms)
  SELECT 100,id,'now',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000,'done',unixepoch()*1000 FROM workers WHERE id=?`).run(f.hex(x),d.id)
 assert.equal(payoutKey(f,d.id),f.hex(x))
 await f.call('nostr/logout',a.cookie,{});askRaw(f,a.id,f.hex(f.key()))
 // A waiting row under d's latest id can never apply; the trigger refuses it, so it is set aside here.
 const stuck=()=>f.db.prepare(`INSERT INTO payout_key_changes(id,worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state)
  SELECT 50,id,'wait',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000+1209600000,'waiting' FROM workers WHERE id=?`).run(f.hex(f.key()),d.id)
 assert.throws(stuck,/key change out of order/)
 f.db.exec('DROP TRIGGER check_payout_key_change');stuck()
 clock(15*DAY)
 const warns=await cron(f)
 assert.equal(latest(f,a.id).state,'done')
 assert.equal(warns.length,1)
 assert.match(warns[0],/^Key change settlement deferred\. Key change settlement failed for request 50: .*payout key already enrolled.* \(1 settled\)$/)
 assert.equal(changes(f,d.id).find(r=>r.id===50).state,'waiting');assert.equal(payoutKey(f,d.id),f.hex(x))
 check()
})

test('the enrolled key stops a waiting change without a cookie; bad, old or foreign events stop nothing',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),other=await enrolled(f),check=frozen(f)
 await f.call('nostr/logout',cookie,{})
 assert.equal((await askChange(f,cookie,f.key())).status,202)
 const bad=[
  keepEvent(f,owner,{at:Math.floor(Date.now()/1000)-121}),
  keepEvent(f,owner,{tags:[['u',origin+'/api/payout-key/keep'],['method','POST'],['challenge','x']]}),
  keepEvent(f,owner,{tags:[['u',origin+'/api/payout-key/change'],['method','POST']]}),
  (()=>{const s=keepEvent(f,owner);s.event.sig=s.event.sig.replace(/^./,c=>c==='0'?'1':'0');return s})(),
  (()=>{const s=keepEvent(f,owner);s.event.content='keep';return s})(),
 ]
 for(const signed of bad)assert.equal((await keep(f,signed)).status,403)
 // A valid event from a key that is not the enrolled one finds nothing to stop.
 assert.deepEqual(await keep(f,keepEvent(f,other.owner)),{status:200,body:{stopped:0}})
 assert.equal(latest(f,id).state,'waiting')
 const good=keepEvent(f,owner)
 assert.deepEqual(await keep(f,good),{status:200,body:{stopped:1}})
 assert.deepEqual([latest(f,id).state,latest(f,id).ended_by],['cancelled','old_key'])
 assert.deepEqual(await keep(f,good),{status:200,body:{stopped:0}})
 assert.equal(payoutKey(f,id),f.hex(owner))
 check()
})

test('a second sign-in challenge on the cookie spoils the owner\'s sign-in, and the cookieless keep still stops the change',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),check=frozen(f)
 await f.call('nostr/logout',cookie,{})
 assert.equal((await askChange(f,cookie,f.key())).status,202)
 // Challenge A for the owner, then challenge B from the other holder of the cookie.
 const a=await f.challenge(cookie);await f.challenge(cookie)
 assert.equal((await f.call('nostr/login',cookie,f.sign(a,owner))).status,403)
 assert.equal(latest(f,id).state,'waiting')
 assert.deepEqual(await keep(f,keepEvent(f,owner)),{status:200,body:{stopped:1}})
 assert.deepEqual([latest(f,id).state,latest(f,id).ended_by],['cancelled','old_key'])
 assert.equal(payoutKey(f,id),f.hex(owner))
 check()
})

test('a keep event after the due time stops nothing; the change completes',async()=>{
 const f=await recoveryFixture(),clock=clockOf(f),{owner,cookie,id}=await enrolled(f),next=f.key(),check=frozen(f)
 askRaw(f,id,f.hex(next));clock(15*DAY)
 assert.deepEqual(await keep(f,keepEvent(f,owner)),{status:200,body:{stopped:0}})
 assert.equal(latest(f,id).state,'waiting')
 assert.equal(payoutKey(f,id),f.hex(owner))
 assert.equal((await f.status(cookie)).keyChange.state,'done')
 assert.equal(payoutKey(f,id),f.hex(next))
 check()
})

test('admin stop: only a live admin personal grant stops a waiting change, once',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),check=frozen(f)
 await f.call('nostr/logout',cookie,{})
 assert.equal((await askChange(f,cookie,f.key())).status,202)
 const rid=latest(f,id).id,stop=async(c,body={id:rid})=>{const r=await f.call('admin/key-changes/stop',c,body);return r.status}
 // Campaign reviewer only: not signed in for the app.
 const camp=await f.session();assert.equal(await f.login(camp,f.campaign,'caracas/reviewer-'),200);assert.equal(await stop(camp),401)
 // The admin key as task-map reviewer only: admin view, but no live personal grant.
 const map=await f.session();assert.equal(await f.login(map,f.admin,'task-map/'),200);assert.equal(await stop(map),403)
 // Another personal key.
 const plain=await f.session();assert.equal(await f.login(plain,f.key()),200);assert.equal(await stop(plain),403)
 // The admin, signed out.
 const admin=await f.session();assert.equal(await f.login(admin,f.admin),200)
 const listed=await f.adminJobs(admin,true)
 assert.equal(listed.keyChanges.waiting.length,1)
 assert.deepEqual(Object.keys(listed.keyChanges.waiting[0]).sort(),['due','earlier','id','recoveryUsedAt','requestedAt','sats','worker'])
 assert.equal(listed.keyChanges.waiting[0].worker,id.slice(0,8));assert.equal(listed.keyChanges.waiting[0].sats,10)
 assert.ok(!JSON.stringify(listed.keyChanges).includes(f.hex(owner)))
 await f.call('nostr/logout',admin,{});assert.equal(await stop(admin),401)
 assert.equal(await f.login(admin,f.admin),200)
 assert.equal(await stop(admin,{id:String(rid)}),400)
 assert.equal(latest(f,id).state,'waiting')
 assert.equal(await stop(admin),200)
 const adminId=f.db.prepare('SELECT worker FROM nostr_login WHERE pubkey=?').get(f.hex(f.admin)).worker
 assert.deepEqual([latest(f,id).state,latest(f,id).ended_by,latest(f,id).stopped_by],['stopped','admin',adminId])
 assert.equal(await stop(admin),409)
 const after=await f.adminJobs(admin,true)
 assert.equal(after.keyChanges.waiting.length,0);assert.equal(after.keyChanges.ended[0].state,'stopped')
 assert.equal((await f.status(cookie)).keyChange.state,'stopped')
 assert.equal(payoutKey(f,id),f.hex(owner))
 check()
})

test('a new ask waits out 14 days after a cancel or stop; an immediate change is never paused',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),admin=await enrolled(f),check=frozen(f)
 await f.call('nostr/logout',cookie,{})
 assert.equal((await askChange(f,cookie,f.key())).status,202)
 assert.equal(await f.login(cookie,owner),200) // cancels
 await f.call('nostr/logout',cookie,{})
 const paused=await askChange(f,cookie,f.key())
 assert.equal(paused.status,429)
 assert.equal(paused.body.askAgain,latest(f,id).ended_ms+WAIT)
 assert.equal(paused.body.error,'A change was stopped recently. You can ask again from '+new Date(paused.body.askAgain).toISOString().slice(0,10)+'.')
 // A direct insert is paused by the DB too.
 assert.throws(()=>askRaw(f,id,f.hex(f.key())),/key change paused/)
 // A stop pauses the same way.
 askRaw(f,admin.id,f.hex(f.key()))
 f.db.prepare("UPDATE payout_key_changes SET state='stopped',ended_ms=unixepoch()*1000,ended_by='admin',stopped_by=? WHERE worker=? AND state='waiting'").run(id,admin.id)
 await f.call('nostr/logout',admin.cookie,{})
 assert.equal((await askChange(f,admin.cookie,f.key())).status,429)
 // A fresh grant alone gives no immediate change, so the pause holds.
 const next=f.key()
 assert.equal(await f.login(cookie,owner),200)
 assert.equal((await askChange(f,cookie,next)).status,429)
 // An immediate change, with the old key's signature, is not paused: that key could already withdraw everything.
 assert.deepEqual(await askChange(f,cookie,next,{old:owner}),{status:200,body:{state:'done'}})
 assert.equal(payoutKey(f,id),f.hex(next))
 check()
})

test('a cancel 15 days old no longer pauses a new ask',async()=>{
 const f=await recoveryFixture(),clock=clockOf(f),{owner,cookie,id}=await enrolled(f),check=frozen(f)
 askRaw(f,id,f.hex(f.key()))
 f.db.prepare("UPDATE payout_key_changes SET state='cancelled',ended_ms=unixepoch()*1000,ended_by='old_key' WHERE worker=?").run(id)
 clock(14*DAY-60000)
 await f.call('nostr/logout',cookie,{})
 assert.equal((await askChange(f,cookie,f.key())).status,429)
 clock(15*DAY)
 await f.call('nostr/logout',cookie,{})
 assert.equal((await askChange(f,cookie,f.key())).status,202)
 assert.equal(payoutKey(f,id),f.hex(owner))
 check()
})

test('one waiting request: a second ask gets 409',async()=>{
 const f=await recoveryFixture(),{cookie,id}=await enrolled(f),check=frozen(f)
 await f.call('nostr/logout',cookie,{})
 assert.equal((await askChange(f,cookie,f.key())).status,202)
 const again=await askChange(f,cookie,f.key())
 assert.deepEqual(again,{status:409,body:{error:'A change is already waiting.'}})
 assert.equal(changes(f,id).length,1)
 check()
})

test('the key change challenge works once, for its own worker, before its deadline, and dies on sign-out and restore',async()=>{
 const f=await recoveryFixture(),{cookie,id}=await enrolled(f),b=await enrolled(f),next=f.key(),check=frozen(f)
 await f.call('nostr/logout',cookie,{});await f.call('nostr/logout',b.cookie,{})
 const challenge=async c=>(await f.call('payout-key/challenge',c,{})).json()
 const send=async(c,template)=>(await f.call('payout-key/change',c,f.sign(structuredClone(template),next))).status
 assert.equal((await f.call('payout-key/challenge','',{})).status,401)
 // Another worker's challenge.
 assert.equal(await send(cookie,await challenge(b.cookie)),403)
 // Expired.
 let t=await challenge(cookie);f.db.prepare('UPDATE payout_key_nonce SET deadline=? WHERE worker=?').run(Date.now()-1,id);assert.equal(await send(cookie,t),403)
 // Sign-out.
 t=await challenge(cookie);await f.call('nostr/logout',cookie,{});assert.equal(await send(cookie,t),403)
 // Restore.
 t=await challenge(b.cookie)
 assert.equal(await f.login(b.cookie,b.owner),200)
 const back=(await f.restore(await f.saveCode(b.cookie,b.owner))).cookie
 assert.deepEqual(f.db.prepare('SELECT action,nonce,deadline FROM payout_key_nonce WHERE worker=? ORDER BY action').all(b.id).map(r=>({...r})),
  [{action:'change',nonce:null,deadline:0},{action:'save',nonce:null,deadline:0}])
 assert.equal(await send(back,t),403)
 assert.equal(changes(f,b.id).length,0)
 // Reused.
 t=await challenge(cookie)
 assert.equal(await send(cookie,t),202)
 assert.equal(await send(cookie,t),403)
 assert.equal(changes(f,id).length,1)
 check()
})

test('the enrolled key itself gives 409, and a worker with no key gets 409 and still enrolls by signing in',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f)
 assert.deepEqual(await askChange(f,cookie,owner),{status:409,body:{error:'This account is already linked to your earnings.'}})
 const fresh=await f.session(),fid=f.workerOf(),first=f.key();f.earn(fid,'none');const check=frozen(f)
 assert.deepEqual(await askChange(f,fresh,f.key()),{status:409,body:{error:'No Nostr account is linked to your earnings yet. Sign in to link one.'}})
 assert.equal(await f.login(fresh,first),200)
 assert.equal(payoutKey(f,fid),f.hex(first))
 assert.equal(await withdraw(f,fresh),400)
 assert.equal(changes(f,id).length+changes(f,fid).length,0)
 assert.equal((await f.call('payout-key/change','',{event:{}})).status,401)
 check()
})

test('reviewer sign-ins with the enrolled key never give an immediate change and never cancel',async()=>{
 const f=await recoveryFixture()
 // Workers whose enrolled key is the map reviewer (admin) key or the campaign reviewer key.
 const enrollWith=async secret=>{const c=await f.session(),id=f.workerOf();f.earn(id,'r'+(++earned));assert.equal(await f.login(c,secret),200);await f.call('nostr/logout',c,{});return {c,id}}
 const map=await enrollWith(f.admin),camp=await enrollWith(f.campaign),check=frozen(f)
 assert.equal(await f.login(map.c,f.admin,'task-map/'),200)
 assert.equal(await f.login(camp.c,f.campaign,'caracas/reviewer-'),200)
 for(const w of [map,camp]){
  assert.equal((await askChange(f,w.c,f.key())).status,202)
  assert.equal(latest(f,w.id).kind,'wait')
 }
 assert.equal(await f.login(map.c,f.admin,'task-map/'),200)
 assert.equal(await f.login(camp.c,f.campaign,'caracas/reviewer-'),200)
 for(const w of [map,camp])assert.equal(latest(f,w.id).state,'waiting')
 check()
})

test('a cookie replaced by a recovery restore is told when, and nothing else',async()=>{
 const f=await recoveryFixture(),{owner,cookie}=await enrolled(f)
 const back=(await f.restore(await f.saveCode(cookie,owner))).cookie
 const old=await f.status(cookie)
 assert.equal(typeof old.sessionReplaced.at,'number');assert.ok(Math.abs(old.sessionReplaced.at-Date.now())<5000)
 assert.deepEqual(Object.keys(old).sort(),['campaignMap','sessionReplaced','signedIn','taskMap','testimonialReview'])
 assert.deepEqual(Object.keys(old.sessionReplaced),['at'])
 assert.equal(old.signedIn,false)
 assert.equal((await f.status('ow_session='+'e'.repeat(64))).sessionReplaced,undefined)
 assert.equal((await f.status(back)).sessionReplaced,undefined)
 assert.equal(await f.login(back,owner),200)
 assert.equal((await f.status(back)).sessionReplaced,undefined)
})

test('while paid work is paused the front passes the four key change routes, the recovery challenge and the withdrawal challenge',async()=>{
 const {default:front}=await import('../front/entry.js')
 const env={BRAIN:{fetch:r=>new Response('brain '+new URL(r.url).pathname)}}
 for(const path of ['/api/payout-key/challenge','/api/payout-key/change','/api/payout-key/keep','/api/admin/key-changes/stop','/api/recovery/challenge','/api/wallet/pay-challenge']){
  const r=await front.fetch(new Request('https://brain.openwork.works'+path,{method:'POST'}),env)
  assert.equal(r.status,200,path);assert.equal(await r.text(),'brain '+path)
 }
 assert.equal((await front.fetch(new Request('https://brain.openwork.works/api/payout-key/other',{method:'POST'}),env)).status,503)
})

test('a recovery code on an enrolled worker needs the enrolled key to sign the save challenge; a fresh sign-in is not enough',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),b=await enrolled(f),check=frozen(f)
 const save=async(c,data={})=>{const r=await f.call('recovery/save',c,data);return {status:r.status,body:await r.json()}}
 const saveChallenge=async c=>(await f.call('recovery/challenge',c,{})).json()
 const hashOf=()=>f.db.prepare('SELECT recovery_hash FROM workers WHERE id=?').get(id).recovery_hash
 const refused={status:403,body:{error:'Sign again with the Nostr account linked to your earnings.'}}
 assert.equal((await f.call('recovery/challenge','',{})).status,401)
 // The owner signed in just now: the cookie's grant alone, with no signature, is refused.
 assert.equal(await verified(f,cookie),true)
 assert.deepEqual(await save(cookie),refused)
 // Signed by another key; over the key change challenge; over another worker's save challenge; stale; tags for another route.
 assert.deepEqual(await save(cookie,f.sign(await saveChallenge(cookie),f.key())),refused)
 const change=await(await f.call('payout-key/challenge',cookie,{})).json()
 assert.deepEqual(await save(cookie,f.sign(change,owner)),refused)
 const asSave=await saveChallenge(cookie);asSave.tags[2]=change.tags[2]
 assert.deepEqual(await save(cookie,f.sign(asSave,owner)),refused)
 assert.deepEqual(await save(cookie,f.sign(await saveChallenge(b.cookie),owner)),refused)
 const stale=await saveChallenge(cookie);stale.created_at-=121
 assert.deepEqual(await save(cookie,f.sign(stale,owner)),refused)
 let t=await saveChallenge(cookie);f.db.prepare("UPDATE payout_key_nonce SET deadline=? WHERE worker=? AND action='save'").run(Date.now()-1,id)
 assert.deepEqual(await save(cookie,f.sign(t,owner)),refused)
 assert.equal(hashOf(),null)
 // The enrolled key signs the save challenge: a code, once. No sign-in grant is needed or changed.
 await f.call('nostr/logout',cookie,{})
 const signed=f.sign(await saveChallenge(cookie),owner)
 const ok=await save(cookie,signed);assert.equal(ok.status,200);assert.match(ok.body.code,/^[a-f0-9]{64}$/)
 assert.notEqual(hashOf(),null)
 assert.deepEqual(await save(cookie,signed),refused)
 assert.equal((await f.status(cookie)).signedIn,false)
 // A worker with no enrolled key still gets a code from the cookie alone.
 const plain=await f.session();const r=await save(plain);assert.equal(r.status,200);assert.match(r.body.code,/^[a-f0-9]{64}$/)
 check()
})

test('the balance and pay checks complete a change that matured after the new key signed in',async()=>{
 const f=await recoveryFixture(),clock=clockOf(f),{owner,cookie,id}=await enrolled(f),next=f.key(),check=frozen(f)
 // The new key signs in while the request still waits; then the DB clock passes the due time.
 askRaw(f,id,f.hex(next));clock(WAIT-60000)
 assert.equal(await f.login(cookie,next),200)
 assert.equal(latest(f,id).state,'waiting')
 assert.equal(payoutKey(f,id),f.hex(owner))
 clock(WAIT+1000)
 // No status call, no sign-in, no cron: the pay check alone settles it.
 assert.equal(await withdraw(f,cookie),400)
 assert.equal(latest(f,id).state,'done');assert.equal(payoutKey(f,id),f.hex(next))
 assert.equal(await verified(f,cookie),true)
 check()
})

test('only the same-key refusal reads "already linked"; any other CHECK failure is not reported as one',async()=>{
 const f=await recoveryFixture(),{cookie,id}=await enrolled(f),check=frozen(f)
 await f.call('nostr/logout',cookie,{})
 f.db.exec("CREATE TRIGGER test_other_check BEFORE INSERT ON payout_key_changes BEGIN SELECT RAISE(ABORT,'CHECK constraint failed: something else'); END")
 const r=await askChange(f,cookie,f.key())
 // An unexpected error: the Worker's general failure answer, not 409.
 assert.equal(r.status,503);assert.notEqual(r.body.error,'This account is already linked to your earnings.')
 assert.equal(changes(f,id).length,0)
 check()
})

test('the balance says whether an enrolled key exists, so the screen offers "Lost access" only then',async()=>{
 const f=await recoveryFixture(),{cookie}=await enrolled(f)
 assert.equal((await(await f.call('wallet/balance',cookie)).json()).payoutKeyLinked,true)
 // Signed in only as the task-map reviewer: no personal sign-in, so nothing enrolled.
 const m=await f.session();f.earn(f.workerOf(),'m');assert.equal(await f.login(m,f.admin,'task-map/'),200)
 const w=await(await f.call('wallet/balance',m)).json()
 assert.equal(w.payoutKeyLinked,false);assert.equal(w.payoutKeyFresh,false);assert.equal(w.payoutKeySignedIn,false);assert.equal(w.linkedKey,null)
})

test('the screen\'s short npub matches the server\'s, so the stop offers this device only for the account linked now',async()=>{
 const {shortNpub:client}=await import('../public/account.js'),{shortNpub:server}=await import('../src/payout-key.js')
 const f=await recoveryFixture()
 for(const hex of ['0'.repeat(64),'f'.repeat(64),...Array.from({length:20},()=>f.hex(f.key()))])assert.equal(client(hex),server(hex),hex)
})

test('the admin list and stop carry on past a row the database refuses, and log the error text',async()=>{
 const f=await recoveryFixture(),clock=clockOf(f),a=await enrolled(f),d=await enrolled(f),x=f.key(),check=frozen(f)
 f.db.prepare(`INSERT INTO payout_key_changes(id,worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state,ended_ms)
  SELECT 100,id,'now',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000,'done',unixepoch()*1000 FROM workers WHERE id=?`).run(f.hex(x),d.id)
 f.db.exec('DROP TRIGGER check_payout_key_change')
 f.db.prepare(`INSERT INTO payout_key_changes(id,worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state)
  SELECT 50,id,'wait',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000+1209600000,'waiting' FROM workers WHERE id=?`).run(f.hex(f.key()),d.id)
 clock(15*DAY)
 await f.call('nostr/logout',a.cookie,{});askRaw(f,a.id,f.hex(f.key()))
 const admin=await f.session();assert.equal(await f.login(admin,f.admin),200)
 const warns=[],warn=console.warn;console.warn=(...m)=>warns.push(m.join(' '))
 try{
  const listed=await f.adminJobs(admin,true)
  assert.deepEqual(listed.keyChanges.waiting.map(r=>r.worker).sort(),[a.id.slice(0,8),d.id.slice(0,8)].sort())
  const rid=latest(f,a.id).id
  assert.equal((await f.call('admin/key-changes/stop',admin,{id:rid})).status,200)
 }finally{console.warn=warn}
 assert.equal(latest(f,a.id).state,'stopped')
 assert.ok(warns.length>=2&&warns.every(w=>/^Key change settlement deferred\. Key change settlement failed for request 50: .*payout key already enrolled/.test(w)),warns.join('\n'))
 assert.equal(payoutKey(f,d.id),f.hex(x));assert.equal(payoutKey(f,a.id),f.hex(a.owner))
 check()
})
