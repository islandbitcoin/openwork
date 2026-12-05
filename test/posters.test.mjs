import {seedPayoutReadiness} from './helpers/payout-readiness.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import worker from '../src/worker.js'
import {validateDraft} from '../src/market.js'
import {posterInside,purgeMarketProof,MARKET_PROOF_RETENTION_MS,verifyPosterCapture} from '../src/posters.js'
import {syncMarketplace} from '../src/market.js'
import {expireMarketClaims} from '../src/market-work.js'
const jpeg='/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/wAALCAAYABgBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APMtI/hrudI/hrutI/hrwzSP4a7nSP4a7rSP4a8M0j+Gu50j+Gu60j+Gv//Z'
function frame(n=0,comment=false){
 let bytes=Buffer.from(jpeg,'base64');bytes[bytes.indexOf(Buffer.from([255,219]))+5]+=n
 if(comment)bytes=Buffer.concat([bytes.subarray(0,2),Buffer.from([255,254,0,5,120,121,122]),bytes.subarray(2)])
 return bytes.toString('base64')
}
const fail=(status,text)=>{throw Object.assign(Error(text),{status})}
const draft=(override={})=>({requestKey:crypto.randomUUID(),reward:32,details:'Use only designated boards with permission.',title:'Place posters',link:'https://example.org/design.pdf',poster:{requester:'Demo stall',count:10,areas:[{lat:5,lng:10,radius:1500}]},...override})
async function fixture(){
 const raw=new DatabaseSync(':memory:');for(const f of fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())raw.exec(fs.readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'))
 const db={prepare(sql){const st=raw.prepare(sql);const b=(...args)=>{const xs=args.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x);return {bind:b,first:async col=>{const row=st.get(...xs);return col?row?.[col]:row},run:async()=>({meta:{changes:st.run(...xs).changes}}),all:async()=>({results:st.all(...xs)})}};return b()}}
 seedPayoutReadiness(raw)
 const origin='https://test.invalid',send=(path,data,cookie='')=>worker.fetch(new Request(origin+'/api/'+path,{method:data?'POST':'GET',headers:{cookie,origin,'content-type':'application/json','x-ow-work-enabled':'yes'},body:data?JSON.stringify(data):undefined}),{DB:db,REVIEW_TOKEN:'test',LIVE_PAYMENTS:'on'})
 const session=async()=>(await send('session',{})).headers.get('set-cookie').split(';')[0],owner=await session(),a=await session(),b=await session()
 async function make(override){
  const r=await send('market',draft(override),owner);assert.equal(r.status,201);const {id}=await r.json()
  raw.prepare("INSERT INTO market_deposits(task,state,amount,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,'open',32,'sealed',?,?,99999,0)").run(id,id,id)
  raw.prepare("UPDATE market_deposits SET state='minting',outputs_enc='test' WHERE task=?").run(id)
  raw.exec("INSERT OR IGNORE INTO wallet_keysets VALUES('test','sat',0,'{}',0)")
  raw.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,'test',32,'local','market:'||?)").run(crypto.randomUUID().padEnd(66,'0'),id)
  raw.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(id)
  return {id,send:(action,data,cookie)=>send('market/'+id+(action?'/'+action:''),data,cookie)}
 }
 return {raw,db,owner,a,b,send,make}
}
test('Poster drafts require a named requester, safe design, bounded count and designated geography; Caracas overrides circles',()=>{
 const base=draft();assert.equal(validateDraft(base,fail).poster.count,10)
 assert.equal(validateDraft({...base,poster:{...base.poster,count:50}},fail).poster.count,50)
 for(const v of [{count:0},{count:51},{count:1.5},{requester:'  '},{areas:[]},{areas:[{lat:95,lng:5,radius:55}]},{city:'unsupported'}])assert.throws(()=>validateDraft({...base,poster:{...base.poster,...v}},fail))
 assert.throws(()=>validateDraft({...base,link:null},fail));assert.throws(()=>validateDraft({...base,link:'data:test'},fail))
 const rule=validateDraft({...base,poster:{...base.poster,city:'caracas'}},fail).poster
 assert.equal(posterInside(rule,{lat:5,lng:10,accuracy:5}),false);assert.equal(posterInside(rule,{lat:10.49,lng:-66.89,accuracy:3}),true)
 assert.equal(posterInside(base.poster,{lat:5,lng:10,accuracy:4}),true)
 assert.equal(posterInside(base.poster,{lat:5.0134,lng:10,accuracy:90}),false)
})
test('Real Worker routes: ten distinct private placements from one 48-hour claimant, one total review and reward',async()=>{
 const {raw,owner,a,b,make,send}=await fixture(),t=await make()
 assert.equal((await (await t.send('',null,b)).json()).task.poster.count,10)
 const start=Date.now(),v=await(await t.send('claim',{},a)).json()
 assert.ok(v.claimExpires>=start+48*3600000&&v.claimExpires<=Date.now()+48*3600000);assert.deepEqual(v.placements,[])
 assert.equal((await t.send('claim',{},b)).status,409)
 const spot=(i,opts={})=>({lat:5+i*.0008,lng:10,accuracy:4,takenAt:Date.now(),permitted:true,jpeg:frame(i),...opts})
 assert.equal((await t.send('submit',{text:'Done'},a)).status,409)
 for(const [over,status] of [[{permitted:false},400],[{accuracy:110},422],[{takenAt:start-600001},422],[{takenAt:start+120000},422],[{lat:6},422],[{jpeg:btoa('not an image')},400]])assert.equal((await t.send('placement',spot(0,over),a)).status,status)
 assert.equal((await t.send('placement',spot(0),owner)).status,409);assert.equal((await t.send('placement',spot(0),b)).status,409)
 const first=spot(0),firstRes=await t.send('placement',first,a);assert.equal(firstRes.status,201);const firstId=(await firstRes.json()).placements[0].id
 const retry=await t.send('placement',first,a);assert.equal(retry.status,200);assert.equal((await retry.json()).replayed,true)
 assert.equal((await t.send('placement',spot(1,{jpeg:frame(0,true)}),a)).status,409)
 assert.equal((await t.send('placement',spot(1,{lat:5.00048}),a)).status,422)
 const simultaneous=await Promise.all([t.send('placement',spot(1),a),t.send('placement',spot(1,{jpeg:frame(20)}),a)])
 assert.deepEqual(simultaneous.map(x=>x.status).sort(),[201,422])
 for(let i=2;i<10;i++)assert.equal((await t.send('placement',spot(i),a)).status,201)
 assert.equal((await t.send('placement',spot(12),a)).status,409)
 const pub=await (await t.send('work',null,b)).json();assert.equal(pub.placements,undefined)
 for(const cookie of [null,b])assert.equal((await t.send('proof/'+firstId,null,cookie)).status,404)
 for(const cookie of [owner,a]){const work=await(await t.send('work',null,cookie)).json();assert.equal(work.placements.length,10);assert.deepEqual(Object.keys(work.placements[0]),['id'])
  const photo=await t.send('proof/'+firstId,null,cookie);assert.equal(photo.status,200);assert.equal(photo.headers.get('content-type'),'image/jpeg');assert.equal(photo.headers.get('cache-control'),'private, no-store');assert.ok((await photo.arrayBuffer()).byteLength>100)}
 const other=await make();assert.equal((await other.send('proof/'+firstId,null,owner)).status,404)
 const answer=await (await t.send('submit',{text:'Ten placements recorded.'},a)).json();assert.equal(answer.state,'submitted')
 const r={submission:answer.submission.id,decision:'accept'};assert.equal((await t.send('review',r,b)).status,403)
 assert.equal((await t.send('review',r,owner)).status,200);assert.equal((await t.send('review',r,owner)).status,200)
 assert.equal(raw.prepare("SELECT sum(amount) n FROM submissions WHERE mission='posted:'||? AND state='accepted'").get(t.id).n,32)
 // Ten posters would be 100 XP, but a job earns at most one XP per sat it paid (32), counted once despite the repeat review.
 raw.prepare('INSERT INTO nostr_login(worker,deadline,pubkey,until_ms) SELECT id,0,?,? FROM workers').run('a'.repeat(64),Date.now()+3600000)
 const lg=await (await send('league',null,a)).json();assert.equal(lg.me.xp,32);assert.deepEqual(lg.rows.map(r=>[r.name,r.xp]),[['You',32]])
 assert.equal((await (await send('me',null,a)).json()).work.posters,10);assert.equal((await (await send('me',null,owner)).json()).xp.total,0)
})
test('Expired or rejected attempts cannot transfer their proof count to the next claimant',async()=>{
 const {raw,db,owner,a,b,make}=await fixture(),t=await make({poster:{requester:'Demo stall',count:1,areas:[{lat:5,lng:10,radius:300}]}})
 const v=await (await t.send('claim',{},a)).json()
 const r=await t.send('placement',{lat:5,lng:10,accuracy:3,takenAt:Date.now(),permitted:true,jpeg:frame()},a)
 const first=(await r.json()).placements[0].id
 await expireMarketClaims(db,v.claimExpires+1)
 assert.equal((await t.send('proof/'+first,null,a)).status,404);assert.equal((await t.send('proof/'+first,null,owner)).status,200)
 await t.send('claim',{},b);assert.deepEqual((await (await t.send('work',null,b)).json()).placements,[])
 assert.equal((await t.send('proof/'+first,null,b)).status,404)
 assert.equal((await t.send('submit',{text:'Done'},b)).status,409)
 assert.throws(()=>raw.prepare("UPDATE market_attempts SET state='submitted',answer='Done',submitted=created WHERE task=? AND state='claimed'").run(t.id),/incomplete/)
})

