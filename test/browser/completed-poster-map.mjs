// Browser UI + real Worker and database migrations over a temporary loopback HTTPS server.
// PLAYWRIGHT_CORE, CHROMIUM_BIN, WEBKIT_BIN, MAP_ENGINES and MAP_SHOTS are optional.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {createServer} from 'node:https'
import {execFileSync} from 'node:child_process'
import {tmpdir} from 'node:os'
import fs from 'node:fs/promises'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {schnorr} from '@noble/curves/secp256k1.js'
import {bech32} from '@scure/base'
import jpeg from 'jpeg-js'
import worker from '../../src/worker.js'
import {activateWalletLimit,campaignCheckout,campaignCredit} from '../../src/campaign-pay.js'
import {Fake} from '../helpers/cashu.mjs'
import {dbFixture,exchange} from '../helpers/campaign-ledger.mjs'
import {testLeagueGuideReturn} from './league-guide-return.mjs'
import {checkOtherTestimonialRole,seedTestimonialReview,testTestimonialReview} from './testimonial-review-flow.mjs'

// The simulated mint supplies its own transport. Reject any accidental external Worker request.
globalThis.fetch=async()=>{throw new Error('Outbound network disabled in the map fixture')}
const pw=createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE||'playwright-core')
const assets=fileURLToPath(new URL('../../public/',import.meta.url))
const mime={js:'text/javascript',html:'text/html',css:'text/css',json:'application/json',svg:'image/svg+xml',png:'image/png'}
const makeKey=()=>schnorr.utils.randomSecretKey()
const keys={leo:makeKey(),poster:makeKey(),world:makeKey(),ordinary:makeKey()}
const npub=key=>bech32.encode('npub',bech32.toWords(schnorr.getPublicKey(key)))
function sign(e,key){
 const pubkey=Buffer.from(schnorr.getPublicKey(key)).toString('hex')
 const id=createHash('sha256').update(JSON.stringify([0,pubkey,e.created_at,e.kind,e.tags,e.content])).digest('hex')
 return {...e,pubkey,id,sig:Buffer.from(schnorr.sign(Buffer.from(id,'hex'),key)).toString('hex')}
}

async function fixture(){
 const mint=new Fake(),{db,d}=await dbFixture(mint)
 const env={DB:db,WALLET_KEY:'f3'.repeat(32),CAMPAIGN_ENABLED:'1',LIVE_PAYMENTS:'off',
  CARACAS_REVIEWER_NPUB:npub(keys.leo),CARACAS_ADDITIONAL_REVIEWER_NPUB:npub(keys.poster),WORLD_MAP_REVIEWER_NPUB:npub(keys.world)}
 const options={now:()=>mint.now,fetcher:exchange(mint.now),walletFactory:()=>mint}
 // Step D: campaign checkout needs payments on. Fund with payments on, then switch
 // them off again so the browser checks run against the same state as before.
 env.LIVE_PAYMENTS='on'
 await activateWalletLimit(env,options)
 await campaignCheckout(env,{...options,create:true})
 mint.quotes.get('q1').state='PAID'
 assert.equal((await campaignCheckout(env,options)).status,'funded')
 env.LIVE_PAYMENTS='off'
 const sample=jpeg.encode({width:2,height:2,data:Buffer.alloc(16,100)}).data
 const insert=d.prepare('INSERT INTO caracas_captures(id,worker,state,lat,lng,taken,uploaded,digest,ai_consent,jpeg) VALUES(?,?,?,?,?,1,1,?,1,?)')
 for(const [id,who,lat,lng,state] of [['11111111-1111-4111-8111-111111111111','a',10.48123,-66.91123,'approved'],['22222222-2222-4222-8222-222222222222','b',8.12123,-63.54123,'approved'],['33333333-3333-4333-8333-333333333333','a',10.23,-69.25,'review']]){
  insert.run(id,who,state,lat,lng,id,sample)
  if(state==='approved')campaignCredit(db,id).run()
  else d.prepare('UPDATE caracas_captures SET accuracy=20,tries=1,checked=?,reason=? WHERE id=?').run(Date.now(),'The poster looks mounted. Take a clearer photo of the words.',id)
 }
 // The test ledger requires reserved inputs for a settled reward, including a zero-fee one.
 d.exec("INSERT INTO wallet_payouts VALUES('local','a',1280,1280,2,0,NULL,'local','local','local','test','test',100,'new',1,1)")
 for(const amount of [1024,256])d.prepare("UPDATE wallet_proofs SET state='reserved',payout='local' WHERE y=(SELECT y FROM wallet_proofs WHERE amount=? AND state='unspent' LIMIT 1)").run(amount)
 d.exec("UPDATE wallet_payouts SET state='reserved' WHERE id='local';UPDATE wallet_payouts SET state='pending' WHERE id='local';UPDATE wallet_payouts SET state='paid',change=0 WHERE id='local'")
 // A worldwide completion unrelated to this campaign must never reach the scoped map.
 d.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) SELECT 'unrelated','b',id,reward,1,?,'unrelated' FROM missions WHERE id='place'").run(JSON.stringify({position:{lat:51.5,lng:-0.12}}))
 d.exec("UPDATE submissions SET state='accepted' WHERE id='unrelated'")
 await seedTestimonialReview(env,d,mint,options)
 // The ledger helper returns a sqlite run result. Production D1 wraps it in meta.
 env.DB={...db,prepare(sql){const q=db.prepare(sql)
  function wrap(query){return {...query,bind:(...v)=>wrap(query.bind(...v)),run:()=>({meta:query.run()})}}
  return wrap(q)
 }}
 return {env,d}
}

