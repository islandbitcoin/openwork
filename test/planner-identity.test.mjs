import {seedPayoutReadiness} from './helpers/payout-readiness.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import {schnorr} from '@noble/curves/secp256k1.js'
import worker from '../src/worker.js'
import {requesterDenoms} from '../src/requester-change.js'

const origin='https://organizer.invalid',draft={guideId:'community-2026-en',goal:'Design a poster and put up 3 copies.',budgetSats:12000}
function fixture(t){
 const d=new DatabaseSync(':memory:');t.after(()=>d.close())
 const dir=new URL('../migrations/',import.meta.url)
 for(const name of fs.readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())d.exec(fs.readFileSync(new URL(name,dir),'utf8'))
 const db={prepare(sql){
  const st=d.prepare(sql),bind=(...args)=>{const v=args.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x)
   return {bind,all:()=>({results:st.all(...v)}),first:k=>{const row=st.get(...v);return k?row?.[k]:row},run:()=>({meta:{changes:st.run(...v).changes}})}}
  return bind()
 },batch(xs){d.exec('BEGIN');try{const res=xs.map(x=>x.run());d.exec('COMMIT');return res}catch(e){d.exec('ROLLBACK');throw e}}}
 const env={DB:db,PLANNER_ENABLED:'1',LIVE_PAYMENTS:'on',PLANNER_GUIDE_CATALOG:'1'}
 const call=(p,cookie='',data)=>{const form=data instanceof FormData;return worker.fetch(new Request(origin+'/api/'+p,{method:data===undefined?'GET':'POST',headers:{origin,cookie,'x-ow-work-enabled':'yes',...(form?{}:{'content-type':'application/json'})},body:data===undefined?undefined:form?data:JSON.stringify(data)}),env)}
 const session=async()=>(await call('session','',{})).headers.get('set-cookie').split(';')[0]
 async function login(cookie,secret){
  const e=await ok(await call('nostr/challenge',cookie,{}))
  e.pubkey=Buffer.from(schnorr.getPublicKey(secret)).toString('hex')
  e.id=createHash('sha256').update(JSON.stringify([0,e.pubkey,e.created_at,e.kind,e.tags,e.content])).digest('hex')
  e.sig=Buffer.from(schnorr.sign(Buffer.from(e.id,'hex'),secret)).toString('hex')
  assert.equal((await call('nostr/login',cookie,{event:e})).status,200)
 }
 return {d,env,call,session,login}
}
async function ok(r){const data=await r.json();assert.ok(r.ok,JSON.stringify(data));return data}
function material(rev,shared){
 const form=new FormData();form.set('rev',String(rev))
 if(shared){form.set('visibility','workers');form.set('taskIds','["design"]');form.set('file',new Blob(['Approved design brief'],{type:'text/plain'}),'brief.txt')}
 else{form.set('text','Private organizing note');form.set('name','organizer-only')}
 return form
}

