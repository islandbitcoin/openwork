// Local fixture. Does not create a session, invoice, GPS record or job on a remote service.
// While paid work is paused, a contributor reaches their own placements and takes a shared photo down.
const fs=require('node:fs'),http=require('node:http'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_CORE||'playwright-core');
const dir=path.join(__dirname,'../../public'),pid='22222222-2222-4222-8222-222222222222';
const server=http.createServer((req,res)=>{const n=new URL(req.url,'http://localhost').pathname,p=path.resolve(dir,'.'+(n==='/'?'/market.html':n));if(!p.startsWith(dir+'/')||!fs.existsSync(p)){res.statusCode=404;return res.end()}res.setHeader('content-type',p.endsWith('.js')?'text/javascript':p.endsWith('.html')?'text/html':p.endsWith('.css')?'text/css':p.endsWith('.png')?'image/png':'text/plain');res.end(fs.readFileSync(p))});
(async()=>{await new Promise(ok=>server.listen(0,'127.0.0.1',ok));try{for(const [name,engine] of Object.entries({chromium,webkit})){
 const b=await engine.launch({headless:true,executablePath:process.env[name.toUpperCase()+'_BIN']});try{
 const ctx=await b.newContext({locale:'es-VE',viewport:{width:375,height:667},isMobile:true});const page=await ctx.newPage(),origin='http://127.0.0.1:'+server.address().port;
 let shared=1,hidden=0;const errors=[],net=[],calls=[]
 page.on('pageerror',e=>errors.push(e.stack||e.message));page.on('request',r=>{if(new URL(r.url()).origin!==origin)net.push(r.url())});
 await page.route('**/api/**',async r=>{const p=new URL(r.request().url()).pathname,body=r.request().method()==='POST'?r.request().postDataJSON():null;calls.push(p);let result={}
  if(p==='/api/caracas')result={acceptingWork:false,state:'published',owner:false,reviewer:false,claimed:true,city:'venezuela',areas:[],count:250,fundedCount:50,placementsRemaining:40,approved:10,myPlacementsUsed:1,perWorkerLimit:5,unitSats:2000,mine:[{id:pid,status:'approved',reason:'',gallery_ok:shared,featured:shared,retryState:null,earnedSats:2000}],reviews:[]}
  else if(p==='/api/caracas/hide-photo'){assert.deepEqual(body,{id:pid});shared=0;hidden++;result={ok:true}}
  else if(p==='/api/market')result={paidOpen:false,tasks:[],mine:[],assigned:[]}
  else if(p.startsWith('/api/caracas/')&&r.request().method()==='POST')throw Error('Paused fixture must not call '+p)
  await r.fulfill({json:result})});
 await page.goto(origin+'/#tasks');await page.getByRole('heading',{name:'Tus colocaciones de afiches'}).waitFor()
 assert.equal(await page.getByRole('heading',{name:'Coloca un afiche por la libertad de los presos políticos'}).count(),0)
 await page.getByRole('link',{name:'Ver mis colocaciones'}).click()
 const withdraw=page.getByRole('button',{name:'Retirar permiso para mostrar la foto'});await withdraw.waitFor()
 for(const label of ['Aceptar trabajo','Abrir cámara'])assert.equal(await page.getByRole('button',{name:label}).count(),0)
 await withdraw.click();await page.waitForFunction(()=>![...document.querySelectorAll('button')].some(b=>b.textContent==='Retirar permiso para mostrar la foto'))
 assert.equal(hidden,1);assert.ok(calls.includes('/api/session'));assert.deepEqual(errors,[]);assert.deepEqual(net,[]);await ctx.close();console.log('PASS',name,'paused contributor reaches their placements and withdraws photo consent')
 }finally{await b.close()}}
 }finally{server.closeAllConnections();server.close()}})().catch(e=>{console.error(e);process.exit(1)})