// An actual HTTPS response exercises the Worker’s HttpOnly, Secure, SameSite cookie in both engines.
async function serve(env){
 const dir=await fs.mkdtemp(path.join(tmpdir(),'ow-map-https-')),key=path.join(dir,'key.pem'),cert=path.join(dir,'cert.pem')
 let origin
 async function handle(req,res){
  const url=new URL(req.url,origin),p=url.pathname
  if(p.startsWith('/api/')){
   const chunks=[];for await(const b of req)chunks.push(b)
   const method=req.method
   if(method!=='GET')assert(['POST /api/session','POST /api/nostr/challenge','POST /api/nostr/login','POST /api/nostr/logout','POST /api/caracas/review','POST /api/impressions/review','POST /api/recovery/save','POST /api/recovery/restore'].includes(method+' '+p),'unexpected write '+method+' '+p)
   const response=await worker.fetch(new Request(url,{method,headers:{...req.headers,'x-ow-work-enabled':'yes'},body:chunks.length?Buffer.concat(chunks):undefined}),env)
   res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));return
  }
  const name=({'/':'market.html','/league':'index.html','/dashboard':'dashboard.html'})[p]??p.slice(1),file=path.resolve(assets,name)
  assert(file.startsWith(assets))
  if(p==='/favicon.ico'){res.writeHead(204);res.end();return}
  const body=await fs.readFile(file);res.writeHead(200,{'content-type':mime[path.extname(name).slice(1)]||'application/octet-stream'});res.end(body)
 }
 try{
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-keyout',key,'-out',cert],{stdio:'ignore'})
  const server=createServer({key:await fs.readFile(key),cert:await fs.readFile(cert)},(req,res)=>{handle(req,res).catch(e=>{res.writeHead(500);res.end(e.message)})})
  await new Promise((ok,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',ok)})
  origin='https://127.0.0.1:'+server.address().port
  return {origin,close:()=>{server.closeAllConnections();return new Promise(ok=>server.close(ok))}}
 }finally{await fs.rm(dir,{recursive:true,force:true})}
}

const mapUrl='/#poster-map',endpoint='/api/caracas/completed-map'
const profiles={webkit:{device:'iPhone 13',locale:'es-VE',label:'Mapa de afiches completados'},chromium:{device:'Pixel 7',locale:'en-US',label:'Completed poster map'}}
async function testRole(browser,engine,role,origin,{deep=false}={}){
 const {device,locale,label}=profiles[engine],ctx=await browser.newContext({...pw.devices[device],locale,ignoreHTTPSErrors:true,reducedMotion:'reduce',serviceWorkers:'block'})
 try{
  const seen=[],errors=[],signatures=[]
  await ctx.exposeBinding('fixtureSign',(_source,event)=>{signatures.push(event);return sign(event,keys[role])})
  await ctx.addInitScript(()=>{window.nostr={signEvent:e=>window.fixtureSign(e)}})
  await ctx.route('**/*',async r=>{
   if(new URL(r.request().url()).origin!==origin){errors.push('Unexpected external request');return r.abort()}
   return r.continue()
  })
  const page=await ctx.newPage();page.setDefaultTimeout(8000);page.on('pageerror',e=>errors.push(e.message))
  page.on('response',r=>{const p=new URL(r.url()).pathname;if(p.startsWith('/api/'))seen.push({p,status:r.status(),response:r})})
  const link=page.locator('a[href="/#poster-map"]'),worldLink=page.locator('.profile-links a[href="/dashboard"]'),jobs=page.locator('.profile-links a[href="/#admin"]')
  const atlas=page.locator('.campaign-atlas canvas#map')
  const profile=()=>page.goto(origin+'/league#you')
  const latestMap=()=>seen.filter(row=>row.p===endpoint).at(-1)
  const checkWidth=async()=>assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'page overflows the viewport')
  async function shot(name){
   if(process.env.MAP_SHOTS){await fs.mkdir(process.env.MAP_SHOTS,{recursive:true});await page.screenshot({path:path.join(process.env.MAP_SHOTS,engine+'-'+name+'.png'),animations:'disabled'})}
  }
  const waitMap=async(s)=>{const response=page.waitForResponse(r=>new URL(r.url()).pathname===endpoint&&s.includes(r.status()));await page.goto(origin+mapUrl);await response}
  if(deep){await waitMap([401]);assert.equal(await atlas.count(),0);await page.locator('main a[href*="#signin"]').click()}
  else{await profile();await page.getByRole('button',{name:/Nostr/i}).click()}
  await page.waitForURL(deep?'**/#poster-map':'**/league#you')
  if(deep){await atlas.waitFor();assert.equal(signatures.length,1);assert.equal(latestMap().status,200);assert.deepEqual(errors,[]);console.log(engine,role,'guest sign-in returns to map PASS');return}
  await page.locator('#earnings').waitFor()
  assert.equal(signatures.length,1,'normal profile sign-in must suffice')
  assert.equal(await worldLink.count(),role==='world'?1:0);assert.equal(await jobs.count(),role==='world'?1:0)
  const posterReviewer=role==='leo'||role==='poster'
  assert.equal(await link.count(),posterReviewer?1:0)
  assert.equal(await page.locator('.profile-links a[href="/#poster-dashboard"]').count(),posterReviewer?1:0)
  assert.equal(await page.locator('.profile-links a[href="/#testimonial-reviews"]').count(),role==='leo'?1:0)
  assert(!seen.some(r=>r.status>=500),'unexpected server error during sign-in')
  if(role!=='leo')await checkOtherTestimonialRole(ctx,page,origin)
  if(posterReviewer){
   assert.equal(await link.innerText(),label)
   const rect=await link.boundingBox();assert(rect&&rect.y>=0&&rect.y+rect.height<=page.viewportSize().height&&rect.height>=44,'map link should be visible at a finger-friendly size')
   await checkWidth();await shot(role+'-profile')
   await link.click();await page.waitForURL('**/#poster-map');await atlas.waitFor()
   const totals=page.locator('.campaign-atlas #totals dd')
   await totals.first().waitFor();assert.deepEqual((await totals.allTextContents()).slice(0,3),['2','1','1'])
   const region=page.locator('.campaign-atlas [data-view="venezuela"]'),fit=page.locator('.campaign-atlas [data-view="tasks"]')
   assert.equal(await region.getAttribute('aria-pressed'),'true');await fit.click();assert.equal(await fit.getAttribute('aria-pressed'),'true');await region.click()
   assert.equal(await page.locator('.campaign-atlas [data-view="world"],.campaign-atlas #sample').count(),0)
   assert.deepEqual((await latestMap().response.json()).posters.map(p=>[p.lat,p.lng,p.status]).sort(),[[10.5,-66.9,'paid'],[8.1,-63.5,'credited']].sort())
   assert(!seen.some(r=>r.p==='/api/task-map'||r.p==='/api/admin/jobs'||r.p==='/api/caracas/dashboard'))
   assert.equal(signatures.length,1,'opening the map must not prompt again')
   const bounds=await atlas.boundingBox();assert(bounds&&bounds.width>250&&bounds.height>200)
   await checkWidth();await shot(role+'-map')
   await page.locator('main a[href="/league#you"]').click();await link.waitFor()
   await page.locator('#language-switch').click()
   assert.equal(await link.innerText(),profiles[engine==='webkit'?'chromium':'webkit'].label)
  }else if(role==='ordinary'){
   await waitMap([403]);await page.locator('main a').first().waitFor()
   assert.equal(await atlas.count(),0);assert.equal('posters' in await latestMap().response.json(),false)
   await shot('ordinary-denied')
   await page.goto(origin+'/dashboard');await page.waitForFunction(()=>document.querySelector('#status')?.textContent.match(/does not have access|no tiene acceso/i))
   assert.equal(await page.locator('#totals dd').nth(1).innerText(),'0')
   await page.locator('#sign').click();await page.waitForURL('**/league?from=task-map#signin')
   await page.locator('main button').first().waitFor()
  }else{
   await worldLink.click();await page.locator('#sign[data-ready="1"]').waitFor();assert.equal(await page.locator('#totals dd').nth(1).innerText(),'3')
   await checkWidth()
   assert(seen.some(r=>r.p==='/api/task-map'&&r.status===200))
   await page.route('**/api/task-map',r=>r.fulfill({status:503,json:{error:'Temporary outage'}}))
   await page.locator('#sign').click();await page.locator('#sign[data-ready=retry]').waitFor()
   assert.equal(await page.locator('#totals dd').nth(1).innerText(),'0')
   await page.unroute('**/api/task-map');await page.locator('#sign').click();await page.locator('#sign[data-ready="1"]').waitFor()
   assert.equal(await page.locator('#totals dd').nth(1).innerText(),'3')
   await waitMap([403]);assert.equal('posters' in await latestMap().response.json(),false)
  }
  assert.deepEqual(errors,[])
  console.log(engine,role,deep?'deep link':'profile','PASS')
 }finally{await ctx.close()}
}