test('production requires Nostr and a campaign, private files and marketplace drafts follow only the verified key across devices',async t=>{
 const {d,env,call,session,login}=fixture(t),alice=schnorr.utils.randomSecretKey(),bob=schnorr.utils.randomSecretKey()
 const a=await session(),b=await session(),fresh=await session(),list='planner/campaigns'
 assert.equal((await ok(await call('planner/availability'))).signInRequired,true)
 assert.equal((await call(list,a)).status,401);assert.equal((await call(list,a,draft)).status,401)
 await login(a,alice);await login(b,bob);await login(fresh,alice)
 env.AI={run(){throw Error('Unrequested inference')}};assert.equal((await ok(await call('planner/availability',a))).hostedPlanning,true)
 const guideList=await ok(await call('planner/guides',a));assert.equal(guideList.aiProvider,'Cloudflare Workers AI')
 const original=await ok(await call(list,a,draft)),p=list+'/'+original.id
 let current=await ok(await call(p+'/assets',fresh,material(original.rev,false)));const note=current.plan.assets.at(-1).id
 current=await ok(await call(p+'/assets',a,material(current.rev,true)));const file=current.plan.assets.at(-1).id
 current=await ok(await call(p+'/approve',fresh,{rev:current.rev}));assert.equal(current.plan.approved,true)
 current=await ok(await call(p+'/tasks/design/handoff',a,{rev:current.rev}));const job='market/'+current.marketId,files='planner/work/'+current.marketId+'/files'
 assert.deepEqual((await ok(await call(list,fresh))).campaigns.map(r=>r.id),[original.id])
 assert.deepEqual((await ok(await call(list,b))).campaigns,[])
 for(const c of [a,fresh]){
  assert.equal(await(await call(p+'/assets/'+note,c)).text(),'Private organizing note')
  assert.deepEqual((await ok(await call(files,c))).files.map(r=>r.id),[file])
  assert.equal((await call(files+'/'+note,c)).status,404)
  assert.equal((await ok(await call(job+'/work',c))).role,'requester')
  assert.equal((await call(job+'/claim',c,{})).status,403)
  assert.deepEqual((await ok(await call('market',c))).mine.map(x=>x.id),[current.marketId])
  assert.deepEqual(await ok(await call(job+'/sync',c,{})),{status:'unpaid'})
 }
 // Same browser, different Nostr key. Even the original device loses every
 // private planner and staged requester permission granted by the prior key.
 await login(a,bob)
 for(const c of [a,b]){
  for(const path of [p,p+'/assets/'+note,p+'/assets/'+file,files,files+'/'+file,job,job+'/work'])assert.equal((await call(path,c)).status,404,path)
  for(const [path,data] of [[p+'/approve',{rev:current.rev}],[p+'/tasks/design/handoff',{rev:current.rev}],[job+'/checkout',{}]])assert.equal((await call(path,c,data)).status,404,path)
  assert.deepEqual((await ok(await call(list,c))).campaigns,[])
  assert.deepEqual((await ok(await call('market',c))).mine,[])
 }
 assert.equal((await ok(await call(p,fresh))).id,original.id)
 d.exec('UPDATE nostr_login SET until_ms=1')
 assert.equal((await call(p,fresh)).status,401);assert.equal((await call(files,fresh)).status,404)
 assert.equal((await call(job+'/sync',fresh,{})).status,404)
 assert.equal(d.prepare('SELECT count(*) n FROM market_deposits').get().n,0)
 env.PLANNER_ENABLED='0';const off=await ok(await call('planner/availability',a));assert.equal(off.enabled,false);assert.equal(off.signInRequired,false)
})
test('daily creation and material limits apply atomically per organizer while others retain capacity',async t=>{
 const {d,call,session,login}=fixture(t),a=await session(),b=await session(),list='planner/campaigns'
 await login(a,schnorr.utils.randomSecretKey());await login(b,schnorr.utils.randomSecretKey())
 const first=await ok(await call(list,a,draft)),other=await ok(await call(list,b,draft))
 const insert=d.prepare('INSERT INTO planner_campaigns SELECT ?,owner,rev,plan,provider,updated_at,operation FROM planner_campaigns WHERE id=?')
 for(let n=0;n<22;n++)insert.run(crypto.randomUUID(),first.id)
 const race=await Promise.all([call(list,a,draft),call(list,a,draft)])
 assert.deepEqual(race.map(r=>r.status).sort(),[201,429]);assert.equal((await ok(await call(list,a))).campaigns.length,24)
 assert.match((await race.find(r=>r.status===429).json()).error,/midnight UTC/)
 d.prepare('UPDATE planner_campaign_days SET day=day-1 WHERE owner=(SELECT owner FROM planner_campaigns WHERE id=?)').run(first.id)
 assert.equal((await call(list,a,draft)).status,201)
 assert.equal((await ok(await call(list,a))).campaigns.length,25)
 assert.equal((await call(list,b,draft)).status,201)
 const insertFile=d.prepare("INSERT INTO planner_assets VALUES(?,?,'text/plain',zeroblob(1048576))")
 for(let n=0;n<16;n++)insertFile.run(crypto.randomUUID(),first.id)
 const upload=await call(list+'/'+first.id+'/assets',a,material(first.rev,false));assert.equal(upload.status,409);assert.match((await upload.json()).error,/16 MiB/)
 const unchanged=await ok(await call(list+'/'+first.id,a));assert.equal(unchanged.rev,first.rev);assert.equal(unchanged.plan.assets.length,0)
 assert.equal((await call(list+'/'+other.id+'/assets',b,material(other.rev,false))).status,200)
})

