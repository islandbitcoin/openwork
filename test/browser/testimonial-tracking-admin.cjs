// All requests are intercepted. No remote access, real submissions, accounts or funds.
const assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path')
const {chromium,webkit}=require(process.env.PLAYWRIGHT_CORE||'playwright-core')
const origin='http://127.0.0.1',root=path.resolve(__dirname,'../../public')
const fixture={
 windowDays:7,
 counts:{record_tapped:31,choose_tapped:20,picker_cancelled:7,video_selected:32,validation_failed:6,upload_started:16,upload_failed:15,received:2},
 failures:[
  ...['empty_file','too_large','unsupported_format','picker_denied','picker_error','form_unavailable','unknown'].map(reason=>({stage:'validation_failed',reason,count:2})),
  ...['session','network','timeout','aborted','invalid_response','rejected','reviewer','availability','no_spot','file_size','incomplete','unsupported_format','storage','save','file_read','edge_limit','expired','capacity','rate_limited','offline','part_size','new_code'].map(reason=>({stage:'upload_failed',reason,count:1}))
 ],
 pending:5
}
const latest=Date.UTC(2026,11,4,13,24)
fixture.diagnostics={idleMinutes:30,unconfirmed:{picker:2,selected:3,transfer:4},recent:[{stage:'upload_failed',reason:'file_read',at:latest,recovered:1,n:2},{stage:'validation_failed',reason:'picker_denied',at:latest-60000,recovered:0,n:1},{stage:'upload_failed',reason:'expired',at:latest-180000,recovered:0,n:1}]}
fixture.lastSeen=Object.fromEntries(Object.keys(fixture.counts).map((key,i)=>[key,latest+i*60000]))
const job={id:'first-impressions',title:'Task 2 · Record a video testimonial',kind:'testimonials',state:'open',participants:7,submitted:7,review:5,approved:2,rejected:0,fundedSlots:5,fundedSats:1000,creditedSats:0,withdrawnSats:0}
const overview={summary:{open:1,inProgress:0,toReview:5,completed:0,awaitingFunding:0,drafts:0,filteredCount:1,fundedSats:1000,creditedSats:0,withdrawnSats:0},jobs:[job],pageSize:20,earningsSetup:{total:106,signedIn:8,needsSetup:98,withdrew:3}}
const zero={...fixture,diagnostics:{idleMinutes:30,unconfirmed:{picker:0,selected:0,transfer:0},recent:[]},counts:Object.fromEntries(Object.keys(fixture.counts).map(key=>[key,0])),lastSeen:Object.fromEntries(Object.keys(fixture.counts).map(k=>[k,null])),failures:[],pending:0}

