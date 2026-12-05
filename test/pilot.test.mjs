import test from 'node:test'
import assert from 'node:assert/strict'
import front from '../front/entry.js'
import worker from '../src/worker.js'
const token='0'.repeat(64), origin='https://brain.openwork.works'
async function hit(path,opts,env={}){return front.fetch(new Request(origin+path,opts),{BRAIN:{fetch:r=>new Response(r.headers.get('cookie')+' / '+r.headers.get('x-ow-pilot'))},PILOT_TOKEN:token,...env})}
test('paid work stays closed, authorized pilot reaches same backend, token removed',async()=>{
 assert.equal((await hit('/api/nostr/logout',{method:'POST'})).status,200)
 assert.equal((await hit('/api/submit')).status,503)
 assert.equal((await hit('/pilot',{method:'POST',body:token,headers:{origin:'https://other.example','content-length':64}})).status,403)
 const r=await hit('/pilot',{method:'POST',body:token,headers:{origin,'content-length':64}})
 assert.equal(r.status,200);assert.match(r.headers.get('set-cookie'),/HttpOnly/)
 assert.equal(await (await hit('/',{headers:{cookie:'__Host-ow_pilot='+token+'; ow_session=test'}})).text(),'ow_session=test / null')
 assert.equal((await hit('/',{headers:{cookie:'__Host-ow_pilot='+token}},{PILOT_TOKEN:''})).status,200)
})
test('invite permits its same-origin sign-in POST and script',async()=>{
 const r=await hit('/pilot');assert.match(r.headers.get('content-security-policy'),/connect-src 'self'/)
 assert.match(await r.text(),/pilot-entry\.js/)
})

test('fresh visitor gets landing and single-player and cannot inject the paid-work flag',async()=>{
 const origin='https://brain.openwork.works',env={BRAIN:{fetch:r=>Response.json([new URL(r.url).pathname,r.headers.get('x-ow-work-enabled')])}};
 for(const [path,dest] of [['/','/market'],['/league','/'],['/api/market','/api/market']])assert.deepEqual(await(await front.fetch(new Request(origin+path,{headers:{'x-ow-work-enabled':'yes'}}),env)).json(),[dest,'no'])
 assert.equal((await hit('/single-player')).headers.get('location'),'/league');assert.equal((await hit('/api/submit',{method:'POST'},{OPEN_FOR_WORK:'yes'})).status,410);
 assert.equal((await hit('/api/wallet/fund',{method:'POST'},{OPEN_FOR_WORK:'yes'})).status,404);
 assert.equal((await hit('/api/review/queue',{},{OPEN_FOR_WORK:'yes'})).status,404);
})

test('the public storefront landing URL serves the existing page with the marketplace open or paused',async()=>{
 for(const open of ['yes','no']){
  const env={OPEN_FOR_WORK:open,BRAIN:{fetch:r=>Response.json([new URL(r.url).pathname,new URL(r.url).search,r.method])}}
  for(const path of ['/landing','/landing/','/about/'])for(const method of ['GET','HEAD']){
   const response=await front.fetch(new Request(origin+path+'?from=event',{method}),env)
   assert.equal(response.status,200)
   assert.deepEqual(await response.json(),['/about/','?from=event',method])
  }
  for (const script of ['/about/landing.js','/language.js']) {
   const response=await front.fetch(new Request(origin+script+'?v=1'),env)
   assert.deepEqual(await response.json(),[script,'?v=1','GET'])
  }
  assert.deepEqual(await (await front.fetch(new Request(origin+'/'),env)).json(),['/market','','GET'])
 }
 assert.equal((await hit('/landing',{method:'POST'})).status,503)
})

test('the public report link redirects reads from the branded host',async()=>{
 const report='https://openwork-report.pages.dev/'
 for(const path of ['/report','/report/'])for(const method of ['GET','HEAD']){
  const response=await hit(path,{method})
  assert.equal(response.status,302)
  assert.equal(response.headers.get('location'),report)
 }
 assert.equal((await hit('/report',{method:'POST'})).status,503)
 assert.equal((await front.fetch(new Request('https://example.com/report'),{})).status,404)
})

test('only a read of the exact campaign map reaches its account check while paid work is paused',async()=>{
 assert.equal((await hit('/api/caracas/completed-map')).status,200)
 assert.equal((await hit('/api/caracas/completed-map',{method:'POST'})).status,503)
 assert.equal((await hit('/api/caracas/completed-map',{method:'HEAD'})).status,503)
 assert.equal((await hit('/api/caracas/completed-map/other')).status,503)
})

test('spectators can only read the exact venue count and load its display assets while the market is paused',async()=>{
 for(const path of ['/api/venue/approvals','/venue-celebration.js','/venue-celebration.css'])assert.equal((await hit(path)).status,200)
 for(const method of ['POST','PUT','DELETE','HEAD'])assert.equal((await hit('/api/venue/approvals',{method})).status,503)
 assert.equal((await hit('/api/venue/approvals/private')).status,503)
 const open={OPEN_FOR_WORK:'yes',BRAIN:{fetch:r=>worker.fetch(r,{})}}
 for(const method of ['POST','PUT','DELETE','HEAD'])assert.equal((await hit('/api/venue/approvals',{method,headers:{origin}},open)).status,405)
})

test('paused work still forwards consent withdrawal, recovery and access to existing funds, and nothing else new',async()=>{
 const seen=[],env={BRAIN:{fetch:r=>{seen.push(r.headers.get('x-ow-work-enabled'));return new Response('ok')}}}
 for(const path of ['/api/caracas/hide-photo','/api/session','/api/recovery/save','/api/recovery/restore','/api/nostr/challenge','/api/nostr/login','/api/wallet/pay','/api/wallet/reconcile'])
  assert.equal((await hit(path,{method:'POST'},env)).status,200,path)
 assert.equal((await hit('/api/wallet/balance',{},env)).status,200)
 assert.equal((await hit('/api/nostr/logout',{method:'POST'},env)).status,200)
 assert.ok(seen.length&&seen.every(v=>v==='no'))
 // Linking a payout key is a separate step and is not forwarded here.
 for(const path of ['/api/wallet/link','/api/caracas/claim','/api/caracas/placement','/api/caracas/hide-photo/x','/api/market'])
  assert.equal((await hit(path,{method:'POST'},env)).status,503,path)
 assert.equal((await hit('/api/nostr/logout',{},env)).status,503)
})