// A bookmark saved before profile sign-in existed must work on a fresh phone
// as well as a shared browser signed in to an unrelated account.
async function testReviewerBookmark(browser,engine,origin){
 const ctx=await browser.newContext({...pw.devices[profiles[engine].device],locale:profiles[engine].locale,ignoreHTTPSErrors:true})
 let role='ordinary',calls=0
 try{
  await ctx.exposeBinding('fixtureSign',(_src,e)=>{calls++;return sign(e,keys[role])})
  await ctx.addInitScript(()=>{window.nostr={signEvent:e=>window.fixtureSign(e)}})
  const page=await ctx.newPage();page.setDefaultTimeout(6000)
  await page.goto(origin+'/#leo-caracas')
  await page.waitForURL('**/league?from=poster-dashboard#signin')
  await page.waitForFunction(()=>document.querySelector('.profile-signer')?.nextElementSibling?.textContent?.length>0&&!document.querySelector('#view button')?.disabled)
  assert.equal(calls,1);assert.equal((await (await ctx.request.get(origin+'/api/caracas/dashboard')).status()),403)
  role='leo'
  await page.getByRole('button',{name:/Nostr/i}).click()
  await page.waitForURL('**/#poster-dashboard')
  assert.equal((await ctx.request.get(origin+'/api/caracas/dashboard')).status(),200)
  await page.goto(origin+'/#leo-caracas');await page.waitForURL('**/#poster-dashboard')
  assert.equal(calls,2,'no extra signature for a returning reviewer')
  await page.goto(origin+'/#leo-caracas/manage')
  await page.getByRole('link',{name:/Abrir panel de la campaña|Open campaign dashboard/i}).first().waitFor()
  console.log(engine,'old bookmark, wrong account retry and private sharing link PASS')
 }finally{await ctx.close()}
}

