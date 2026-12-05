import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {dbFixture} from './helpers/campaign-ledger.mjs'
import {Fake} from './helpers/cashu.mjs'
import {market,syncMarketplace} from '../src/market.js'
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
 return {post,get,paid,mint,d,db,env,objects,bucket,count,call}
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

test('expired unbilled drafts release storage while an issued invoice retains its proof and recovery path',async()=>{
 const {post,get,paid,env,d,objects,mint}=await fixture()
 const bytes=Buffer.from('Instructions')
 const attachment=file('brief.txt','text/plain',bytes)
 const first=await (await post({...draft(),file:attachment},bytes)).json()
 const second=await (await post({...draft(),file:attachment},bytes)).json()
 assert.equal((await (await paid('a','/'+second.id+'/checkout')).json()).status,'unpaid')
 d.exec('UPDATE market_tasks SET created=1;UPDATE market_draft_expiry_start SET at=1')
 // Leave the existing invoice outside this cron batch. This test never contacts a mint.
 d.prepare('INSERT INTO market_sync VALUES(?,?)').run(second.id,Date.now()+60000)
 await syncMarketplace(env)
 assert(!objects.has(objectKey(first.id)))
 assert(objects.has(objectKey(second.id)))
 assert.equal(d.prepare('SELECT count(*) AS n FROM market_deposits').get().n,1)
 await assert.rejects(paid('a','/'+first.id+'/checkout'),{status:410})
 await assert.rejects(get('a','/'+first.id+'/media'),{status:410})
 assert.equal((await (await get('a','')).json()).mine.length,1)
 assert.equal(mint.quotes.size,1)
})

const used=(d,owner)=>d.prepare('SELECT coalesce(sum(bytes),0) AS n FROM market_unpaid_storage WHERE owner=?').get(owner).n
const seed=(d,owner,bytes)=>d.prepare('INSERT INTO market_file_staging(id,created,owner,bytes) VALUES(?,?,?,?)').run(crypto.randomUUID(),Date.now(),owner,bytes)
const legacy=bytes=>({...draft(),file:{mime:'text/plain',name:'old.txt',data:bytes.toString('base64')}})
const send=(call,body)=>call('a',new Request(origin+'/api/market',{method:'POST',headers:{'content-type':'application/json','x-ow-work-enabled':'yes'},body:JSON.stringify(body)}))

test('storage limits hold for both formats: the in-row legacy attachment and the R2 file',async()=>{
 const {post,d,objects,count,call}=await fixture(),b=Buffer.from('twenty-one byte file!')
 assert.equal((await send(call,legacy(b))).status,201)
 // Per requester: 1.8 GB. Reservations and drafts of both formats count together.
 seed(d,'a',1800000000-used(d,'a')-10)
 const before=count('market_tasks')
 await assert.rejects(send(call,legacy(b)),{status:429})
 assert.equal(count('market_tasks'),before)
 await assert.rejects(post({...draft(),file:file('x.txt','text/plain',b)},b),{status:429})
 assert.equal(count('market_tasks'),before);assert.equal(objects.size,0,'the refused R2 file is not kept')
 // Another requester is not blocked by this one.
 assert.equal((await post({...draft(),file:file('x.txt','text/plain',b)},b,'b')).status,201)
 // Shared pool: 20 GB across everyone.
 d.prepare('DELETE FROM market_file_staging WHERE owner=? AND bytes>1000000').run('a')
 // Requester b's reservation, raised past the per-requester check (an UPDATE has no trigger), fills the shared pool.
 seed(d,'b',1);d.prepare('UPDATE market_file_staging SET bytes=? WHERE owner=?').run(20000000000-10-d.prepare('SELECT sum(bytes) n FROM market_unpaid_storage').get().n+1,'b')
 await assert.rejects(send(call,legacy(b)),{status:429})
 await assert.rejects(post({...draft(),file:file('x.txt','text/plain',b)},b),{status:429})
})

test('video reservations stop at 900 MB per requester, and the draft count stops at 15',async()=>{
 const {d,db}=await fixture()
 const video=(owner,key,bytes)=>d.prepare("INSERT INTO market_video_uploads(id,owner,request_key,draft,bytes,state,expires) VALUES(?,?,?,?,?,'open',?)").run(crypto.randomUUID(),owner,key,'{}',bytes,Date.now()+1e6)
 video('a','k1',450000000)
 assert.throws(()=>video('a','k2',450000001),/draft storage limit/)
 video('a','k2',450000000);video('b','k3',450000000)
 const task=(n)=>d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,created,request_key) VALUES(?,?,'t','d',1000,?,?)").run(crypto.randomUUID(),'b',Date.now(),'r'+n)
 for(let n=0;n<15;n++)task(n)
 assert.throws(()=>task(99),/draft storage limit/)
})

test('an upload retry and a failed cleanup keep the byte accounting right',async()=>{
 const {post,d,db,bucket,env,count,objects}=await fixture(),b=Buffer.from('retry brief')
 const x={...draft(),file:file('r.txt','text/plain',b)}
 const first=await(await post(x,b)).json()
 assert.equal((await post(x,b)).status,200)
 assert.equal(used(d,'a'),b.length,'a replayed save counts once')
 assert.equal(count('market_file_staging'),0)
 // The object store fails the write and the cleanup. The reservation stays counted until the sweep.
 const put=bucket.put,del=bucket.delete
 bucket.put=async()=>{throw Error('store down')};bucket.delete=async()=>{throw Error('delete down')}
 await assert.rejects(post({...draft(),file:file('s.txt','text/plain',b)},b),{status:503})
 assert.equal(count('market_file_staging'),1);assert.equal(used(d,'a'),2*b.length)
 bucket.put=put;bucket.delete=del
 d.exec('UPDATE market_file_staging SET created=1')
 const {pruneAttachments:prune}=await import('../src/market-attachment.js');await prune(env)
 assert.equal(count('market_file_staging'),0);assert.equal(used(d,'a'),b.length)
 assert(objects.has(objectKey(first.id)))
})

