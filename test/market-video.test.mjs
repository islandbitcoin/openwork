import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {dbFixture} from './helpers/campaign-ledger.mjs'
import {Fake} from './helpers/cashu.mjs'
import {market} from '../src/market.js'
import {objectKey,pruneAttachments} from '../src/market-attachment.js'
import {pruneMarketVideos} from '../src/market-video.js'
import {partBytes,largeVideoLimit} from '../src/video-parts.js'

const fail=(status,message)=>{throw Object.assign(Error(message),{status})}
const phone=name=>readFileSync(new URL('./fixtures/phone-video/'+name,import.meta.url))
const clip=phone('faststart.mp4')
const draft=(file={name:'brief.m4v',mime:'video/x-m4v',size:clip.length})=>({
 title:'Photograph the venue',details:'Watch the reference video.',reward:1200,requestKey:crypto.randomUUID(),file,
})
async function fixture(options){
 const mint=new Fake(),{db,d}=await dbFixture(mint,options),store=new Map()
 const bucket={
  async put(key,v,meta){
   if(meta.onlyIf?.has('If-None-Match')&&store.has(key))return null
   const bytes=Buffer.from(await new Response(v).arrayBuffer()),o={key,bytes,size:bytes.length,...meta}
   store.set(key,o);return o
  },
  async head(key){return store.get(key)},
  async get(key){const o=store.get(key);return o&&{...o,body:new Response(o.bytes).body}},
  async list({prefix}){return {truncated:false,objects:[...store.values()].filter(o=>o.key.startsWith(prefix))}},
  async delete(keys){for(const key of [keys].flat())store.delete(key)},
 }
 const env={DB:db,IMPRESSION_VIDEOS:bucket,WALLET_KEY:'f3'.repeat(32)}
 const call=(path,id='a',{method='GET',data,headers,stream}={})=>{
  const req=new Request('https://example.test/api/market'+path,{method,...(data!=null?{body:data}:{}),...(stream?{duplex:'half'}:{}),headers:{'x-ow-work-enabled':'yes',...headers}})
  return market(req,env,{id,payoutsReady:async()=>true,body:r=>r.json(),fail,json:(v,status=200)=>Response.json(v,{status})},{walletFactory:()=>mint,now:()=>mint.now})
 }
 const post=(op,x,id,headers)=>call('/upload-'+op,id,{method:'POST',data:JSON.stringify(x),headers:{'content-type':'application/json',...headers}}).then(r=>r.json())
 const part=(u,i,data,id,headers)=>call('/upload-part?uploadId='+u.uploadId+'&part='+i,id,{method:'POST',data,headers,stream:!!data?.getReader}).then(r=>r.json())
 const count=t=>d.prepare('SELECT count(*) n FROM '+t).get().n
 const noTask=()=>{for(const t of ['market_tasks','market_task_files','market_deposits','market_reward_holds','impression_answers'])assert.equal(count(t),0,t);assert.equal(mint.quotes.size,0)}
 return {mint,db,d,store,bucket,env,call,post,part,count,noTask}
}