// Exercise the actual browser return path after a phone switches to the signer. Only
// the external Primal transport is substituted. The Worker verifies a real signature.
async function testReviewerInbox(browser,engine,origin,d){
 const ctx=await browser.newContext({...pw.devices[profiles[engine].device],locale:profiles[engine].locale,ignoreHTTPSErrors:true})
 const errors=[],signed=[]
 try{
  await ctx.exposeBinding('fixtureSign',(_source,e)=>{signed.push(e);return sign(e,keys.leo)})
  await ctx.route('**/*',async route=>{
   const url=new URL(route.request().url())
   if(url.origin!==origin){errors.push('Unexpected external request');return route.abort()}
   if(url.pathname==='/vendor/primal/primal.js'){
    return route.fulfill({contentType:'text/javascript',body:`export function connect(){return {uri:'nostrconnect://test?relay=wss%3A%2F%2Fexample.invalid',start:async()=>{await new Promise(resolve=>{window.releaseSigner=resolve});return {signEvent:e=>window.fixtureSign(e),close:async()=>{}}}}}`})
   }
   return route.continue()
  })
  const p=await ctx.newPage();p.setDefaultTimeout(8000);p.on('pageerror',e=>errors.push(e.message))
  await p.goto(origin+'/#poster-dashboard')
  await p.locator('main a[href*="from=poster-dashboard"]').click()
  await p.locator('a[href^="primalconnect:"]').waitFor()
  await p.waitForFunction(()=>!!window.releaseSigner)
  await p.evaluate(()=>window.releaseSigner())
  await p.waitForURL('**/#poster-dashboard')
  const list=p.locator('.cr-photo-list'),pending=p.locator('.cr-photo-tabs [data-filter="pending"]'),completed=p.locator('.cr-photo-tabs [data-filter="approved"]')
  await pending.waitFor();assert.equal(await pending.getAttribute('aria-pressed'),'true','pending submissions are the initial inbox')
  async function validPhotos(n){
   await p.waitForFunction(n=>document.querySelectorAll('.cr-photo-list img').length===n,n)
   await list.locator('img').first().scrollIntoViewIfNeeded()
   await p.waitForFunction(n=>document.querySelectorAll('.cr-photo-list img').length===n&&document.querySelector('.cr-photo-list img')?.naturalWidth>0,n)
   for(const src of await list.locator('img').evaluateAll(els=>els.map(el=>el.src))){
    const r=await ctx.request.get(src);assert.equal(r.status(),200);assert.match(r.headers()['cache-control'],/no-store/);assert.match(r.headers()['content-type'],/image\/jpeg/)
   }
   assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
  }
  await validPhotos(1)
  if(process.env.MAP_SHOTS)await p.screenshot({path:path.join(process.env.MAP_SHOTS,engine+'-leo-review-queue.png')})
  const approve=list.getByRole('button',{name:/Approve and credit|Aprobar y acreditar/i})
  const id='33333333-3333-4333-8333-333333333333'
  const balanceBefore=d.prepare("SELECT sats AS balance FROM wallet_available WHERE worker='a'").get().balance
  const unit=d.prepare('SELECT unit_sats FROM bundle_price').get().unit_sats
  const response=p.waitForResponse(r=>new URL(r.url()).pathname==='/api/caracas/review')
  await approve.click();assert.equal((await response).status(),200)
  await p.waitForFunction(()=>!document.querySelector('.cr-photo-list[data-filter="pending"] img'))
  assert.equal(d.prepare('SELECT approval_source FROM caracas_captures WHERE id=?').get(id).approval_source,'reviewer')
  assert.equal(d.prepare("SELECT COUNT(*) AS n FROM submissions WHERE id=? AND worker='a' AND state='accepted'").get('campaign:'+id).n,1)
  assert.equal(d.prepare("SELECT sats AS balance FROM wallet_available WHERE worker='a'").get().balance,balanceBefore+unit)
  // Repeat the same signed-in request after the response, as after a lost connection.
  const replay=await ctx.request.post(origin+'/api/caracas/review',{headers:{origin},data:{id,decision:'accept'}})
  assert.equal(replay.status(),200);assert.equal(d.prepare("SELECT sats AS balance FROM wallet_available WHERE worker='a'").get().balance,balanceBefore+unit)
  if(await completed.getAttribute('aria-pressed')!=='true')await completed.click()
  await validPhotos(3)
  console.log(engine,'one-tap inconclusive photo approval credits worker exactly once PASS')
  if(process.env.MAP_SHOTS)await p.screenshot({path:path.join(process.env.MAP_SHOTS,engine+'-leo-completed-photos.png')})
  await p.goto(origin+'/league#you')
  await p.locator('.profile-links a[href="/#poster-dashboard"]').click()
  await pending.waitFor()
  assert.equal(signed.length,1);assert.deepEqual(errors,[])
  console.log(engine,'reviewer signs once, sees pending and completed private photos, returns from You PASS')
 }finally{await ctx.close()}
}

