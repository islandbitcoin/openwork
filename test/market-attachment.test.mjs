import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {dbFixture} from './helpers/campaign-ledger.mjs'
import {Fake} from './helpers/cashu.mjs'
import {market} from '../src/market.js'
import {taskFileType,maxFileBytes,objectKey,pruneAttachments,openAttachment} from '../src/market-attachment.js'

const origin='https://task.invalid',fail=(status,message)=>{throw Object.assign(Error(message),{status})}
const draft=()=>({title:'Photograph the venue',details:'Use the attached brief.',reward:1200,requestKey:crypto.randomUUID()})
const header=meta=>{const b=Buffer.from(JSON.stringify(meta)),n=Buffer.alloc(4);n.writeUInt32BE(b.length);return Buffer.concat([n,b])}
const parts=(chunks)=>new ReadableStream({pull(c){const chunk=chunks.shift();if(chunk)c.enqueue(chunk);else c.close()}})
async function fixture(){
 const mint=new Fake(),{d,db}=await dbFixture(mint),objects=new Map()
 const bucket={async put(k,s){objects.set(k,Buffer.from(await new Response(s).arrayBuffer()))},async get(k){const b=objects.get(k);return b&&{size:b.length,body:new Blob([b]).stream()}},async delete(k){objects.delete(k)}}
 const env={DB:db,IMPRESSION_VIDEOS:bucket,WALLET_KEY:'f3'.repeat(32)}
 const call=(id,req)=>market(req,env,{id,payoutsReady:async()=>true,fail,body:r=>r.json(),json:(data,status=200)=>Response.json(data,{status})},{walletFactory:()=>mint,now:()=>mint.now})
 function post(x,b,id='a',opts={}){
  const bytes=Buffer.concat([header(x),b]),chunks=[]
  for(let i=0;i<bytes.length;i+=opts.stride||65536)chunks.push(bytes.subarray(i,i+(opts.stride||65536)))
  return call(id,new Request(origin+'/api/market',{method:'POST',body:parts(chunks),duplex:'half',headers:{'content-type':taskFileType,'x-ow-work-enabled':'yes',...opts.headers}}))
 }
 const get=(id,path)=>call(id,new Request(origin+'/api/market'+path))
 const paid=(id,path)=>call(id,new Request(origin+'/api/market'+path,{method:'POST',headers:{'x-ow-work-enabled':'yes'}}))
 const count=table=>d.prepare('SELECT count(*) AS n FROM '+table).get().n
 return {post,get,paid,mint,d,db,env,objects,bucket,count}
}
const file=(name,mime,b)=>({name,mime,size:b.length})
const phone=name=>readFileSync(new URL('./fixtures/phone-video/'+name,import.meta.url))

test('a large private task file is saved in full before checkout, and becomes readable with the funded task',async()=>{
 const {post,get,paid,mint,d,count}=await fixture()
 const b=Buffer.alloc(3*1024*1024+21,65);b.write('%PDF-1.7\n')
 const f=file("José's notice (1).pdf",'application/pdf',b),x={...draft(),file:f,poster:{requester:'Venue',city:'caracas'}}
 const created=await post(x,b),{id}=await created.json(),path='/'+id;assert.equal(created.status,201)
 assert.equal(count('market_tasks'),1);assert.equal(count('market_task_files'),1);assert.equal(count('market_file_staging'),0)
 assert.equal(d.prepare('SELECT attachment FROM market_tasks WHERE id=?').get(id).attachment,null)
 assert.equal(count('market_deposits'),0);assert.equal(count('market_reward_holds'),0);assert.equal(mint.quotes.size,0)
 const mine=await (await get('a','')).json();assert.equal(mine.tasks.length,0)
 assert.deepEqual(mine.mine[0].media,[{type:'file',name:f.name,mime:f.mime,size:b.length,url:'/api/market'+path+'/media'}])
 for(const stranger of ['b',null])await assert.rejects(get(stranger,path+'/media'),{status:404})
 await assert.rejects(paid('b',path+'/checkout'),{status:404})
 const ownerFile=await get('a',path+'/media')
 assert.equal(ownerFile.headers.get('content-length'),String(b.length));assert.equal(ownerFile.headers.get('content-type'),'application/octet-stream')
 assert.equal(ownerFile.headers.get('content-disposition'),"attachment; filename*=UTF-8''Jos%C3%A9%27s%20notice%20%281%29.pdf")
 assert.equal(ownerFile.headers.get('x-content-type-options'),'nosniff');assert.equal(ownerFile.headers.get('cache-control'),'private, no-store')
 assert.deepEqual(Buffer.from(await ownerFile.arrayBuffer()),b)
 const invoice=await (await paid('a',path+'/checkout')).json();assert.equal(invoice.status,'unpaid')
 mint.quotes.get('q1').state='PAID';assert.equal((await (await paid('a',path+'/sync')).json()).status,'funded')
 assert.deepEqual(Buffer.from(await (await get(null,path+'/media')).arrayBuffer()),b)
 assert.equal((await (await get(null,'')).json()).tasks[0].reward,x.reward)
})

