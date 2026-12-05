import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import {requesterDenoms} from '../src/requester-change.js'
import {marketWork,expireMarketClaims} from '../src/market-work.js'
function fixture(){
 const d=new DatabaseSync(':memory:')
 for(const name of fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())d.exec(fs.readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'))
 const db={prepare(sql){const p=d.prepare(sql);const bind=(...args)=>({bind,first:async k=>{const row=p.get(...args);return k?(row?.[k]??null):row??null},run:async()=>({meta:{changes:p.run(...args).changes}})});return bind()}}
 const worker=()=>{const id=crypto.randomUUID();d.prepare("INSERT INTO workers(id,token_hash,created) VALUES(?,?,?)").run(id,id,Date.now());return id}
 const owner=worker(),a=worker(),b=worker()
 d.exec("INSERT INTO wallet_keysets(id,unit,input_fee_ppk,keys,added) VALUES('fake-keys','sat',0,'{}',0)")
 function draft(reward=127){
  const id=crypto.randomUUID()
  d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,state,created,request_key) VALUES(?,?,'Task','Details',?,'draft',0,?)").run(id,owner,reward,id)
  return id
 }
 function deposit(id,reward=127){
  d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,?,'open','sealed',?,?,1,0)").run(id,reward,id,id)
 }
 const cap=()=>d.prepare('SELECT sats FROM lifetime_committed').get().sats
 function fund(id){
  const amount=d.prepare('SELECT amount FROM market_deposits WHERE task=?').get(id).amount
  d.prepare("UPDATE market_deposits SET state='minting',outputs_enc='test' WHERE task=?").run(id)
  const insert=d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,'fake-keys',?,'test',?)")
  if(amount>=16384)assert.throws(()=>insert.run(crypto.randomUUID().replaceAll('-','').padEnd(66,'0'),16384,'market:'+id),/withdrawal denomination/)
  for(const n of requesterDenoms(amount,1000))insert.run(crypto.randomUUID().replaceAll('-','').padEnd(66,'0'),n,'market:'+id)
  d.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(id)
 }
 async function call(task,action,id,data){
  const req=new Request('https://test.invalid/api/market/'+task+'/'+action,{method:action==='work'?'GET':'POST',headers:{origin:'https://test.invalid'}})
  try{return await marketWork(req,{DB:db},{id,payoutsReady:async()=>true,body:async()=>data??{},json:o=>({status:200,o}),fail:(status,msg)=>{throw Object.assign(Error(msg),{status})}},task,action)}
  catch(e){if(!e.status)throw e;return {status:e.status,o:{error:e.message}}}
 }
 return {d,db,owner,a,b,worker,draft,deposit,fund,call,cap}
}
test('Prepaid market work: one worker, private evidence, owner-only review and one withdrawable credit',async()=>{
 const {d,db,owner,a,b,draft,deposit,fund,call,cap}=fixture(),id=draft()
 assert.equal((await call(id,'work',a)).status,404);deposit(id)
 assert.equal(cap(),0);assert.equal((await call(id,'claim',a)).status,404);fund(id);assert.equal(cap(),0)
 assert.equal((await call(id,'claim',owner)).status,403)
 const races=await Promise.all([call(id,'claim',a),call(id,'claim',b)])
 assert.deepEqual(races.map(x=>x.status).sort(),[200,409])
 const [winner,other]=races[0].status===200?[a,b]:[b,a]
 assert.equal((await call(id,'claim',winner)).o.mine,true)
 assert.equal((await call(id,'work',other)).o.mine,false)
 assert.equal((await call(id,'submit',other,{text:'private evidence'})).status,409)
 const answer=(await call(id,'submit',winner,{text:'private evidence'})).o
 assert.equal(answer.state,'submitted');assert.equal(answer.submission.text,'private evidence')
 assert.equal((await call(id,'submit',winner,{text:'private evidence'})).o.submission.id,answer.submission.id)
 assert.equal((await call(id,'submit',winner,{text:'different evidence'})).status,409)
 for(const outsider of [null,other])assert.equal((await call(id,'work',outsider)).o.submission,undefined)
 assert.equal((await call(id,'work',owner)).o.submission.text,'private evidence')
 const body={submission:answer.submission.id,decision:'accept'}
 for(const outsider of [winner,other])assert.equal((await call(id,'review',outsider,body)).status,403)
 const accepted=await Promise.all([call(id,'review',owner,body),call(id,'review',owner,body)])
 assert.ok(accepted.every(v=>v.o.state==='completed'));assert.equal(cap(),0)
 assert.equal((await call(id,'review',owner,{...body,decision:'reject'})).status,409)
 assert.equal(d.prepare('SELECT sats FROM wallet_available WHERE worker=?').get(winner).sats,127)
 assert.equal(d.prepare('SELECT sats FROM wallet_available WHERE worker=?').get(other).sats,0)
 assert.equal(d.prepare("SELECT count(*) AS n FROM submissions WHERE state='accepted' AND mission LIKE 'posted:%'").get().n,1)
 assert.equal(d.prepare('SELECT count(*) AS n FROM wallet_payouts').get().n,0)
 assert.equal(d.prepare('SELECT level FROM worker_progress WHERE worker=?').get(winner).level,1)
 assert.equal((await call(id,'claim',other)).status,409)
})
test('Declining reopens the task and leaves the prepaid amount reserved until another worker completes it',async()=>{
 const {d,owner,a,b,draft,deposit,fund,call,cap}=fixture(),id=draft()
 deposit(id);fund(id);await call(id,'claim',a)
 const x=(await call(id,'submit',a,{text:'first receipt'})).o.submission.id
 assert.equal((await call(id,'review',owner,{submission:x,decision:'reject'})).o.state,'published')
 assert.equal((await call(id,'work',a)).o.submission.state,'declined')
 assert.equal(cap(),0);assert.equal(d.prepare('SELECT sats FROM wallet_available WHERE worker=?').get(a).sats,0)
 await call(id,'claim',b);const y=(await call(id,'submit',b,{text:'second receipt'})).o.submission.id
 assert.equal((await call(id,'review',owner,{submission:x,decision:'accept'})).status,409)
 assert.equal((await call(id,'review',owner,{submission:y,decision:'accept'})).o.state,'completed')
 assert.equal((await call(id,'work',a)).o.submission.text,'first receipt')
 assert.equal(d.prepare('SELECT sats FROM wallet_available WHERE worker=?').get(b).sats,127)
 assert.equal(cap(),0)
})
test('An abandoned claim expires and its original worker cannot submit on the new claim',async()=>{
 const {db,a,b,draft,deposit,fund,call}=fixture(),id=draft()
 deposit(id);fund(id);const claim=await call(id,'claim',a);await expireMarketClaims(db,claim.o.claimExpires+1)
 assert.equal((await call(id,'work',a)).o.state,'published');assert.equal((await call(id,'claim',b)).o.mine,true)
 assert.equal((await call(id,'submit',a,{text:'late'})).status,409)
})
test('New requester invoices and earned principal leave the operator cap intact even when it is full',async()=>{
 const {d,owner,a,draft,deposit,fund,call,cap}=fixture()
 d.exec("INSERT INTO network_fee_reserves VALUES('fee',10000)")
 for(const reward of [4000,4001,10000,10001,96000,Number.MAX_SAFE_INTEGER]){
  const task=draft(reward);deposit(task,reward)
  assert.equal(cap(),10000)
 }
 for(const reward of [0,-1,0.5,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>draft(reward))
 const id=draft(25001);deposit(id,25001)
 assert.throws(()=>d.prepare("UPDATE market_tasks SET state='published' WHERE id=?").run(id),/unpaid task/)
 assert.throws(()=>d.prepare("DELETE FROM market_reward_holds WHERE task=?").run(id),/immutable reward hold/)
 assert.throws(()=>d.prepare("DELETE FROM market_deposits WHERE task=?").run(id),/permanent task deposit/)
 fund(id);await call(id,'claim',a)
 const sub=(await call(id,'submit',a,{text:'large deliverable'})).o.submission.id
 assert.equal((await call(id,'review',owner,{submission:sub,decision:'accept'})).o.state,'completed')
 assert.equal((await call(id,'review',owner,{submission:sub,decision:'accept'})).o.state,'completed')
 assert.equal(d.prepare('SELECT sats FROM wallet_available WHERE worker=?').get(a).sats,25001)
 assert.equal(cap(),10000)
 // Neither a market-looking mission name nor an existing worker's credit can exempt other principal.
 d.exec("INSERT INTO missions VALUES('posted:fake',1,'Fake','No funding',25001,25001);UPDATE missions SET budget=10 WHERE id='place'")
 const submit=(s,m,n)=>d.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES(?,?,?,?,0,'{}',?)").run(s,a,m,n,s)
 assert.throws(()=>submit('unbacked','posted:fake',25001),/lifetime reward cap|private marketplace credit/)
 assert.throws(()=>submit('wrong-attempt','posted:'+id,25001),/lifetime reward cap|private marketplace credit|unfunded/)
 assert.throws(()=>submit('operator','place',10),/lifetime reward cap/)
 assert.throws(()=>d.exec("INSERT INTO network_fee_reserves VALUES('too much',1)"),/lifetime fee cap/)
 assert.equal(cap(),10000)
})