async function testLocalAccounts(browser,engine,origin,d){
 const ctx=await browser.newContext({...pw.devices[profiles[engine].device],locale:'en-US',ignoreHTTPSErrors:true})
 try{
  const page=await ctx.newPage(),captured=[]
  page.setDefaultTimeout(10000)
  page.on('request',r=>{if(r.method()==='POST')captured.push(r.postData()||'')})
  await page.goto(origin+'/#home')
  assert.equal(await page.getByRole('link',{name:'Set up account',exact:true}).count(),0)
  await page.evaluate(()=>fetch('/api/session',{method:'POST'}))
  const token=(await ctx.cookies(origin)).find(c=>c.name==='ow_session').value
  const worker=d.prepare('SELECT id FROM workers WHERE token_hash=?').get(createHash('sha256').update(token).digest('hex')).id
  d.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) SELECT 'signup-legacy-fixture',?,id,reward,1,'{}','signup-legacy-fixture' FROM missions WHERE id='place'").run(worker)
  d.exec("UPDATE submissions SET state='accepted' WHERE id='signup-legacy-fixture'")
  await page.reload()
  await page.getByRole('link',{name:'Set up account',exact:true}).click()
  await page.getByRole('heading',{name:'Set up your account'}).waitFor()
  await page.getByRole('button',{name:'Create account',exact:true}).click()
  await page.getByRole('button',{name:'Save account backup'}).waitFor()
  const first=d.prepare('SELECT worker,pubkey FROM nostr_login WHERE worker=?').get(worker)
  assert.match(first.pubkey,/^[a-f0-9]{64}$/)
  await page.getByText('10 sats available',{exact:true}).waitFor()
  await page.getByRole('button',{name:'Scan invoice'}).waitFor()
  // Audit H1: the first personal sign-in enrolled this key. A sign-in older than five
  // minutes shows the confirm step instead of the withdraw form until the key signs again.
  assert.equal(d.prepare('SELECT payout_pubkey FROM workers WHERE id=?').get(worker).payout_pubkey,first.pubkey)
  d.prepare('UPDATE nostr_login SET until_ms=? WHERE worker=?').run(Date.now()+8*3600000-6*60000,worker)
  await page.reload()
  await page.getByRole('heading',{name:'Confirm your account to withdraw'}).waitFor()
  assert.equal(await page.getByRole('button',{name:'Scan invoice'}).count(),0)
  await page.getByRole('button',{name:'Confirm on this device',exact:true}).click()
  await page.getByRole('button',{name:'Scan invoice'}).waitFor()
  assert.equal(await page.getByRole('heading',{name:'Confirm your account to withdraw'}).count(),0)

  d.prepare('UPDATE nostr_login SET until_ms=0 WHERE worker=?').run(first.worker)
  await page.reload()
  await page.getByRole('button',{name:'Continue on this device'}).click()
  await page.getByRole('button',{name:'Save account backup'}).waitFor()
  assert.equal(d.prepare('SELECT pubkey FROM nostr_login WHERE worker=?').get(first.worker).pubkey,first.pubkey)
  assert(captured.some(body=>body.includes(first.pubkey)))
  assert(!captured.some(body=>body.includes('nsec1')||body.includes('ciphertext')))
  await page.getByRole('button',{name:'Save account backup'}).click()
  const [download]=await Promise.all([page.waitForEvent('download',{timeout:10000}),page.getByRole('link',{name:'Download private backup'}).click()])
  const buffer=await fs.readFile(await download.path())
  const backup=JSON.parse(buffer)
  assert.match(backup.secret,/^nsec1/)
  const restored=await browser.newContext({...pw.devices[profiles[engine].device],locale:'en-US',ignoreHTTPSErrors:true})
  try{
   const other=await restored.newPage()
   await other.goto(origin+'/league#you')
   await other.getByText('Recover my worker account',{exact:true}).click()
   await other.getByLabel('Open a private account backup').setInputFiles({name:'openwork-private-account.json',mimeType:'application/json',buffer})
   await other.getByLabel('Recovery code',{exact:true}).waitFor()
   await other.waitForFunction(()=>document.activeElement?.textContent==='Restore')
   await other.getByRole('button',{name:'Restore',exact:true}).click()
   // The restore spends the code and signs the recovered browser out until the signer signs again.
   await other.getByText('Account restored. Your recovery code is now used up. Sign in, then save a new recovery code or account backup.',{exact:true}).waitFor()
   assert.equal(d.prepare('SELECT recovery_hash FROM workers WHERE id=?').get(first.worker).recovery_hash,null)
   assert.deepEqual({...d.prepare('SELECT pubkey,nonce,until_ms FROM nostr_login WHERE worker=?').get(first.worker)},{pubkey:first.pubkey,nonce:null,until_ms:0})
   await other.reload()
   await other.getByRole('button',{name:'Continue on this device'}).click()
   await other.getByRole('button',{name:'Save account backup'}).waitFor()
   assert.equal(d.prepare('SELECT pubkey FROM nostr_login WHERE worker=?').get(first.worker).pubkey,first.pubkey)
   await other.getByText('10 sats available',{exact:true}).waitFor()
   const stale=other.getByText('Your old recovery code and backup file no longer work. Save a new one now.',{exact:true})
   await stale.waitFor()
   await other.getByRole('button',{name:'Save account backup'}).click()
   await other.getByRole('link',{name:'Download private backup'}).waitFor()
   assert.equal(await stale.count(),0)
   assert.notEqual(d.prepare('SELECT recovery_hash FROM workers WHERE id=?').get(first.worker).recovery_hash,null)
   await other.goto(origin+'/#home')
   await other.getByRole('button',{name:'Sign out',exact:true}).click()
   await other.locator('[data-account]').getByText('Sign in',{exact:true}).waitFor()
   assert.equal(await other.getByRole('button',{name:'Sign out',exact:true}).count(),0)
   assert.equal(await other.getByRole('link',{name:'Set up account',exact:true}).count(),0)
   await other.goto(origin+'/league#you')
   await other.getByRole('button',{name:'Continue on this device'}).click()
   await other.getByText('10 sats available',{exact:true}).waitFor()
   await other.getByRole('button',{name:'Sign out',exact:true}).click()
   await other.getByRole('button',{name:'Continue on this device'}).waitFor()
   assert.equal(await other.getByText('10 sats available',{exact:true}).count(),0)
  }finally{await restored.close()}
  // A legacy worker with only a typed recovery code and no key in this browser.
  const legacyOrigin=await browser.newContext({...pw.devices[profiles[engine].device],locale:'en-US',ignoreHTTPSErrors:true})
  const legacyRestored=await browser.newContext({...pw.devices[profiles[engine].device],locale:'en-US',ignoreHTTPSErrors:true})
  try{
   const old=await legacyOrigin.newPage();await old.goto(origin+'/#home')
   await old.evaluate(()=>fetch('/api/session',{method:'POST'}))
   const legacy=d.prepare('SELECT id FROM workers WHERE token_hash=?').get(createHash('sha256').update((await legacyOrigin.cookies(origin)).find(c=>c.name==='ow_session').value).digest('hex')).id
   d.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) SELECT 'recovery-legacy-fixture',?,id,reward,1,'{}','recovery-legacy-fixture' FROM missions WHERE id='place'").run(legacy)
   d.exec("UPDATE submissions SET state='accepted' WHERE id='recovery-legacy-fixture'")
   const code=await old.evaluate(()=>fetch('/api/recovery/save',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(r=>r.json()).then(r=>r.code))
   const p=await legacyRestored.newPage();p.setDefaultTimeout(10000)
   await p.goto(origin+'/league#you')
   await p.getByText('Recover my worker account',{exact:true}).click()
   await p.getByLabel('Recovery code',{exact:true}).fill(code)
   await p.getByRole('button',{name:'Restore',exact:true}).click()
   await p.getByText('Account restored. Your recovery code is now used up. Sign in, then save a new recovery code or account backup.',{exact:true}).waitFor()
   assert.equal(d.prepare('SELECT recovery_hash FROM workers WHERE id=?').get(legacy).recovery_hash,null)
   await p.getByRole('button',{name:'Create account',exact:true}).click()
   await p.getByText('10 sats available',{exact:true}).waitFor()
   // A legacy worker with no key on record enrolls with this first sign-in and can withdraw.
   await p.getByRole('button',{name:'Scan invoice'}).waitFor()
   assert.equal(d.prepare('SELECT payout_pubkey FROM workers WHERE id=?').get(legacy).payout_pubkey,d.prepare('SELECT pubkey FROM nostr_login WHERE worker=?').get(legacy).pubkey)
   const stale=p.getByText('Your old recovery code and backup file no longer work. Save a new one now.',{exact:true})
   await stale.waitFor()
   await p.getByRole('button',{name:'Save a recovery code',exact:true}).click()
   await p.getByText('Save this privately. It restores your earnings and replaces any previous code.',{exact:true}).waitFor()
   assert.equal(await stale.count(),0)
   assert.notEqual(d.prepare('SELECT recovery_hash FROM workers WHERE id=?').get(legacy).recovery_hash,null)
  }finally{await legacyOrigin.close();await legacyRestored.close()}
  console.log(engine+' legacy recovery code restore, new sign-in, earnings and new code prompt PASS')
  console.log(engine+' one-click Nostr creation, device sign-in, backup restoration, targeted earnings setup, earnings access and sign out from Home and You PASS')
 }finally{await ctx.close()}
}