async function check(browser,width) {
 const ctx=await browser.newContext({locale:'en-US',timezoneId:'America/Caracas',viewport:{width,height:844},isMobile:width<500,serviceWorkers:'block'})
 try {
  const page=await ctx.newPage(),errors=[]
  let tracking=fixture,status=200
  page.setDefaultTimeout(7000)
  await page.addInitScript(()=>{
   window.browserSignerCalls=0
   window.nostr={signEvent:async()=>{window.browserSignerCalls++;throw new Error('Browser signer cancelled.')}}
  })
  page.on('pageerror',e=>errors.push(e.message))
  await ctx.route('**/*',async route=>{
   const req=route.request(),url=new URL(req.url()),p=url.pathname
   if(url.origin!==origin)throw Error('Unexpected origin '+url.origin)
   assert(['GET','POST'].includes(req.method()))
   if(p==='/api/nostr/status')return route.fulfill({json:{signedIn:status===200}})
   if(p==='/api/admin/jobs'){
    const id=url.searchParams.get('job')
    const response=id?{job:id===job.id?job:{...job,id,kind:'poster_job',title:'Another job'}}:overview
    return route.fulfill({status,json:status===200?{...response,testimonialTracking:tracking}:{error:status===401?'Sign in with Nostr to open the admin dashboard.':'This Nostr account does not have admin access.'}})
   }
   if(p==='/vendor/primal/primal.js')return route.fulfill({contentType:'text/javascript',body:`
    export function connect(){
     return {uri:'nostrconnect://test?relay=wss%3A%2F%2Fexample.invalid&secret=fixture',start:()=>new Promise(()=>{})};
    }
   `});
   if(p==='/api/session'||p==='/api/nostr/challenge')return route.fulfill({json:{}});
   const file=p==='/'?'market.html':p.slice(1)
   // Only serve the app shell and assets imported by this screen.
   assert.match(file,/^(?:[\w-]+\.(?:html|js|css)|vendor\/[\w/-]+\.(?:js|css))$/)
   return route.fulfill({body:await fs.readFile(path.join(root,file)),contentType:({'js':'text/javascript',html:'text/html',css:'text/css'})[file.split('.').pop()]})
  })
  const panel=page.getByRole('region',{name:'Testimonial activity'})
  await page.goto(origin+'/#admin')
  await panel.waitFor()
  const setup=page.getByRole('region',{name:'Worker account setup'})
  await setup.waitFor()
  assert.deepEqual(await setup.locator('dd').allTextContents(),['8','98','3'])
  assert.equal(await setup.getByText('106',{exact:true}).count(),1)

  assert.deepEqual(await panel.locator('.tracking-stages dd:not(.tracking-latest)').allTextContents(),Object.values(fixture.counts).map(String))
  assert.equal(await panel.locator('.tracking-queue dd').textContent(),'5')
  assert.equal(await panel.locator(':scope > .tracking-reasons dd').count(),fixture.failures.length)
  await page.getByRole('heading',{name:'Video upload health'}).waitFor()
  await page.getByRole('button',{name:'See upload activity'}).click()
  await panel.getByText('Video later received',{exact:true}).waitFor()
  assert.equal(await panel.getByText('Reason unavailable.',{exact:true}).count(),1)
  assert.equal(await panel.getByText('Unsupported video format.',{exact:true}).count(),2)
  const times=panel.locator('.rv-upload-incidents time')
  assert.deepEqual(await times.evaluateAll(nodes=>nodes.map(x=>Date.parse(x.dateTime))),fixture.diagnostics.recent.map(x=>x.at),'Most recent failure first')
  assert.equal(await panel.locator('.rv-upload-incidents b').textContent(),'×2')
  assert.equal(await page.evaluate(()=>document.activeElement?.id),'testimonial-tracking-title')
  const attention=page.locator('.rv-upload-attention')
  const copySelectors='h2,h3,p,dt:not(:has(span)),dt span,.rv-upload-incidents strong,.rv-upload-incidents small'
  const english=await panel.locator(copySelectors).allTextContents(),topCopy=await attention.locator('h2,dt,button').allTextContents()
  assert(english.some(s=>s.includes('whether the phone started recording')))
  assert(english.some(s=>s.includes('since tracking began')))
  for(const locale of ['es','en']){
   await page.locator('#language-switch').click()
   await page.getByRole('region',{name:locale==='es'?'Configuración de cuentas de trabajadores':'Worker account setup'}).waitFor()
   const current=page.getByRole('region',{name:locale==='es'?'Actividad de los testimonios':'Testimonial activity'})
   await current.waitFor()
   const labels=await current.locator(copySelectors).allTextContents()
   const top=await attention.locator('h2,dt,button').allTextContents();assert.equal(top.length,topCopy.length)
   if(locale==='es')top.forEach((v,i)=>assert.notEqual(v,topCopy[i],v));else assert.deepEqual(top,topCopy)
   assert.equal(labels.length,english.length)
   if(locale==='es')labels.forEach((label,i)=>assert.notEqual(label,english[i],label))
   else assert.deepEqual(labels,english)
   const firstTime=current.locator('time').first()
   const expectedTime=await page.evaluate(([when,lang])=>new Intl.DateTimeFormat(lang,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'}).format(when),[latest,locale])
   assert.equal(await firstTime.textContent(),expectedTime)
   assert.equal(await firstTime.getAttribute('datetime'),new Date(latest).toISOString())
   assert.equal(await current.locator('time').count(),8+fixture.diagnostics.recent.length)
   const layout=await current.evaluate(el=>({
    wide:document.documentElement.scrollWidth>innerWidth,
    clipped:[el,...el.querySelectorAll('h2,h3,dt,dd,p,li,li strong,li small,time')].some(node=>node.scrollWidth>node.clientWidth+1),
    cols:getComputedStyle(el.querySelector('.tracking-stages')).gridTemplateColumns.split(' ').length
   }))
   assert.deepEqual(layout,{wide:false,clipped:false,cols:width<570?1:2})
  }
  await page.getByRole('link',{name:job.title,exact:true}).click()
  await page.getByRole('link',{name:'← All jobs'}).waitFor()
  await panel.waitFor()
  await page.getByRole('link',{name:'← All jobs'}).click()
  await page.getByRole('button',{name:'Refresh',exact:true}).waitFor()
  tracking=zero
  await page.getByRole('button',{name:'Refresh',exact:true}).click()
  await panel.getByText('No failures were reported in this period.').waitFor()
  assert.deepEqual(await panel.locator('dd').allTextContents(),Array(12).fill('0'))
  assert.equal(await panel.locator('time').count(),0)
  tracking=null
  await page.getByRole('button',{name:'Refresh',exact:true}).click()
  await panel.getByText('Tracking is temporarily unavailable. Refresh the page to try again.').waitFor()
  assert.equal(await panel.locator('dd').count(),0)
  tracking=fixture
  await page.goto(origin+'/#admin/another-job')
  await page.getByRole('heading',{name:'Another job'}).waitFor()
  assert.equal(await panel.count(),0)
  for(status of [401,403]){
   await page.goto(origin+'/#admin')
   await page.reload()
   await page.getByRole('button',{name:'Sign in with Nostr'}).waitFor()
   assert.equal(await panel.count(),0)
   assert.equal(await page.getByRole('region',{name:'Worker account setup'}).count(),0)
   assert.equal(await page.getByText('Videos awaiting review now',{exact:true}).count(),0)
  }
  await page.getByRole('button',{name:'Use browser signer'}).click()
  await page.getByText('Sign-in failed or expired. Try again.').waitFor()
  assert.equal(await page.evaluate(()=>window.browserSignerCalls),1)
  await page.getByRole('button',{name:'Sign in with Nostr',exact:true}).click()
  const qr=page.getByRole('img',{name:'Nostr sign-in QR code'})
  await qr.waitFor()
  assert((await page.getByRole('link',{name:'Open Primal',exact:true}).getAttribute('href')).startsWith('primalconnect:'))
  assert((await page.getByRole('link',{name:'Open another signer',exact:true}).getAttribute('href')).startsWith('nostrconnect:'))
  await page.waitForFunction(()=>{
   const canvas=document.querySelector('.rv-signer canvas')
   const pixels=canvas?.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data
   return !!pixels&&pixels.some((channel,index)=>index%4===3&&channel===255)
  })
  assert.equal(await page.evaluate(()=>window.browserSignerCalls),1)
  assert.deepEqual(errors,[])
 } finally {await ctx.close()}
}
;(async()=>{
 for(const [name,engine] of Object.entries({chromium,webkit})){
  const browser=await engine.launch({executablePath:process.env[name.toUpperCase()+'_BIN']})
  try{for(const width of [320,1280]){await check(browser,width);console.log(name,width,'passed')}}finally{await browser.close()}
 }
})().catch(e=>{console.error(e);process.exitCode=1})