test('a draft with a deposit never expires, an expired draft takes no deposit, and paid or disputed jobs are untouched',async()=>{
 const {post,paid,env,d,mint,objects}=await fixture(),b=Buffer.from('brief')
 const id=async()=>(await(await post({...draft(),file:file('b.txt','text/plain',b)},b)).json()).id
 const billed=await id(),plain=await id(),published=await id(),disputed=await id()
 assert.equal((await(await paid('a','/'+billed+'/checkout')).json()).status,'unpaid')
 // Two jobs are funded (hence published); one of them is then under dispute review.
 for(const t of [published,disputed]){
  d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,1200,'open','q','inv'||?,'h'||?,9999999999,1)").run(t,t,t)
  d.prepare("UPDATE market_deposits SET state='minting',outputs_enc='o' WHERE task=?").run(t)
  for(const a of [1024,128,32,16])d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) SELECT ?,id,?,'fixture',? FROM wallet_keysets LIMIT 1").run(crypto.randomUUID().padEnd(66,'0'),a,'market:'+t)
  d.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(t)
 }
 assert.equal(d.prepare("SELECT count(*) n FROM market_tasks WHERE state='published'").get().n,2)
 d.exec('UPDATE market_tasks SET created=1;UPDATE market_draft_expiry_start SET at=1')
 d.prepare('INSERT INTO market_sync VALUES(?,?)').run(billed,Date.now()+60000)
 await syncMarketplace(env)
 const expired=d.prepare('SELECT task FROM market_expired_drafts').all().map(r=>r.task)
 assert.deepEqual(expired,[plain])
 for(const t of [billed,published,disputed])assert(objects.has(objectKey(t)))
 assert(!objects.has(objectKey(plain)))
 // An expired draft can never take a deposit, even straight at the table.
 assert.throws(()=>d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,1200,'open','q','inv','hash',9999999999,1)").run(plain),/draft expired/)
 await assert.rejects(paid('a','/'+plain+'/checkout'),{status:410})
 // A fresh draft is untouched.
 const fresh=await id();await syncMarketplace(env);assert(objects.has(objectKey(fresh)))
})

test('drafts saved before the migration get seven days from the migration, in both storage formats',async()=>{
 const {post,d,objects,call,env}=await fixture(),b=Buffer.from('old brief')
 const r2=(await(await post({...draft(),file:file('o.txt','text/plain',b)},b)).json()).id
 const row=(await(await send(call,legacy(b))).json()).id
 // Both drafts look a year old, but the migration ran just now.
 d.exec('UPDATE market_tasks SET created=1')
 await syncMarketplace(env)
 assert.equal(d.prepare('SELECT count(*) n FROM market_expired_drafts').get().n,0)
 assert(objects.has(objectKey(r2)));assert.equal(used(d,'a'),2*b.length)
 // One minute short of seven days after the migration: still kept.
 d.prepare('UPDATE market_draft_expiry_start SET at=?').run(Date.now()-7*86400000+60000)
 await syncMarketplace(env)
 assert.equal(d.prepare('SELECT count(*) n FROM market_expired_drafts').get().n,0)
 // Seven days after the migration: both expire and release their bytes.
 d.prepare('UPDATE market_draft_expiry_start SET at=?').run(Date.now()-7*86400000-60000)
 await syncMarketplace(env)
 assert.deepEqual(d.prepare('SELECT task FROM market_expired_drafts ORDER BY task').all().map(x=>x.task),[r2,row].sort())
 assert(!objects.has(objectKey(r2)))
 assert.equal(d.prepare('SELECT attachment FROM market_tasks WHERE id=?').get(row).attachment,null)
 assert.equal(used(d,'a'),0)
})

test('a planner stage of more than 15 drafts is accepted and its unpaid drafts do not expire',async()=>{
 const {d,env}=await fixture(),owner='planner:organizer',campaign=crypto.randomUUID()
 d.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,1)').run(owner,'planner-token')
 d.prepare("INSERT INTO planner_campaigns(id,owner,rev,plan,provider,updated_at,operation) VALUES(?,?,1,'{}','test',1,'op')").run(campaign,owner)
 // The handoff inserts every unit in one statement; the 15-draft cap must not abort it.
 const units=Array.from({length:20},()=>({id:crypto.randomUUID(),key:crypto.randomUUID()}))
 d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,created,request_key) SELECT json_extract(j.value,'$.id'),?,'t','d',1000,1,json_extract(j.value,'$.key') FROM json_each(?) j").run(owner,JSON.stringify(units))
 d.prepare("INSERT INTO planner_handoffs(campaign,task_id,created_rev,unit_index,market_id,shared_ids) SELECT ?,'place',1,j.key,json_extract(j.value,'$.id'),'[]' FROM json_each(?) j").run(campaign,JSON.stringify(units))
 d.exec('UPDATE market_draft_expiry_start SET at=1')
 await syncMarketplace(env)
 assert.equal(d.prepare('SELECT count(*) n FROM market_expired_drafts').get().n,0)
 // An ordinary requester is still capped at 15.
 const task=n=>d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,created,request_key) VALUES(?,'b','t','d',1000,?,?)").run(crypto.randomUUID(),Date.now(),'cap'+n)
 for(let n=0;n<15;n++)task(n)
 assert.throws(()=>task(99),/draft storage limit/)
})