for(const engine of (process.env.MAP_ENGINES||'webkit,chromium').split(',')){
 const {env,d}=await fixture(),server=await serve(env)
 try{
  const browser=await pw[engine].launch({headless:true,executablePath:process.env[engine.toUpperCase()+'_BIN']})
  try{
   if(process.argv.includes('--local-accounts')){await testLocalAccounts(browser,engine,server.origin,d);continue}
   if(process.argv.includes('--testimonials')){await testTestimonialReview({browser,engine,device:pw.devices[profiles[engine].device],locale:profiles[engine].locale,origin:server.origin,d,sign:event=>sign(event,keys.leo)});continue}
   for(const viaHeader of [false,true]){
    const device=viaHeader&&engine==='chromium'?'Desktop Chrome':profiles[engine].device
    await testLeagueGuideReturn({browser,device:pw.devices[device],origin:server.origin,sign:event=>sign(event,keys.ordinary),primal:engine==='webkit',viaHeader})
   }
   if(process.argv.includes('--guide-return'))continue
   for(const role of ['ordinary','world','leo','poster'])await testRole(browser,engine,role,server.origin);await testRole(browser,engine,'leo',server.origin,{deep:true});await testReviewerBookmark(browser,engine,server.origin);await testReviewerInbox(browser,engine,server.origin,d);await testTestimonialReview({browser,engine,device:pw.devices[profiles[engine].device],locale:profiles[engine].locale,origin:server.origin,d,sign:event=>sign(event,keys.leo)})}finally{await browser.close()}
 }finally{await server.close();d.close()}
}
