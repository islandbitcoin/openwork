import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import {recoveryFixture} from './helpers/worker-fixture.mjs'

// Changing the withdrawal key (migration 0055, src/payout-key.js).
// "Withdraws" = /api/wallet/pay with an empty body answers 400 (every sign-in gate
// passed, stopped at invoice validation); "refused" = 403. No mint is reached.
const DAY=86400000,WAIT=14*DAY
const payoutKey=(f,id)=>f.db.prepare('SELECT payout_pubkey FROM workers WHERE id=?').get(id).payout_pubkey
const withdraw=async(f,cookie)=>(await f.call('wallet/pay',cookie,{})).status
const verified=async(f,cookie)=>(await(await f.call('wallet/balance',cookie)).json()).withdrawalVerified
const changes=(f,id)=>f.db.prepare('SELECT * FROM payout_key_changes WHERE worker=? ORDER BY id').all(id).map(r=>({...r}))
const latest=(f,id)=>changes(f,id).at(-1)
const hex=b=>b instanceof Uint8Array?Buffer.from(b).toString('hex'):b
const dump=(db,sql)=>JSON.stringify(db.prepare(sql).all(),(k,v)=>hex(v))
// Every recorded balance, their total, and every ledger row. Nothing in this
// procedure may change any of them.
function ledger(db){
 const names=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name GLOB 'wallet_*' OR name='submissions') ORDER BY name").all().map(r=>r.name)
 const out={available:dump(db,'SELECT worker,sats FROM wallet_available ORDER BY worker'),total:db.prepare('SELECT sum(sats) AS n FROM wallet_available').get().n}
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
// A waiting request written straight to the table, asked `ago` ms ago by the DB clock.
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
 const f=await recoveryFixture(),{owner,id}=await enrolled(f),admin=await enrolled(f),next=f.key(),third=f.key(),check=frozen(f)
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
 askRaw(f,id,f.hex(next),WAIT+DAY)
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
 const other=await enrolled(f),third=await enrolled(f),fresh=await enrolled(f),check=frozen(f)
 ageGrant(f,id,6*60000)
 askRaw(f,id,next,WAIT-60000)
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
 askRaw(f,other.id,next,WAIT+60000)
 assert.throws(()=>f.db.prepare("UPDATE payout_key_changes SET state='cancelled',ended_ms=unixepoch()*1000,ended_by='old_key' WHERE worker=?").run(other.id),/key change is due/)
 assert.throws(()=>f.db.prepare("UPDATE payout_key_changes SET state='stopped',ended_ms=unixepoch()*1000,ended_by='admin',stopped_by=? WHERE worker=?").run(admin.id,other.id),/key change is due/)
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
  SELECT id,'wait',payout_pubkey,?,unixepoch()*1000-1209600000,unixepoch()*1000,'done',unixepoch()*1000 FROM workers WHERE id=?`).run(next,fresh.id),/key change must wait/)
 assert.throws(()=>f.db.prepare(`INSERT INTO payout_key_changes(worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state)
  SELECT id,'now',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000,'waiting' FROM workers WHERE id=?`).run(next,fresh.id),/CHECK constraint/)
 assert.throws(()=>nowRaw(f,fresh.id,payoutKey(f,fresh.id)),/CHECK constraint/)
 assert.equal(changes(f,fresh.id).length,0)
 // A wait shorter than 14 days, a request from the future, and an old key that is not the enrolled one.
 assert.throws(()=>f.db.prepare(`INSERT INTO payout_key_changes(worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state)
  SELECT id,'wait',payout_pubkey,?,unixepoch()*1000,unixepoch()*1000+1209599999,'waiting' FROM workers WHERE id=?`).run(next,third.id),/CHECK constraint/)
 assert.throws(()=>askRaw(f,third.id,next,-120000),/key change in the future/)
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
