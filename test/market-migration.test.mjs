import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {dbFixture,exchange} from './helpers/campaign-ledger.mjs'
import {Fake} from './helpers/cashu.mjs'
import {activateWalletLimit,campaignCheckout,campaignCredit} from '../src/campaign-pay.js'

const migration=readFileSync(new URL('../migrations/0034.sql',import.meta.url),'utf8')

test('0034 carries operator commitments, invoice journals, proofs, credits and dependent rows across a populated migration',async()=>{
 const w=new Fake(),{d,db}=await dbFixture(w,{through:'0033.sql'})
 const env={DB:db,WALLET_KEY:'f3'.repeat(32),CAMPAIGN_ENABLED:'1',LIVE_PAYMENTS:'on'}
 const options={now:()=>w.now,walletFactory:()=>w,fetcher:exchange(w.now)}
 const {cap}=await activateWalletLimit(env,options)
 await campaignCheckout(env,{...options,create:true})
 w.quotes.get('q1').state='PAID'
 assert.equal((await campaignCheckout(env,options)).status,'funded')
 d.exec("INSERT INTO caracas_captures(id,worker,state,taken,uploaded,digest,ai_consent) VALUES('old-photo','a','pass',1,2,'digest',1)")
 await db.batch([db.prepare("UPDATE caracas_captures SET state='approved' WHERE id='old-photo'"),campaignCredit(db,'old-photo')])

 const first=sql=>Object.values(d.prepare(sql).get())[0]
 const held=()=>first('SELECT sats FROM lifetime_committed')
 const draft=(id,n,poster=null)=>d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,created,request_key,filename,mime,attachment,poster) VALUES(?,'a','Task','Original brief',?,1,?,'fixture.txt','text/plain',X'010203',?)").run(id,n,id,poster)
 const deposit=(id,n,hash=id)=>d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,?,'open','test sealed quote',?,?,123,1)").run(id,n,'invoice-'+id,hash)
 const mint=id=>d.prepare("UPDATE market_deposits SET state='minting',outputs_enc='test sealed outputs' WHERE task=?").run(id)
 const proof=(id,n)=>d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,?,?,'test sealed proof',?)").run(crypto.randomUUID().replaceAll('-','').padEnd(66,'0'),w.k.id,n,'market:'+id)
 const finish=id=>d.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(id)
 const claim=id=>d.prepare("INSERT INTO market_attempts(id,task,worker,state,created,expires) VALUES(?,?,'b','claimed',1,100)").run('claim-'+id,id)
 const submit=id=>d.prepare("UPDATE market_attempts SET state='submitted',answer='private evidence',submitted=2 WHERE task=?").run(id)
 const accept=id=>d.prepare("UPDATE market_attempts SET state='accepted',decided=3 WHERE task=?").run(id)
 const views=()=>d.prepare("SELECT * FROM xp_events ORDER BY source,worker").all()
 const schema=()=>d.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
 const tables=()=>schema().filter(r=>r.type==='table')
 const snapshot=ts=>ts.map(({name})=>[name,d.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()])
 const balance=()=>d.prepare('SELECT * FROM wallet_available ORDER BY worker').all()

 draft('no-invoice',10000)
 for(const [id,n,poster] of [['accepted',8,null],['open',16,null],['minting',32,null],['submitted',64,null],['poster',128,'{"count":1}']]){
  draft(id,n,poster);deposit(id,n)
  d.prepare("INSERT INTO market_sync(task,next_check) VALUES(?,1234)").run(id)
  if(id==='open')continue
  mint(id);if(id==='minting')continue
  proof(id,n);finish(id);claim(id)
  if(id==='poster'){
   d.exec("INSERT INTO market_placements VALUES('p','claim-poster',printf('%064d',1),0,0,2,1,2,1,zeroblob(16))")
  }
  submit(id);if(id==='accepted')accept(id)
 }
 // Leave no operator capacity behind to mask an accounting change at migration.
 const fee=d.prepare('INSERT INTO network_fee_reserves VALUES(?,?)')
 for(let left=cap-held(),i=0;left>0;left-=10000)fee.run('prior-fee-'+i++,Math.min(10000,left))
 assert.equal(held(),cap)
 const prevSchema=schema(),prevTables=tables(),rows=snapshot(prevTables),previousXP=views(),previousBalance=balance()
 const oldHolds=rows.find(([name])=>name==='market_reward_holds')[1]
 assert.equal(oldHolds.length,5)
 assert.equal(first('PRAGMA foreign_keys'),1)
 d.exec('BEGIN');try{d.exec(migration);d.exec('COMMIT')}catch(e){d.exec('ROLLBACK');throw e}
 assert.equal(first('PRAGMA foreign_keys'),1)
 assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[])
 assert.equal(first('PRAGMA integrity_check'),'ok')
 assert.equal(held(),cap)
 assert.deepEqual(views(),previousXP);assert.deepEqual(balance(),previousBalance)
 const changed=new Set(['market_tasks','market_reward_holds','market_deposits','market_hold_guard','market_hold_convert','lifetime_committed','reward_cap'])
 const migratedSchema=new Map(schema().map(entry=>[entry.name,entry]))
 for(const entry of prevSchema)if(!changed.has(entry.name))assert.deepEqual(migratedSchema.get(entry.name),entry,entry.name)
 for(const [name,previous] of rows){
  if(name==='market_reward_holds'){
   assert.deepEqual(d.prepare("SELECT task,amount,state FROM market_reward_holds WHERE operator_reserved=1 ORDER BY rowid").all(),previous)
  }else assert.deepEqual(d.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all(),previous,name)
 }
 assert.equal(tables().length,prevTables.length)
 // Complete an old journal and approve old work after the change. Charges remain constant.
 for(const [id,n] of [['open',16],['minting',32],['submitted',64],['poster',128]]){
  if(id==='open')mint(id)
  if(['open','minting'].includes(id)){assert.throws(()=>finish(id),/task funding mismatch/);proof(id,n);finish(id);claim(id);submit(id)}
  accept(id);assert.equal(held(),cap)
 }
 assert.equal(first("SELECT sats FROM wallet_available WHERE worker='b'"),248)
 assert.throws(()=>fee.run('fee-overflow',1),/lifetime fee cap/)
 assert.throws(()=>d.exec("UPDATE market_reward_holds SET operator_reserved=0 WHERE task='open'"),/invalid hold conversion/)
 // A pre-migration draft with no invoice never reserved operator headroom.
 deposit('no-invoice',10000);assert.equal(first("SELECT operator_reserved FROM market_reward_holds WHERE task='no-invoice'"),0)
 assert.equal(held(),cap)
 assert.throws(()=>d.exec("UPDATE market_reward_holds SET operator_reserved=1 WHERE task='no-invoice'"),/invalid hold conversion/)
 draft('reuse',8192)
 assert.throws(()=>deposit('reuse',8192,first('SELECT payment_hash FROM bundle_deposits')),/invoice already used/)
 assert.throws(()=>deposit('reuse',8192,'bootstrap'),/invalid task deposit/)
 assert.throws(()=>deposit('reuse',4096),/invalid task deposit/)
 assert.throws(()=>d.exec("UPDATE market_tasks SET reward=2 WHERE id='no-invoice'"),/immutable task reward/)
 assert.throws(()=>d.exec("UPDATE market_tasks SET poster=NULL WHERE id='poster'"),/immutable poster brief/)
 assert.equal(first("SELECT count(*) FROM market_deposits WHERE task='reuse'"),0)
 assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[])
})