test('checked parts are immutable, owner-only and reconstruct a private draft only at finish',async()=>{
 const {env,call,post,part,count,noTask,store,mint}=await fixture()
 const bytes=Buffer.alloc(partBytes+64);clip.copy(bytes);bytes.writeUInt32BE(bytes.length-clip.length,clip.length);bytes.write('free',clip.length+4)
 const x={...draft(),link:'https://example.test/brief'};x.file.size=bytes.length
 const u=await post('start',x)
 assert.equal(u.chunkBytes,16*1024*1024);assert.deepEqual(await post('start',x),u)
 await assert.rejects(post('start',{...x,reward:500}),{status:409})
 await assert.rejects(post('start',x,null),{status:401});await assert.rejects(post('start',x,'a',{'x-ow-work-enabled':'no'}),{status:503});await assert.rejects(call('/upload-start'),{status:405})
 for(const id of [null,'b']){
  await assert.rejects(part(u,2,bytes.subarray(partBytes),id),{status:id?404:401})
  await assert.rejects(post('finish',u,id),{status:id?404:401})
 }
 assert.deepEqual(await post('cancel',u,'b'),{ok:true})
 await assert.rejects(part(u,0,clip),{status:400});await assert.rejects(part(u,3,clip),{status:400})
 await assert.rejects(part(u,2,bytes.subarray(partBytes+1)),{status:400});await assert.rejects(part(u,2,Buffer.alloc(65)),{status:400})
 assert.deepEqual(await part(u,2,bytes.subarray(partBytes)),{ok:true});assert.deepEqual(await part(u,2,bytes.subarray(partBytes)),{ok:true})
 await assert.rejects(part(u,2,Buffer.alloc(64,1)),{status:409})
 await assert.rejects(post('finish',u),{status:409});noTask()
 await assert.rejects(call('/'+u.uploadId+'/checkout','a',{method:'POST'}),{status:404})
 await part(u,1,bytes.subarray(0,partBytes));noTask()
 const [a,b]=await Promise.allSettled([post('finish',u),post('finish',u)])
 const {id}=[a,b].find(r=>r.status==='fulfilled').value
 for(const r of [a,b]){if(r.status==='fulfilled')assert.equal(r.value.id,id);else assert.equal(r.reason.status,409)}
 assert.equal(count('market_tasks'),1);assert.equal(count('market_task_files'),1);assert.equal(count('market_deposits'),0);assert.equal(count('market_reward_holds'),0);assert.equal(count('impression_answers'),0);assert.equal(mint.quotes.size,0)
 await pruneMarketVideos(env);assert.deepEqual([...store.keys()],[objectKey(id)])
 assert.deepEqual(await post('finish',u),{id});assert.deepEqual(await post('start',x),{id})
 for(const who of ['b',null])await assert.rejects(call('/'+id+'/media',who),{status:404})
 const row=(await (await call('/'+id)).json()).task
 assert.deepEqual(row.media,[{type:'file',name:x.file.name,mime:'video/mp4',size:bytes.length,url:'/api/market/'+id+'/media'},{type:'link',name:'Supporting link',url:x.link}])
 assert.deepEqual(Buffer.from(await(await call('/'+id+'/media')).arrayBuffer()),bytes)
 assert.equal((await (await call('','b')).json()).tasks.length,0)
 const pay=async action=>(await call('/'+id+'/'+action,'a',{method:'POST'})).json()
 assert.equal((await pay('checkout')).status,'unpaid');mint.quotes.get('q1').state='PAID';assert.equal((await pay('sync')).status,'funded')
 const dl=await call('/'+id+'/media',null);assert.equal(dl.headers.get('content-type'),'application/octet-stream');assert.deepEqual(Buffer.from(await dl.arrayBuffer()),bytes)
})

test('size, type, invalid content, expiry and cancellations create no payable drafts or orphaned objects',async()=>{
 const {post,part,env,d,noTask,store,bucket,count}=await fixture()
 for(const [f,status] of [
  [{name:'../a.mp4',mime:'video/mp4',size:200},400],
  [{name:'a.mp4',mime:'video/mp4',size:31},413],
  [{name:'a.mp4',mime:'video/mp4',size:largeVideoLimit+1},413],
  [{name:'a.pdf',mime:'application/pdf',size:100_000_000},415],
 ])await assert.rejects(post('start',draft(f)),{status})
 assert.equal(count('market_video_uploads'),0)
 const max=draft({name:'max.mp4',mime:'video/mp4',size:largeVideoLimit}),u=await post('start',max)
 assert.equal(Math.ceil(largeVideoLimit/u.chunkBytes),54);await assert.rejects(part(u,55,clip),{status:400})
 await post('cancel',u)
 const b=await post('start',draft());await part(b,1,Buffer.alloc(clip.length));await assert.rejects(post('finish',b),{status:415})
 const t=await post('start',draft());await part(t,1,clip);d.prepare('UPDATE market_video_uploads SET expires=0 WHERE id=?').run(t.uploadId)
 await assert.rejects(post('finish',t),{status:410})
 const mismatch=await post('start',draft({name:'a.mov',mime:'video/quicktime',size:clip.length}));await part(mismatch,1,clip);await assert.rejects(post('finish',mismatch),{status:415})
 assert.equal(count('market_video_uploads'),3)
 const pending=[];for(let i=0;i<3;i++)pending.push(await post('start',draft()))
 await assert.rejects(post('start',draft()),{status:429});for(const p of pending)await post('cancel',p)
 const del=bucket.delete;bucket.delete=async()=>{throw Error('offline')}
 await assert.rejects(pruneMarketVideos(env));assert.equal(count('market_video_uploads'),3);bucket.delete=del
 await pruneMarketVideos(env);assert.equal(count('market_video_uploads'),0);assert.equal(store.size,0);noTask()
 // A retried start can open the same draft again after its old session expired.
 const again=await post('start',max);assert.notEqual(again.uploadId,u.uploadId);await post('cancel',again)
})

