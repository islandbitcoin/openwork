import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import worker from '../src/worker.js'
import {locationResult} from '../src/place-review.js'
import {scenePass} from '../ops/place-agent.mjs'
const base={lat:44,lng:-72,radius:50},t=1000000
const meta=(lat=44,accuracy=8)=>({takenAt:t,position:{lat,lng:-72,accuracy}})
test('Requires the reported accuracy circle to fit entirely inside an independent venue',()=>{
 assert.equal(locationResult(meta(),t,null),'no_venue')
 assert.equal(locationResult(meta(),t,base),'inside');assert.equal(locationResult(meta(44.00044),t,base),'boundary')
 assert.equal(locationResult(meta(44.01),t,base),'outside');assert.equal(locationResult(meta(44,101),t,base),'poor_fix')
 assert.equal(locationResult(meta(),t+610000,base),'capture_time')
 assert.equal(locationResult({...meta(),takenAt:t+180000},t,base),'capture_time')
 assert.equal(locationResult(meta(NaN),t,base),'poor_fix')
})
test('Only unambiguous model output passes',()=>{
 const ok={real_scene:true,clear_public_place:true,people_visible:false,private_home:false,screen_or_reproduction:false,uncertain:false}
 assert.ok(scenePass(ok));for(const key in ok){assert.ok(!scenePass({...ok,[key]:!ok[key]}));assert.ok(!scenePass({...ok,[key]:undefined}))}
})
test('Private automatic review checks GPS on the server; only a pending Place can earn once',async()=>{
 const d=new DatabaseSync(':memory:');for(const name of fs.readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())d.exec(fs.readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'))
 const db={prepare(sql){const s=d.prepare(sql);function make(...args){return {bind:make,first:async(k)=>{let row=s.get(...args);return k?row?.[k]:row},run:async()=>({meta:{changes:s.run(...args).changes}})}}return make()}}
 const origin='https://test.invalid';const req=(url,data,key='limited')=>worker.fetch(new Request(origin+'/api/'+url,{method:data?'POST':'GET',headers:{origin,authorization:'Bearer '+key,'content-type':'application/json'},body:data?JSON.stringify(data):undefined}),{DB:db,PLACE_REVIEW_TOKEN:'limited',REVIEW_TOKEN:'full'})
 const next=async()=>(await req('place-review/next')).json()
 const post=(id,scene,fp='0123456789abcdef',revision='r')=>req('place-review/decision',{id,scene,fingerprint:fp,revision})
 assert.equal((await req('place-review/next',null,'')).status,403);assert.equal((await req('review/queue',null,'limited')).status,403)
 assert.deepEqual(await next(),{ready:false})
 d.exec("INSERT INTO place_policy VALUES(1,'r','Test venue',44,-72,50,NULL); INSERT INTO workers(id,token_hash,created,recovery_hash) VALUES ('w','hash',0,null);UPDATE missions SET budget=400 WHERE id='place'")
 const add=(id,m=meta())=>d.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,photo,hash) VALUES(?,'w','place',10,?,?,x'ffd8ff00ffd9',?)").run(id,t,JSON.stringify(m),id)
 add('far',meta(44.03));let x=await next();assert.equal(x.location,'outside');assert.ok(!x.jpeg)
 assert.equal((await(await post('far','public_place')).json()).reason,'outside')
 add('good');x=await next();assert.ok(x.jpeg);assert.equal(x.location,'inside');assert.ok(!JSON.stringify(x).includes('accuracy'))
 assert.equal((await post('good','public_place',undefined,'old')).status,409)
 assert.equal((await(await post('good','public_place')).json()).reason,'venue_and_photo')
 assert.equal((await(await post('good','public_place')).json()).changed,false)
 add('uncertain');await post('uncertain','uncertain');add('again');assert.equal((await(await post('again','public_place')).json()).reason,'repeat')
 assert.equal(d.prepare("SELECT sum(amount) a FROM submissions WHERE state='accepted'").get().a,10);assert.equal(d.prepare('SELECT count(*) n FROM wallet_payouts').get().n,0)
 assert.deepEqual(await next(),{ready:true})
})

test('Building outline excludes neighbouring streets and holds uncertain fixes',()=>{
 const polygon={...base,footprint:JSON.stringify([[43.9998,-72.0002],[44.0002,-72.0002],[44.0002,-71.9998],[43.9998,-71.9998]])}
 assert.equal(locationResult(meta(),t,polygon),'inside')
 assert.equal(locationResult(meta(44.00019),t,polygon),'boundary')
 assert.equal(locationResult(meta(44.001),t,polygon),'outside')
 assert.equal(locationResult(meta(),t,{...base,footprint:'oops'}),'no_venue')
})