test('same-key racing uploads and response-loss retries keep a single draft and the winning file',async()=>{
 const {post,db,get,objects,count}=await fixture(),x=draft()
 const a=Buffer.from('first brief'),b=Buffer.from('second brief')
 const run=(bytes)=>post({...x,file:file('brief.txt','text/plain',bytes)},bytes)
 const [one,two]=await Promise.all([run(a),run(b)])
 const {id}=await one.json();assert.equal((await two.json()).id,id)
 assert.deepEqual([one.status,two.status].sort(),[200,201]);assert.equal(count('market_tasks'),1);assert.equal(objects.size,1)
 const winner=objects.get(objectKey(id));assert.ok(a.equals(winner)||b.equals(winner))
 assert.equal((await run(b)).status,200);assert.equal(count('market_file_staging'),0)
 assert.deepEqual(Buffer.from(await (await get('a','/'+id+'/media')).arrayBuffer()),winner)
 // Another owner cannot retrieve this draft even with its request key.
 await assert.rejects(post({...x,file:file('other.txt','text/plain',a)},a,'b'))
 assert.equal(objects.size,1);assert.equal(count('market_deposits'),0)
 // D1 committed although its response was lost. Cleanup must retain the object.
 const batch=db.batch.bind(db);db.batch=async statements=>{await batch(statements);throw Error('reply lost')}
 const x2={...draft(),file:file('retry.txt','text/plain',a)}
 const {id:second}=await(await post(x2,a)).json();assert.deepEqual(objects.get(objectKey(second)),a)
 assert.equal(count('market_file_staging'),0)
})

test('malformed, truncated, gated or oversized uploads never create a task or charge',async()=>{
 const {post,count,objects,bucket,env,db}=await fixture(),x=draft(),b=Buffer.from('ordinary bytes')
 const request=(f,bytes=b,id='a',opts)=>post({...x,file:f},bytes,id,opts)
 const normal=file('brief.txt','text/plain',b)
 for(const [f,bytes,status] of [
  [{...normal,name:'../file'},b,400],[{...normal,name:'x\u0001.txt'},b,400],[{...normal,size:0},b,413],[{...normal,size:maxFileBytes+1},b,413],
  [{...normal,mime:'image/gif'},b,415],[{...normal,mime:'image/jpeg'},b,415],[{...normal,size:b.length-1},b,400],[{...normal,size:b.length+1},b,400],
  [file('bad.txt','text/plain',Buffer.alloc(1024)),Buffer.alloc(1024),415],[file('bad.txt','text/plain',Buffer.of(0xc3)),Buffer.of(0xc3),415],
  [file('bad.mp4','video/mp4',phone('blue.mov')),phone('blue.mov'),415],
 ])await assert.rejects(request(f,bytes),{status})
 await assert.rejects(request(normal,b,null),{status:401})
 await assert.rejects(request(normal,b,'a',{headers:{'x-ow-work-enabled':'no'}}),{status:503})
 await assert.rejects(request(normal,b,'a',{headers:{'content-length':'99999'}}),{status:400})
 await assert.rejects(post({...x,reward:0,file:normal},b),{status:400})
 assert.equal(count('market_tasks'),0);assert.equal(count('market_file_staging'),0);assert.equal(objects.size,0)
 // Aborts at either storage layer leave no payable draft. Failed R2 cleanup
 // retains a D1 receipt for the normal scheduled sweep.
 const put=bucket.put;bucket.put=async()=>{throw Error('unavailable')};await assert.rejects(request(normal),{status:503});bucket.put=put
 const del=bucket.delete;bucket.delete=async()=>{throw Error('unavailable')};db.batch=async()=>{throw Error('write failed')}
 await assert.rejects(request(normal),{status:503})
 assert.equal(objects.size,1);assert.equal(count('market_file_staging'),1);bucket.delete=del
 await pruneAttachments(env);assert.equal(objects.size,0);assert.equal(count('market_file_staging'),0)
 for(const t of ['market_tasks','market_task_files','market_deposits','market_reward_holds'])assert.equal(count(t),0)
})

test('actual video tracks, high-efficiency photo brands, and streamed UTF-8 can be attached',async()=>{
 const {get,post}=await fixture()
 const still=Buffer.from('00000018667479706d696631000000006d69663168656963','hex')
 for(const [name,mime,bytes,expected] of [
  ['mobile.mov','application/octet-stream',phone('blue.mov'),'video/quicktime'],
  ['mobile.3gp','',phone('blue.3gp'),'video/3gpp'],['mobile.3g2','',phone('blue.3g2'),'video/3gpp2'],
  ['mobile.m4v','video/x-m4v',phone('faststart.mp4'),'video/mp4'],['phone.webm','video/webm',phone('recording.webm'),'video/webm'],
  ['photo.heic','',still,'image/heic'],['photo.heif','image/heif',still,'image/heif'],
  ['nota.txt','',Buffer.from('¡Ven acá! '.repeat(1000)),'text/plain'],
 ]){
  const x={...draft(),file:file(name,mime,bytes)},res=await post(x,bytes,'a',{stride:7}),{id}=await res.json()
  assert.equal(res.status,201);assert.equal((await(await get('a','/'+id)).json()).task.media[0].mime,expected)
  assert.deepEqual(Buffer.from(await(await get('a','/'+id+'/media')).arrayBuffer()),bytes)
 }
})

test('exact 64 MiB limit streams under backpressure without collecting the file',async()=>{
 const size=maxFileBytes,f={name:'notice.pdf',mime:'application/pdf',size},one=Buffer.alloc(65536),meta=header({...draft(),file:f})
 let left=size,stored=0
 const input=new ReadableStream({start(c){c.enqueue(meta)},pull(c){if(!left){c.close();return}const b=left===size?Buffer.from(one):one;if(left===size)b.write('%PDF-1.7\n');left-=b.length;c.enqueue(b)}})
 const upload=await openAttachment({body:input,headers:new Headers({'content-length':String(meta.length+size)})},fail)
 try{await upload.store({async put(_,s){for await(const b of s)stored+=b.length}},'unused')}finally{await upload.close()}
 assert.equal(stored,size)
})