test('a nationwide generic poster job uses the same land and GPS check on the phone and at the placement endpoint',async()=>{
 const {posterAreaIssue}=await import('../public/poster-ui.js'),{venezuelaPolygons}=await import('../public/venezuela-data.js')
 const {a,b,make}=await fixture(),rule={requester:'Local fixture',count:2,city:'venezuela',areas:[]},t=await make({poster:rule})
 assert.deepEqual((await(await t.send('',null,b)).json()).task.poster,rule)
 assert.equal((await t.send('claim',{},a)).status,200);assert.equal((await t.send('claim',{},b)).status,409)
 const [lng,lat]=venezuelaPolygons.at(-1)[0][0]
 for(const [lat1,lng1,accuracy,issue] of [[lat,lng,25,/accuracy circle crosses/],[7.89,-72.50,10,/outside the area/],[10.64,-71.63,25,null],[11.9478564,-66.6765580,25,null]]){
  const spot={lat:lat1,lng:lng1,accuracy},phone=await posterAreaIssue(rule,spot)
  const result=await t.send('placement',{...spot,takenAt:Date.now(),permitted:true,jpeg:frame(lat1>11?1:2)},a)
  if(issue){assert.match(phone,issue);assert.equal(result.status,422);assert.equal((await result.json()).error,phone)}
  else{assert.equal(phone,null);assert.equal(result.status,201)}
 }
 assert.equal((await(await t.send('work',null,a)).json()).placements.length,2)
})

