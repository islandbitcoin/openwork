import {seedPayoutReadiness} from './helpers/payout-readiness.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import app from '../src/worker.js'
import {requesterDenoms} from '../src/requester-change.js'

// This entire service, including simulated funding and review, runs in memory.
// No live Worker, credentials, mint, checkout, Lightning invoice or wallet is used.
function fixture(t){
  const d=new DatabaseSync(':memory:'); t.after(()=>d.close())
  const folder=new URL('../migrations/',import.meta.url)
  for(const name of fs.readdirSync(folder).filter(n=>n.endsWith('.sql')).sort())d.exec(fs.readFileSync(new URL(name,folder),'utf8'))
  seedPayoutReadiness(d)
  let gate=null
  const db={
    prepare(sql){
      const statement=d.prepare(sql)
      const bind=(...args)=>{
        const v=args.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x)
        return {sql,bind,first:key=>{const row=statement.get(...v);return key?row?.[key]:row},
          all:()=>({results:statement.all(...v)}),run:()=>({meta:{changes:statement.run(...v).changes}})}
      }
      return bind()
    },
    async batch(statements){
      if(gate && statements[0].sql.startsWith('UPDATE planner_campaigns SET rev=')){
        // Both callers read the same revision before either transaction is allowed to run.
        const g=gate
        if(++g.arrivals===2){gate=null;g.open()}
        await g.promise
      }
      d.exec('BEGIN IMMEDIATE')
      try{const out=statements.map(x=>x.run());d.exec('COMMIT');return out}catch(e){d.exec('ROLLBACK');throw e}
    }
  }
  function raceNextTwoWrites(){let open;const promise=new Promise(resolve=>{open=resolve});gate={arrivals:0,promise,open}}
  const base='http://127.0.0.1:8999'
  const previewEnv={DB:db,PLANNER_ENABLED:'1',PLANNER_LOCAL:'1',LIVE_PAYMENTS:'off'}
  async function send(path,cookie='',body,{marketWork=false}={}){
    // The private planner preview forbids all marketplace mutations. Exercise
    // the marketplace's separate ordinary deployment against the SAME in-memory
    // SQLite fixture only for claim/submit/review. Payment routes are excluded.
    if(marketWork)assert.match(path,/^market\/[a-f\d-]+\/(claim|submit|review)$/)
    const form=body instanceof FormData
    const response=await app.fetch(new Request(base+'/api/'+path,{method:body===undefined?'GET':'POST',
      headers:{origin:base,cookie,...(!form?{'content-type':'application/json'}:{}),'x-ow-work-enabled':marketWork?'yes':'no'},
      body:body===undefined?undefined:form?body:JSON.stringify(body)}),marketWork?{...previewEnv,PLANNER_LOCAL:'0',LIVE_PAYMENTS:'on'}:previewEnv)
    return {status:response.status,body:response.headers.get('content-type')?.includes('json')?await response.json():await response.text(),
      cookie:response.headers.get('set-cookie')?.split(';')[0]}
  }
  function simulateFunding(taskId){
    const amount=d.prepare('SELECT reward FROM market_tasks WHERE id=?').get(taskId).reward
    d.exec("INSERT OR IGNORE INTO wallet_keysets(id,unit,input_fee_ppk,keys,added) VALUES('FAKE_IN_MEMORY','sat',0,'{}',0)")
    d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,?,'open','test only',?,?,1,0)")
      .run(taskId,amount,'not-a-lightning-invoice:'+taskId,'test-hash:'+taskId)
    d.prepare("UPDATE market_deposits SET state='minting',outputs_enc='test only' WHERE task=?").run(taskId)
    for(const n of requesterDenoms(amount,1000))
      d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,'FAKE_IN_MEMORY',?,'test only',?)")
        .run(crypto.randomUUID().replaceAll('-','').padEnd(66,'0'),n,'market:'+taskId)
    d.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(taskId)
  }
  return {send,d,simulateFunding,raceNextTwoWrites}
}
const ok=r=>{assert.ok(r.status>=200 && r.status<300,JSON.stringify(r));return r.body}
const stage=(v,id)=>v.statuses.find(s=>s.id===id).state
const getTask=(v,id)=>v.plan.tasks.find(s=>s.id===id)
const form=(rev,name,taskIds,body,fromMarketId)=>{
  const f=new FormData(); f.set('rev',String(rev)); f.set('name',name); f.set('taskIds',JSON.stringify(taskIds))
  f.set('visibility','workers'); f.set('file',new Blob([body],{type:'text/plain'}),name)
  if(fromMarketId)f.set('fromMarketId',fromMarketId)
  return f
}
test('settles an actual marketplace acceptance once and releases only approved output for the downstream worker',{timeout:10000},async t=>{
  const network=t.mock.method(globalThis,'fetch',async()=>{throw Error('Unexpected network request in offline fixture')})
  const {send,d,simulateFunding,raceNextTwoWrites}=fixture(t)
  const session=async()=>(await send('session','',{})).cookie
  const owner=await session(),firstWorker=await session(),designer=await session(),installer=await session()
  let p=ok(await send('planner/campaigns',owner,{guideId:'community-2026-en',locale:'en',goal:'Design and put up 3 posters.',budgetSats:8000,feeReserveSats:100}))
  const prefix='planner/campaigns/'+p.id,read=()=>send(prefix,owner)
  const post=(action,body={})=>send(prefix+'/'+action,owner,{rev:p.rev,...body})
  p=ok(await post('edit',{tasks:[...p.plan.tasks.map(t=>({...t,needsConfirmation:false})),{
    id:'check',title:'Check the copy',instructions:'Review the public text.',proof:'Two edits.',qty:1,rewardSats:100,
    deps:['design'],sourcePages:[1],requiresAsset:false}]}))
  p=ok(await send(prefix+'/assets',owner,form(p.rev,'brief.txt',['design'],'approved printable brief')))
  const input=p.plan.assets.at(-1).id
  const note=new FormData();note.set('rev',String(p.rev));note.set('name','Restricted note');note.set('text','PRIVATE_MEETING_LOCATION')
  p=ok(await send(prefix+'/assets',owner,note));const privateId=p.plan.assets.at(-1).id
  assert.equal(stage(p,'design'),'draft')
  p=ok(await post('approve'))
  assert.equal(stage(p,'design'),'ready');assert.equal(stage(p,'check'),'blocked');assert.equal(stage(p,'place'),'blocked')
  const issueRev=p.rev
  raceNextTwoWrites()
  const concurrent=await Promise.all([post('tasks/design/handoff'),post('tasks/design/handoff')])
  assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409])
  p=ok(concurrent.find(r=>r.status===200))
  const job=p.marketId,jobPath='market/'+job,files='planner/work/'+job+'/files'
  assert.equal(ok(await post('tasks/design/handoff',{rev:issueRev})).marketId,job)
  assert.equal(d.prepare('SELECT count(*) n FROM planner_handoffs').get().n,1)
  assert.equal(d.prepare('SELECT count(*) n FROM market_tasks').get().n,1)
  assert.equal(d.prepare('SELECT count(*) n FROM market_deposits').get().n,0)
  assert.equal(d.prepare('SELECT state FROM market_tasks WHERE id=?').get(job).state,'draft')
  assert.equal((await send(jobPath+'/checkout',owner,{})).status,403)
  assert.equal((await send(jobPath,installer)).status,404)
  assert.deepEqual(ok(await send(files,owner)).files.map(f=>f.id),[input])
  assert.equal((await send(files,designer)).status,404)
  assert.equal((await send(files+'/'+privateId,owner)).status,404)
  const work=(path,actor,value={})=>send(jobPath+'/'+path,actor,value,{marketWork:true})
  simulateFunding(job)
  assert.equal(ok(await send(jobPath,installer)).task.state,'published')
  assert.equal((await send(files,installer)).status,404)
  ok(await work('claim',firstWorker))
  assert.equal(ok(await send(files+'/'+input,firstWorker)),'approved printable brief')
  const first=ok(await work('submit',firstWorker,{text:'PRIVATE_FIRST_ATTEMPT'}))
  ok(await work('review',owner,{submission:first.submission.id,decision:'reject'}))
  assert.equal((await send(files+'/'+input,firstWorker)).status,404)
  assert.equal(stage(ok(await read()),'check'),'blocked')
  ok(await work('claim',designer))
  assert.equal(ok(await send(files+'/'+input,designer)),'approved printable brief')
  const acceptedText='PRIVATE_RAW_EVIDENCE_FROM_DESIGNER'
  const submitted=ok(await work('submit',designer,{text:acceptedText}))
  const pending=ok(await read())
  assert.ok(pending.needsYou.some(x=>x.kind==='review'&&x.taskId==='design'))
  assert.equal(stage(pending,'check'),'blocked')
  assert.ok(!JSON.stringify(pending).includes(acceptedText))
  const premature=await send(prefix+'/assets',owner,form(p.rev,'approved-art.txt',['place'],'clean revised artwork',job))
  assert.ok([409,422].includes(premature.status),JSON.stringify(premature))
  const event={submission:submitted.submission.id,decision:'accept'}
  assert.equal((await work('review',installer,event)).status,403)
  assert.equal(ok(await work('review',owner,event)).state,'completed')
  assert.equal(ok(await work('review',owner,event)).state,'completed')
  raceNextTwoWrites()
  const firstReads=await Promise.all([read(),read()])
  assert.ok(firstReads.some(x=>x.status===200))
  assert.ok(firstReads.every(x=>[200,409].includes(x.status)))
  p=ok(await read())
  assert.equal(getTask(p,'design').marketCompleted,1)
  assert.equal(getTask(p,'design').internalCompleted,0)
  assert.equal(stage(p,'design'),'done');assert.equal(stage(p,'check'),'ready');assert.equal(stage(p,'place'),'blocked')
  assert.equal(d.prepare('SELECT settled FROM planner_handoffs WHERE market_id=?').get(job).settled,1)
  assert.equal(ok(await read()).rev,p.rev)
  assert.equal((await post('tasks/design/complete')).status,422)
  const noSource=await send(prefix+'/assets',owner,form(p.rev,'foreign.txt',['place'],'curated',crypto.randomUUID()))
  assert.ok([404,409,422].includes(noSource.status),JSON.stringify(noSource))
  const otherCampaign=ok(await send('planner/campaigns',installer,{guideId:'community-2026-en',locale:'en',goal:'Design and put up posters.'}))
  const forged=await send('planner/campaigns/'+otherCampaign.id+'/assets',installer,
    form(otherCampaign.rev,'cross-campaign.txt',['place'],'cannot borrow another organizer’s approval',job))
  assert.ok([404,409,422].includes(forged.status),JSON.stringify(forged))
  const wrongTarget=await send(prefix+'/assets',owner,form(p.rev,'misdirected.txt',['design'],'curated',job))
  assert.ok([409,422].includes(wrongTarget.status),JSON.stringify(wrongTarget))
  const v=p.rev
  p=ok(await send(prefix+'/assets',owner,form(v,'approved-art.txt',['place'],'clean revised artwork',job)))
  assert.equal((await send(prefix+'/assets',owner,form(v,'duplicate.txt',['place'],'duplicate',job))).status,409)
  const output=p.plan.assets.at(-1)
  assert.equal(output.fromTaskId,'design');assert.equal(output.fromMarketId,job)
  assert.equal(stage(p,'place'),'ready')
  const preview=ok(await send(prefix+'/tasks/place/preview',owner)).task
  assert.deepEqual(preview.assets.map(x=>x.id),[output.id])
  for(const marker of [input,'PRIVATE_MEETING_LOCATION','PRIVATE_RAW_EVIDENCE_FROM_DESIGNER'])
    assert.ok(!JSON.stringify(preview).includes(marker))
  p=ok(await post('tasks/place/handoff'));const downstream=p.marketId
  assert.equal(d.prepare('SELECT count(*) n FROM market_deposits').get().n,1) // Only our fixture's simulated design deposit.
  const files2='planner/work/'+downstream+'/files'
  assert.equal((await send(files2,designer)).status,404)
  simulateFunding(downstream)
  ok(await send('market/'+downstream+'/claim',installer,{},{marketWork:true}))
  assert.deepEqual(ok(await send(files2,installer)).files.map(f=>f.id),[output.id])
  assert.equal(ok(await send(files2+'/'+output.id,installer)),'clean revised artwork')
  for(const forbidden of [input,privateId])assert.equal((await send(files2+'/'+forbidden,installer)).status,404)
  assert.equal((await send(files+'/'+output.id,designer)).status,404)
  assert.equal((await send(prefix,installer)).status,404)
  assert.equal(d.prepare("SELECT count(*) n FROM submissions WHERE mission=? AND state='accepted'").get('posted:'+job).n,1)
  assert.equal(d.prepare('SELECT count(*) n FROM wallet_payouts').get().n,0)
  assert.equal(network.mock.callCount(),0)
})