test('same-operation recovery handles storage errors, lost D1 commit replies and a displaced finalizer',async()=>{
 const {db,d,env,post,part,bucket,store,count,noTask}=await fixture(),x=draft(),u=await post('start',x);await part(u,1,clip)
 const put=bucket.put,del=bucket.delete,batch=db.batch
 bucket.put=async(k,...args)=>{if(k.startsWith('market-attachments/'))throw Error('offline');return put(k,...args)}
 await assert.rejects(post('finish',u),{status:503});noTask()
 bucket.put=put
 db.batch=async()=>{throw Error('db down')};bucket.delete=async()=>{throw Error('r2 down')}
 await assert.rejects(post('finish',u),{status:503});noTask();assert.equal(count('market_file_staging'),1)
 bucket.delete=del;await pruneAttachments(env);assert.equal(count('market_file_staging'),0);assert.equal(store.size,1)
 db.batch=async items=>{await batch(items);throw Error('lost reply')}
 const {id}=await post('finish',u);await pruneMarketVideos(env);assert.deepEqual(await post('finish',u),{id});assert.deepEqual([...store.keys()],[objectKey(id)])
 assert.deepEqual(store.get(objectKey(id)).bytes,clip)
 // An expired finish can lose its lease between R2 persistence and the D1 batch.
 db.batch=batch
 const v=await post('start',draft());await part(v,1,clip)
 let staleStarted,release
 const blocked=new Promise(r=>{staleStarted=r}),gate=new Promise(r=>{release=r});let first=true
 bucket.put=async(k,...args)=>{const result=await put(k,...args);if(first&&k.startsWith('market-attachments/')){first=false;staleStarted();await gate}return result}
 const stale=post('finish',v);await blocked
 await assert.rejects(post('cancel',v),{status:409})
 d.prepare('UPDATE market_video_uploads SET lease_until=0 WHERE id=?').run(v.uploadId)
 const winner=await post('finish',v);release();assert.deepEqual(await stale,winner)
 await pruneMarketVideos(env);assert.equal(count('market_tasks'),2);assert.equal(count('market_file_staging'),0)
 assert.deepEqual(new Set(store.keys()),new Set([objectKey(id),objectKey(winner.id)]))
})

test('a late part cannot revive an upload after cancellation or leave its private object behind',async()=>{
 const {bucket,post,part,store,noTask,count}=await fixture(),u=await post('start',draft())
 const put=bucket.put
 let started,release;const writing=new Promise(r=>{started=r}),gate=new Promise(r=>{release=r})
 bucket.put=async(...args)=>{started();await gate;return put(...args)}
 const pending=part(u,1,clip);await writing
 await post('cancel',u);await post('cancel',u);assert.equal(count('market_video_uploads'),0)
 release();await assert.rejects(pending,{status:410});noTask();assert.equal(store.size,0)
})

test('MP4, MOV, WebM, 3GP and 3G2 phone recordings reach the same byte validator',async()=>{
 const {post,part,call,env}=await fixture()
 for(const [file,mime] of [['faststart.mp4','video/mp4'],['blue.mov','video/quicktime'],['recording.webm','video/webm'],['blue.3gp','video/3gpp'],['blue.3g2','video/3gpp2']]){
  const bytes=phone(file),u=await post('start',draft({name:file,mime:'application/octet-stream',size:bytes.length}));await part(u,1,bytes)
  const {id}=await post('finish',u),row=(await(await call('/'+id)).json()).task;assert.equal(row.media[0].mime,mime)
  await pruneMarketVideos(env)
 }
})