test('regular marketplace workers get only attached files during an entitled claim or submission',async t=>{
 const {d,call,session,login}=fixture(t),organizer=await session(),claimant=await session(),other=await session()
 await login(organizer,schnorr.utils.randomSecretKey())
 let p=await ok(await call('planner/campaigns',organizer,draft));const url='planner/campaigns/'+p.id
 p=await ok(await call(url+'/assets',organizer,material(p.rev,false)));const note=p.plan.assets.at(-1).id
 p=await ok(await call(url+'/assets',organizer,material(p.rev,true)));const file=p.plan.assets.at(-1).id
 p=await ok(await call(url+'/approve',organizer,{rev:p.rev}))
 p=await ok(await call(url+'/tasks/design/handoff',organizer,{rev:p.rev}));const job=p.marketId,files='planner/work/'+job+'/files'
 // Only the in-memory test ledger is seeded. No live mint or payment call.
 seedPayoutReadiness(d)
 const amount=d.prepare('SELECT reward FROM market_tasks WHERE id=?').get(job).reward
 d.exec("INSERT INTO wallet_keysets(id,unit,input_fee_ppk,keys,added) VALUES('test-local','sat',0,'{}',0)")
 d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,?,'open','test','no invoice','no hash',1,0)").run(job,amount)
 d.prepare("UPDATE market_deposits SET state='minting',outputs_enc='test' WHERE task=?").run(job)
 for(const n of requesterDenoms(amount,1000))d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,'test-local',?,'test',?)").run(crypto.randomUUID().replaceAll('-','').padEnd(66,'0'),n,'market:'+job)
 d.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(job)
 assert.equal((await call(files,claimant)).status,404);assert.equal((await call('planner/guides',claimant)).status,401)
 await ok(await call('market/'+job+'/claim',claimant,{}))
 assert.deepEqual((await ok(await call(files,claimant))).files.map(f=>f.id),[file])
 assert.equal(await(await call(files+'/'+file,claimant)).text(),'Approved design brief')
 assert.equal((await call(files+'/'+note,claimant)).status,404)
 assert.equal((await call(files+'/'+file,other)).status,404)
 assert.equal((await call(url+'/assets/'+file,claimant)).status,401)
 await ok(await call('market/'+job+'/submit',claimant,{text:'completed example'}))
 assert.equal((await call(files+'/'+file,claimant)).status,200)
})

test('only the two matching PPST covers are available, only to authorized readers and only while enabled',async t=>{
 const {env,call,session,login}=fixture(t),c=await session(),reads=[]
 const mapping=[['wlc-2023-es','camino-es.jpg'],['wlc-after-liberation-en','after-en.jpg']]
 const url=id=>'planner/guides/'+id+'/cover'
 let missing=false
 env.IMPRESSION_VIDEOS={get(key){reads.push(key);return missing?null:{body:key}}}
 env.PLANNER_PPST_COVERS='1'
 assert.equal((await call(url(mapping[0][0]),c)).status,401)
 await login(c,schnorr.utils.randomSecretKey())
 const guides=async()=>(await ok(await call('planner/guides',c))).guides
 const shelf=await guides()
 assert.deepEqual(shelf.filter(g=>g.coverUrl).map(g=>g.id),mapping.map(([id])=>id))
 for(const [id,file] of mapping){
  const g=shelf.find(x=>x.id===id)
  assert.equal(g.publisherCoverSource,'https://www.ppst.app/recursos/'+file)
  assert.equal(g.coverUrl,'/api/'+url(id));assert.equal(g.indexedPages,0);assert.equal(g.canGenerate,true)
  const image=await call(url(id),c);assert.equal(image.status,200);assert.equal(await image.text(),'planner/ppst/'+file)
  assert.equal(image.headers.get('content-type'),'image/jpeg');assert.equal(image.headers.get('cache-control'),'private, no-store')
  assert.equal(image.headers.get('cross-origin-resource-policy'),'same-origin')
 }
 for(const id of ['hrf-bitcoin-nonprofits-en','community-2026-en','camino-es.jpg','after-en']){
  assert.equal((await call(url(id),c)).status,404);assert.equal(shelf.find(x=>x.id===id)?.publisherCoverSource,undefined)
 }
 assert.deepEqual(reads,mapping.map(([,file])=>'planner/ppst/'+file))
 missing=true;assert.equal((await call(url(mapping[0][0]),c)).status,404)
 env.PLANNER_PPST_COVERS='0';assert.equal((await call(url(mapping[0][0]),c)).status,404)
 assert((await guides()).every(g=>g.coverUrl===null));assert.equal(reads.length,3)
})
