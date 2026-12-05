import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import main from '../src/worker.js'
import {validateDraft} from '../src/market.js'
const fail=(status,text)=>{throw Object.assign(Error(text),{status})}
const x={requestKey:crypto.randomUUID(),title:'Check the turnout',details:'Describe the public venue.',reward:70,link:'https://example.org/info',file:{mime:'text/plain',name:'instructions.txt',data:btoa('View the noticeboard.')}}
test('Task accepts supported file and safe link; rejects mismatched media, non-HTTPS links and invalid prices',()=>{
 for(const reward of [4001,10001,10000000])assert.equal(validateDraft({...x,reward},fail).reward,reward)
 assert.equal(validateDraft(x,fail).file.mime,'text/plain')
 for(const z of [{reward:0},{reward:1.5},{reward:Number.MAX_SAFE_INTEGER+1},{link:'http://example.org'},{link:'https://user:pass@example.org'},{file:{...x.file,mime:'image/png'}},{file:{...x.file,name:'../hello.txt'}}])assert.throws(()=>validateDraft({...x,...z},fail))
})
test('Task and file are private before a verified payment; returning owner recovers one draft',async()=>{
 const d=new DatabaseSync(':memory:');for(const f of fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())d.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'))
 const db={prepare(sql){const stmt=d.prepare(sql);const b=(...args)=>{const v=args.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x);return {bind:b,first:async k=>{const row=stmt.get(...v);return k?row?.[k]:row},run:async()=>({meta:{changes:stmt.run(...v).changes}}),all:async()=>({results:stmt.all(...v)})}};return b()}}
 const origin='https://test.invalid';const call=(p,data,cookie='',on=true)=>main.fetch(new Request(origin+'/api/'+p,{method:data?'POST':'GET',headers:{cookie,origin,'content-type':'application/json','x-ow-work-enabled':on?'yes':'no'},body:data?JSON.stringify(data):undefined}),{DB:db,REVIEW_TOKEN:'test'})
 const session=async()=>(await call('session',{})).headers.get('set-cookie').split(';')[0],owner=await session(),other=await session()
 assert.equal((await call('market',x,owner,false)).status,503)
 const created=await call('market',x,owner);assert.equal(created.status,201);const {id}=await created.json();assert.equal((await(await call('market',x,owner)).json()).id,id)
 // H3: no payout route in this fixture, so a new checkout stops before any invoice exists.
 const blocked=await call('market/'+id+'/checkout',{},owner);assert.equal(blocked.status,503)
 assert.equal((await blocked.json()).error,'Withdrawals are temporarily unavailable. Try again later.')
 assert.equal(d.prepare('SELECT count(*) n FROM market_deposits').get().n,0)
 const task='market/'+id;assert.equal((await call(task,null,other)).status,404);assert.equal((await call(task+'/media',null,other)).status,404)
 assert.equal((await(await call(task+'/media',null,owner)).text()),'View the noticeboard.');assert.equal((await(await call('market',null,owner)).json()).mine.length,1)
 const publicList=await(await call('market')).json();assert.equal(publicList.tasks.length,0);assert.deepEqual(publicList.assigned,[]);assert.deepEqual(publicList.mine,[]);assert(!('maxReward' in publicList))
 for(let n=0;n<14;n++)assert.equal((await call('market',{...x,file:undefined,requestKey:crypto.randomUUID(),reward:16000+n},owner)).status,201)
 assert.equal((await call('market',{...x,requestKey:crypto.randomUUID()},owner)).status,429)
})