test('900,000,000 bytes traverse all 54 HTTP parts and reassemble in order under backpressure',async()=>{
 const {env,post,part,bucket,store,call,count}=await fixture()
 assert.equal(largeVideoLimit,900_000_000)
 const zero=Buffer.alloc(64*1024),first=Buffer.alloc(zero.length)
 clip.copy(first);first.writeUInt32BE(largeVideoLimit-clip.length,clip.length);first.write('free',clip.length+4)
 const expected=createHash('sha256'),actual=createHash('sha256')
 let reads=0,active=0,saved=0
 function stream(n,firstPart,observer,end){
  let left=n
  return new ReadableStream({pull(c){
   if(!left){end?.();c.close();return}
   const b=(firstPart&&left===n?first:zero).subarray(0,Math.min(zero.length,left));left-=b.length;observer?.(b);c.enqueue(b)
  }},{highWaterMark:0})
 }
 // Sparse, deterministic R2 fixture. Check each received part before storing its
 // size and replayable contents, and hash every byte written to the final object.
 bucket.put=async(key,data,meta)=>{
  if(!meta.onlyIf){for await(const b of data){saved+=b.length;actual.update(b)};return {key,size:saved}}
  const i=Number(key.split('/').pop()),hash=createHash('sha256').update(data).digest()
  assert.deepEqual(Buffer.from(meta.sha256),hash)
  if(i===1)assert.deepEqual(Buffer.from(data.subarray(0,first.length)),first)
  assert.equal(data.subarray(i===1?first.length:0).some(n=>n!==0),false)
  const o={key,size:data.length,...meta};store.set(key,o);return o
 }
 bucket.get=async key=>{
  const o=store.get(key);assert.equal(active++,0);reads++
  return {...o,body:stream(o.size,key.endsWith('/1'),null,()=>{active--})}
 }
 const u=await post('start',draft({name:'camera.mp4',mime:'video/mp4',size:largeVideoLimit}))
 let n=1
 for(let left=largeVideoLimit;left>0;n++){
  const size=Math.min(u.chunkBytes,left);left-=size;await part(u,n,stream(size,n===1,b=>expected.update(b)),'a',{'content-length':String(size)})
 }
 assert.equal(n-1,54);const {id}=await post('finish',u)
 const media=(await(await call('/'+id)).json()).task.media;assert.equal(media[0].size,largeVideoLimit)
 assert.equal(saved,largeVideoLimit);assert.equal(reads,54);assert.equal(active,0);assert.equal(actual.digest('hex'),expected.digest('hex'));assert.equal(count('market_deposits'),0)
 await pruneMarketVideos(env);assert.equal(store.size,0)
})

test('0044 preserves populated 0043 private files, pending cleanup and payment state; keeps 64 MiB for non-video files',async()=>{
 const {d}=await fixture({through:'0043.sql'}),task=crypto.randomUUID()
 d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,created,request_key) VALUES(?,'a','Task','Draft',20,1,?)").run(task,task)
 d.prepare("INSERT INTO market_task_files VALUES(?,'brief.pdf','application/pdf',67108864)").run(task)
 d.prepare("INSERT INTO market_file_staging VALUES('existing-staging',12)").run()
 d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,20,'open','quote','invoice','existing',123,1)").run(task)
 const tables=['market_tasks','market_file_staging','market_deposits','market_reward_holds','impression_uploads','wallet_proofs']
 const snapshot=()=>tables.map(t=>d.prepare('SELECT * FROM '+t+' ORDER BY rowid').all())
 const before=snapshot()
 d.exec('BEGIN');d.exec(readFileSync(new URL('../migrations/0044.sql',import.meta.url),'utf8'));d.exec('COMMIT')
 assert.deepEqual(snapshot(),before);assert.deepEqual(d.prepare('PRAGMA foreign_key_check').all(),[])
 assert.deepEqual({...d.prepare('SELECT * FROM market_task_files').get()},{task,filename:'brief.pdf',mime:'application/pdf',size:67108864,upload_id:null})
 const resize=(mime,size)=>d.prepare('UPDATE market_task_files SET mime=?,size=? WHERE task=?').run(mime,size,task)
 assert.throws(()=>resize('application/pdf',67108865),/CHECK constraint/);resize('video/quicktime',900000000);assert.throws(()=>resize('video/mp4',900000001),/CHECK constraint/)
})