test('marketplace poster proof is purged 30 days after a final decision; open reviews and the earnings record stay',async()=>{
 const {raw,db,owner,a,b,make}=await fixture(),day=86400000
 assert.equal(MARKET_PROOF_RETENTION_MS,30*day)
 const one={poster:{requester:'Demo stall',count:1,areas:[{lat:5,lng:10,radius:300}]}}
 // Synthetic media only: the shared test frame and invented coordinates.
 const place=async(t,cookie,n)=>{const r=await t.send('placement',{lat:5.00123,lng:10.00045,accuracy:3,takenAt:Date.now(),permitted:true,jpeg:frame(n)},cookie);assert.equal(r.status,201);return (await r.json()).placements[0].id}
 const paid=await make(one);await paid.send('claim',{},a);const paidProof=await place(paid,a,1)
 const answer=await(await paid.send('submit',{text:'Placed.'},a)).json()
 assert.equal((await paid.send('review',{submission:answer.submission.id,decision:'accept'},owner)).status,200)
 const open=await make(one);await open.send('claim',{},b);const openProof=await place(open,b,2)
 assert.equal((await open.send('submit',{text:'Placed.'},b)).status,200)
 const lapsed=await make(one),claim=await(await lapsed.send('claim',{},a)).json();const lapsedProof=await place(lapsed,a,3)
 await expireMarketClaims(db,claim.claimExpires+1)
 const before=raw.prepare('SELECT id,digest,uploaded FROM market_placements ORDER BY id').all()
 const ledger=()=>raw.prepare("SELECT sum(amount) n FROM submissions WHERE state='accepted'").get().n
 // The scheduled sync calls the purge; nothing is old enough yet.
 await syncMarketplace({DB:db})
 assert.equal(await purgeMarketProof(db,Date.now()+29*day),0)
 assert.equal((await paid.send('proof/'+paidProof,null,owner)).status,200)
 const later=claim.claimExpires+31*day
 assert.equal(await purgeMarketProof(db,later),2)
 assert.equal(await purgeMarketProof(db,later),0)
 const row=id=>raw.prepare('SELECT lat,lng,accuracy,taken,length(jpeg) AS size,digest FROM market_placements WHERE id=?').get(id)
 for(const id of [paidProof,lapsedProof]){
  const r=row(id);assert.equal(r.size,16);assert.equal(r.lat,5);assert.equal(r.lng,10);assert.equal(r.accuracy,100);assert.equal(r.taken%day,0)
 }
 assert.ok(row(openProof).size>100);assert.equal(row(openProof).lat,5.00123)
 // Digests stay, so a purged photo still cannot count twice.
 assert.deepEqual(raw.prepare('SELECT id,digest,uploaded FROM market_placements ORDER BY id').all(),before)
 assert.equal((await paid.send('proof/'+paidProof,null,owner)).status,404)
 assert.equal((await paid.send('proof/'+paidProof,null,a)).status,404)
 assert.equal((await lapsed.send('proof/'+lapsedProof,null,owner)).status,404)
 assert.equal((await open.send('proof/'+openProof,null,owner)).status,200)
 assert.deepEqual((await(await paid.send('work',null,owner)).json()).placements,[{id:paidProof,purged:true}])
 // The durable earnings record is untouched.
 assert.equal(ledger(),32)
 assert.equal(raw.prepare("SELECT state FROM market_attempts WHERE task=?").get(paid.id).state,'accepted')
})
test('the spacing check never measures against a purged reference as if it were at 0,0',()=>{
 const fail=(status,m)=>{throw Object.assign(Error(m),{status})},now=Date.now(),open={now,opens:now-60000,closes:now+60000}
 const rule={areas:[{lat:0.0003,lng:0,radius:1000}]},x={lat:0.0003,lng:0,accuracy:5,takenAt:now}
 assert.doesNotThrow(()=>verifyPosterCapture(rule,x,[{lat:null,lng:null,accuracy:5}],open,fail))
 // A real reference at the same distance is still enforced.
 assert.throws(()=>verifyPosterCapture(rule,x,[{lat:0,lng:0,accuracy:5}],open,fail),/50 metres/)
})
