import {privateVenuePhoto} from './private-venue.js'
import {publishPosterThumbnail} from './poster-gallery.js'
import {reviewerLogin,signedKey,campaignReviewer,additionalPosterReviewer} from './reviewer.js'
import {roomWork,roomStatus,roomFunding} from './room.js'
import {campaignDashboard,manualReviewable} from './caracas-admin.js'
import {demoFundingState,demoCheckout,demoCredit} from './demo-pay.js'
import {posterConfig,readPosterCapture,verifyPosterCapture} from './posters.js'
import {locationResult} from '../public/venue.js'
import {insideVenezuela} from '../public/poster-geo.js'
import {campaignCheckout,fundingState,campaignCredit} from './campaign-pay.js'
import {judgePoster} from './poster-vision.js'
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const holdMs=15*60*1000
const day=86400000
// Retention periods. The owner reviews these at the product gate.
// A campaign photo goes 30 days after upload once the capture is approved or rejected.
// Approved coordinates are kept while the campaign is open and for a grace period after
// it reaches its goal, because the duplicate-spot check measures new photos against them.
export const CAMPAIGN_CAPTURE_RETENTION_MS=30*day
// After the campaign reaches its poster goal, approved coordinates stay this long.
// A top-up inside this window reopens the campaign with its spacing references
// intact, so the duplicate-spot check still works (audit: paid campaign placement checks).
export const CAMPAIGN_CLOSED_GPS_GRACE_MS=14*day
// Ceiling for approved coordinates, whatever state the campaign is in: they go
// this long after upload even if the campaign never reaches its goal, so a stalled
// or abandoned campaign does not keep exact locations indefinitely (owner choice,
// 2026-12-05). The coarse map cell is kept.
export const CAMPAIGN_APPROVED_GPS_CEILING_MS=180*day
const activePlacements="(SELECT count(*) FROM caracas_captures WHERE state!='rejected')"
function stmt(db,q,...v){const s=db.prepare(q);return v.length?s.bind(...v):s}
const list=async(db,q,...v)=>(await stmt(db,q,...v).all()).results
const job=db=>stmt(db,'SELECT * FROM caracas_job WHERE id=1').first()
const one=(db,q,...v)=>stmt(db,q,...v).first()
const autoApprove=env=>env.CARACAS_AUTO_APPROVE==='1'&&env.CAMPAIGN_ENABLED==='1'&&env.LIVE_PAYMENTS==='on'
function approvePlacement(db,id,source,credit=campaignCredit,reviewerId=null){
 return db.batch([
  source==='reviewer'
   ?stmt(db,`UPDATE caracas_captures SET state='approved',approval_source=? WHERE id=? AND worker!=? AND ${manualReviewable}`,source,id,reviewerId)
   :stmt(db,"UPDATE caracas_captures SET state='approved',approval_source=? WHERE id=? AND state='pass'",source,id),
  credit(db,id)
 ])
}
async function autoCredit(db,id,credit){
 try{await approvePlacement(db,id,'automatic',credit)}
 catch{console.warn('Campaign poster credit deferred.')}
}
async function inspect(env,id,judge=judgePoster,credit=campaignCredit){
 const d=env.DB,now=Date.now()
 const lock=await stmt(d,"UPDATE caracas_captures SET state='checking',checked=?,tries=tries+1 WHERE id=? AND tries<3 AND (state='review' OR (state='checking' AND checked<=?)) RETURNING jpeg,tries",now,id,now-120000).first()
 if(!lock)return
 let result;try{result=await judge(env,new Uint8Array(lock.jpeg))}catch{}
 let state=result?.status==='pass'?'pass':result?.status==='reject'?'rejected':'review'
 let reason=String(result?.reason||'La verificación no fue concluyente.').slice(0,250)
 // The duplicate-spot check skips an approved capture whose coordinates were
 // purged, so it could not see that spot. A photo that would pass automatically
 // goes to manual review instead (owner choice, 2026-12-05).
 if(state==='pass'&&await one(d,"SELECT 1 FROM caracas_captures WHERE state='approved' AND (lat IS NULL OR lng IS NULL) LIMIT 1")){
  state='review';reason='No se pudo comprobar la distancia con afiches aprobados anteriores. Requiere revisión manual.'
 }
 const updated=await stmt(d,"UPDATE caracas_captures SET state=?,reason=?,model=?,jpeg=CASE WHEN ?='rejected' THEN NULL ELSE jpeg END,lat=CASE WHEN ?='rejected' THEN NULL ELSE lat END,lng=CASE WHEN ?='rejected' THEN NULL ELSE lng END WHERE id=? AND state='checking' AND tries=?",state,reason,String(result?.model||'').slice(0,120),state,state,state,id,lock.tries).run()
 if(state==='pass'&&updated.meta.changes&&autoApprove(env))await autoCredit(d,id,credit)
}
function checkVenue(position,takenAt,now,pin,fail,photo=false){
 const status=locationResult({position,takenAt},now,pin)
 if(status==='inside')return
 if(status==='no_venue')fail(503,'La sede de demostración no está configurada.')
 const message={
  capture_time:photo?'No se pudo verificar la hora. Comprueba la hora del teléfono y vuelve a tomar la foto.':'No se pudo verificar la hora de la ubicación. Comprueba la hora del teléfono y vuelve a intentarlo.',
  poor_fix:'El GPS no tiene suficiente precisión. Activa Ubicación precisa e inténtalo de nuevo.',
  boundary:'El margen de precisión del GPS cruza el límite de la sede. Activa Ubicación precisa y vuelve a comprobar desde la sede.',
  outside:'El punto GPS está fuera de la sede del hackatón. Para registrar un afiche en Venezuela, vuelve al trabajo de afiches.'
 }
 fail(422,message[status])
}
export async function caracas(req,env,c,svc={}){
 const db=env.DB,{id,fail,json,body,hash}=c,funds=svc.fundingState||fundingState,checkout=svc.checkout||campaignCheckout,credit=svc.credit||campaignCredit
 const [op='',pid]=new URL(req.url).pathname.slice('/api/caracas'.length).replace(/^\//,'').split('/'),post=req.method==='POST'
 const now=Date.now(),row=await job(db),owner=!!id&&row.owner===id,rule=JSON.parse(row.rule)
 const npub=env.CARACAS_REVIEWER_NPUB, activeKey=npub?await signedKey(env,id):null
 const primary=npub?await campaignReviewer(env,id,activeKey):false
 const reviewer=npub?(primary||await additionalPosterReviewer(env,id,activeKey)):owner
 const member=id?await one(db,'SELECT joined FROM caracas_members WHERE worker=?',id):null
 const readfund=()=>funds(env)
 const capacity=f=>f.status==='funded'&&Number.isSafeInteger(f.totalSats)&&Number.isSafeInteger(f.unitSats)&&f.unitSats>0?Math.min(row.poster_goal,Math.floor(f.totalSats/f.unitSats)):0
 const tester=()=>one(db,"SELECT (SELECT count(*) FROM tester_credits) AS used, EXISTS(SELECT 1 FROM tester_deposit WHERE state='funded') AS funded FROM tester_price WHERE id=1")
 async function summary(){
  const f=await readfund(),{approved,filled,used,participantCount}=await one(db,`SELECT
   (SELECT count(*) FROM caracas_captures WHERE state='approved') AS approved,
   ${activePlacements} AS filled,
   (SELECT count(*) FROM caracas_captures WHERE worker=? AND state!='rejected') AS used,
   (SELECT count(*) FROM caracas_members) AS participantCount`,id??null)
  const entries=async(ownerView)=>{
   const controls=ownerView?`,(worker!=? AND ? AND ${manualReviewable}) AS canApprove`:''
   const rows=await list(db,`SELECT id,state AS status,reason,tries,checked,gallery_ok,EXISTS(SELECT 1 FROM poster_gallery g WHERE g.capture=caracas_captures.id) AS featured${controls} FROM caracas_captures `+(ownerView?"WHERE state IN ('review','pass','checking','approved')":"WHERE worker=?")+" ORDER BY uploaded DESC LIMIT 180",...(ownerView?[id,Number(capacity(f)>approved)]:[id]))
   return rows.map(({tries,checked,...r})=>{
    // A running check holds its lock for two minutes. An inconclusive result can be retried after 15 seconds.
    let retryState=null
    if(r.status==='checking'&&checked>now-120000)retryState='wait'
    else if(r.status==='checking'||r.status==='review')retryState=tries>=3?'exhausted':checked>now-15000?'wait':'ready'
    return {...r,...(ownerView?{canApprove:Boolean(r.canApprove)}:{}),retryState,earnedSats:r.status==='approved'?f.unitSats:0}
   })
  }
  const venueOpen=f.status==='funded'&&!await one(db,'SELECT 1 FROM demo_credit LIMIT 1')
  const lease=venueOpen?await one(db,'SELECT worker,created FROM caracas_demo_seat WHERE id=1 AND created>?',now-holdMs):null
  const t=await tester();return {acceptingWork:env.CAMPAIGN_ENABLED==='1'&&req.headers.get('x-ow-work-enabled')==='yes',...(t?{privateTestsRemaining:t.funded?10-t.used:0}:{}),venueOpen:venueOpen&&(!lease||lease.worker===id),myVenueHoldUntil:lease&&lease.worker===id?lease.created+holdMs:null,perWorkerLimit:5,myPlacementsUsed:used,fundedCount:capacity(f),placementsRemaining:Math.max(0,capacity(f)-filled),autoApprove:autoApprove(env),participantCount,state:approved>=row.poster_goal?'completed':f.status==='funded'?(approved>=capacity(f)?'awaiting_funding':'published'):f.totalSats?'checkout':'draft',title:'Coloca un afiche por la libertad de los presos políticos',requester:'Leo L.',count:row.poster_goal,approved,rewardUsd:1,owner,reviewer,nostrReview:!!npub,claimed:!!member,city:rule.city||null,areas:rule.areas,unitSats:f.unitSats||null,totalSats:f.totalSats||null,mine:member?await entries(false):[],reviews:reviewer?await entries(true):[]}
 }
 if(op==='gallery'&&req.method==='GET'){
  if(pid){if(!uuid.test(pid))fail(404,'Not found.');const r=await one(db,"SELECT g.thumb FROM poster_gallery g JOIN caracas_captures c ON c.id=g.capture WHERE g.public_id=? AND c.gallery_ok=1 AND c.state='approved' AND c.jpeg IS NOT NULL AND c.checked>=?",pid,now-14*day);if(!r)fail(404,'Not found.');return new Response(new Uint8Array(r.thumb),{headers:{'content-type':'image/png','cache-control':'no-store','x-content-type-options':'nosniff'}})}
  const count=await one(db,"SELECT count(*) n FROM caracas_captures WHERE state='approved'")
  return json({approved:count.n,photos:(await list(db,"SELECT g.public_id FROM poster_gallery g JOIN caracas_captures c ON c.id=g.capture WHERE c.gallery_ok=1 AND c.state='approved' AND c.jpeg IS NOT NULL AND c.checked>=? ORDER BY c.uploaded DESC,g.public_id",now-14*day)).map(r=>r.public_id)})
 }
 if(op==='room'&&req.method==='GET'){
  const [room,venue]=await Promise.all([roomStatus(db,id),tester()])
  return json({...room,venueRewardsAvailable:venue?.funded?Math.max(0,10-venue.used):0})
 }
 if(op==='dashboard'&&req.method==='GET'){
  if(!reviewer)fail(npub&&!activeKey?401:403,'Sign in as the campaign reviewer to open this dashboard.')
  const f=await readfund()
  return json(await campaignDashboard(db,new URL(req.url).searchParams,{
   funded:capacity(f),goal:row.poster_goal,unitSats:f.unitSats,
   autoApprove:autoApprove(env),canFundRoom:owner,canReviewTestimonials:primary
  },fail,id))
 }
 if(!op&&req.method==='GET')return json(await summary())
 if(op==='proof'&&req.method==='GET'){
  if(!id||!uuid.test(pid||''))fail(404,'Not found.')
  const entry=await one(db,'SELECT jpeg FROM caracas_captures WHERE id=? AND (worker=? OR ?=1)',pid,id,Number(reviewer))
  if(!entry?.jpeg)fail(404,'Not found.')
  return new Response(new Uint8Array(entry.jpeg),{headers:{'content-type':'image/jpeg','cache-control':'private,no-store','x-content-type-options':'nosniff','content-security-policy':"sandbox; default-src 'none'",'referrer-policy':'no-referrer'}})
 }
 if(op==='demo-status'&&req.method==='GET'){
  const funds=await (svc.demoFunds||demoFundingState)(env),seat=await one(db,'SELECT worker,created FROM caracas_demo_seat WHERE id=1'),winner=await one(db,'SELECT worker FROM caracas_demo_winner WHERE slot=1')
  const held=!!seat&&seat.created>now-holdMs,other=held&&seat.worker!==id
  return json({...funds,available:funds.status==='funded'&&!winner&&!other,claimedByOther:other,eligible:!!id&&held&&!other&&!winner,minePaid:!!id&&winner?.worker===id})
 }
 if(!post||!['feature','hide-photo','reviewer-login','reviewer-challenge','owner','areas','checkout','sync','claim','placement','review','retry','demo','demo-entry','demo-fund','demo-sync','venue-check','room-claim','room-photo','room-checkout','room-sync'].includes(op))fail(404,'Not found.')
 if(req.headers.get('origin')!==new URL(req.url).origin)fail(403,'Same origin required.')
 // Withdrawing consent never depends on funding, intake or the campaign switch.
 // A contributor can hide only their own photo; the campaign reviewer keeps a
 // moderation take-down for any entry.
 if(op==='hide-photo'){
  if(!id)fail(401,'Open a worker session first.')
  const {id:capture}=await body(req,550)
  if(!uuid.test(capture||''))fail(404,'No se encontró la entrega.')
  const r=await stmt(db,'UPDATE caracas_captures SET gallery_ok=0 WHERE id=? AND (worker=? OR ?=1)',capture,id,Number(reviewer)).run()
  if(!r.meta.changes)fail(404,'No se encontró la entrega.')
  return json({ok:true})
 }
 if(req.headers.get('x-ow-work-enabled')!=='yes')fail(503,'Paid work is paused.')
 if(op==='demo-fund'||op==='demo-sync'){
  const {key}=await body(req,300);if(typeof key!=='string'||!/^[0-9a-f]{64}$/.test(key)||await hash(key)!==env.DEMO_FUND_HASH)fail(403,'Invalid funding link.')
  if(op==='demo-fund')await stmt(db,'UPDATE caracas_job SET locked=1 WHERE id=1').run()
  return json(await (svc.demoCheckout||demoCheckout)(env,{create:op==='demo-fund'}))
 }
 // A fresh phone fix can identify the separate venue before anyone claims
 // it. The check needs no worker session, writes nothing and returns no pin.
 if(op==='venue-check'){
  const {position,takenAt}=await body(req,500),pin=await one(db,'SELECT lat,lng,radius FROM caracas_demo_venue WHERE id=1')
  return json({inside:locationResult({position,takenAt},now,pin)==='inside'})
 }
 if(!id)fail(401,'Open a worker session first.')
 if(op.startsWith('reviewer-'))return reviewerLogin({db,id,npub,op,req,now,fail,body,json,hash})
 if(op==='room-checkout'||op==='room-sync'){if(!owner)fail(403,'Requester only.');return json(await roomFunding(env,op==='room-checkout'))}
 if(op==='room-claim'||op==='room-photo')return json(await roomWork(env,id,op==='room-claim'?'claim':'photo',await body(req,op==='room-claim'?600:1410000)))
 if(op==='demo-entry')fail(410,'Usa el botón Aceptar trabajo en la página pública.')
 if(op==='owner'){
  if(npub)fail(403,'Use Nostr reviewer sign-in.')
  const {key}=await body(req,300)
  if(!owner){if(typeof key!=='string'||!/^[0-9a-f]{64}$/.test(key)||await hash(key)!==env.CARACAS_OWNER_HASH)fail(403,'Invalid private setup link.')
   const saved=await stmt(db,'UPDATE caracas_job SET owner=? WHERE id=1 AND (owner IS NULL OR owner=?)',id,id).run();if(!saved.meta.changes)fail(409,'This requester account has already been linked. Use the original browser or recovery code.')
  }return json({owner:true})
 }
 if(['areas','checkout','sync'].includes(op)&&!owner)fail(403,'Solo el solicitante.')
 if(op==='review'&&!reviewer)fail(403,'Reviewer sign-in required.')
 if(op==='areas'){
  const x=await body(req,2000),newRule=posterConfig({requester:'Leo L.',count:50,city:x.city||undefined,areas:x.areas},null,'/caracas-poster.png',fail)
  if(!newRule.city&&newRule.areas.some(a=>!insideVenezuela(a.lat,a.lng,a.radius)))fail(422,'Cada zona debe caber dentro del área de Venezuela.')
  if(!(await stmt(db,'UPDATE caracas_job SET rule=? WHERE id=1 AND locked=0',JSON.stringify(newRule)).run()).meta.changes)fail(409,'La zona ya está fijada para el pago.')
  return json({ok:true})
 }
 if(op==='checkout'||op==='sync'){
  if(op==='checkout')await stmt(db,'UPDATE caracas_job SET locked=1 WHERE id=1').run()
  const r=await checkout(env,{create:op==='checkout'});return json(r)
 }
 let input=null
 if(op==='demo'||op==='placement'){
  input=await body(req,1410000)
  if(op==='demo'){
   const pin=await one(db,'SELECT lat,lng,radius FROM caracas_demo_venue WHERE id=1')
   checkVenue(input,input.takenAt,now,pin,fail,true)
   if(await tester())return json({demo:true,...await privateVenuePhoto(env,id,input,fail,svc.judge)})
   if(input.aiConsent!==true)fail(400,'Confirma el envío de la foto para la revisión visual.')
   const {bytes,digest}=await readPosterCapture(input,fail,{confirmSite:false})
   const df=await (svc.demoFunds||demoFundingState)(env)
   if(df.status!=='funded')fail(409,'No hay una recompensa financiada en esta sede.')
   const prior=await one(db,'SELECT digest,worker FROM caracas_demo_winner WHERE slot=1')
   if(prior?.worker===id&&prior.digest===digest)return json({demo:true,rewardMode:'credited',status:'pass',reason:'Esta foto ya fue acreditada.',credited:true,replayed:true,earnedSats:df.unitSats})
   if(prior)fail(409,'La recompensa de esta sede ya fue acreditada.')
   if(!await stmt(db,'UPDATE caracas_demo_seat SET created=? WHERE id=1 AND worker=? AND created>? RETURNING id',now,id,now-holdMs).first())fail(409,'Vuelve a aceptar el trabajo para reservar la recompensa.')
   if(input.takenAt>now+30000)fail(422,'Comprueba la hora del teléfono y vuelve a tomar la foto.')
   const date=Math.floor(now/day),ip=req.headers.get('cf-connecting-ip')||'unknown'
   const keys=await Promise.all([id,'ip:'+ip,'total'].map(v=>hash((env.CARACAS_OWNER_HASH||'local')+'|demo|'+date+'|'+v)))
   for(const [i,k] of keys.entries()){
    const max=[16,80,160][i]
    if(!await stmt(db,'INSERT INTO caracas_demo_usage VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET used=used+1 WHERE used<? RETURNING used',k,(date+1)*day,max).first())fail(429,'Se alcanzó el límite de comprobaciones de prueba. Inténtalo mañana.')
   }
   const verdict=await (svc.judge||judgePoster)(env,bytes)
   let earned=false
   if(verdict.status==='pass'){
    const receipt=crypto.randomUUID()
    await db.batch([stmt(db,"INSERT OR IGNORE INTO caracas_demo_winner(id,slot,worker,digest,model,approved_at) SELECT ?,1,worker,?,?,? FROM caracas_demo_seat WHERE id=1 AND worker=?",receipt,digest,verdict.model||'vision',now,id),(svc.demoCredit||demoCredit)(db,receipt)])
    const w=await one(db,'SELECT worker,digest FROM caracas_demo_winner WHERE slot=1')
    earned=w?.worker===id&&w.digest===digest
    if(!earned)fail(409,'La recompensa de esta sede ya no está disponible.')
   }
   return json({demo:true,rewardMode:earned?'credited':'eligible',status:verdict.status,reason:verdict.reason,credited:earned,earnedSats:earned?df.unitSats:0})
  }
 }
 // A venue check never joins the poster campaign. Recheck shutter GPS on submission.
 if(op==='claim'){
  const x=await body(req,500)
  if(x?.venuePosition){
   const pin=await one(db,'SELECT lat,lng,radius FROM caracas_demo_venue WHERE id=1')
   checkVenue(x.venuePosition,x.takenAt,now,pin,fail)
   const t=await tester();if(t){if(!t.funded||t.used>=10)fail(409,'No funded venue rewards remain.');return json({venue:true,paid:true,privateTest:true})}
   const df=await (svc.demoFunds||demoFundingState)(env)
   if(df.status!=='funded')fail(409,'No hay una recompensa financiada en esta sede.')
   if(df.credited)fail(409,'La recompensa de esta sede ya fue acreditada.')
   const seat=await stmt(db,`INSERT INTO caracas_demo_seat(id,worker,created)
    SELECT 1,?,? WHERE NOT EXISTS (SELECT 1 FROM caracas_demo_winner)
    ON CONFLICT(id) DO UPDATE SET worker=excluded.worker,created=excluded.created
    WHERE caracas_demo_seat.worker=excluded.worker OR caracas_demo_seat.created<=?
    RETURNING id`,id,now,now-holdMs).first()
   if(!seat)fail(409,'La recompensa está reservada. Vuelve a consultar más tarde.')
   return json({venue:true,paid:true,holdUntil:now+holdMs})

  }
 }
 const f=await readfund();if(f.status!=='funded')fail(409,'Esta campaña aún no está financiada.')
 if(op==='claim'){
  if(owner||reviewer)fail(403,'El solicitante no puede realizar el trabajo.')
  if(member)return json({claimed:true})
  const joined=await stmt(db,`INSERT OR IGNORE INTO caracas_members(worker,joined)
   SELECT ?,? WHERE ${activePlacements}<?`,id,now,capacity(f)).run()
  if(!joined.meta.changes&&!await one(db,'SELECT 1 FROM caracas_members WHERE worker=?',id))fail(409,'Por ahora no hay más afiches financiados.')
  return json({claimed:true})
 }
 if(op==='placement'){
  if(!member||owner||reviewer)fail(403,'Primero acepta el trabajo.')
  const x=input;if(x.aiConsent!==true)fail(400,'Confirma el envío de la foto para su verificación visual.')
  const {bytes,digest}=await readPosterCapture(x,fail,{confirmSite:false})
  const repeat=await one(db,'SELECT id,worker,lat,lng,taken FROM caracas_captures WHERE digest=?',digest)
  if(repeat){if(repeat.worker===id&&repeat.taken===x.takenAt&&repeat.lat===x.lat&&repeat.lng===x.lng)return json({id:repeat.id,replayed:true});fail(409,'Esta foto ya fue enviada.')}
  const cid=crypto.randomUUID()
  for(let i=0;i<5;i++){
   const {revision}=await job(db),seen=await list(db,"SELECT lat,lng,accuracy FROM caracas_captures WHERE state!='rejected'")
   if((await one(db,"SELECT count(*) AS n FROM caracas_captures WHERE worker=? AND state!='rejected'",id)).n>=5)fail(409,'Ya enviaste 5 afiches. Si se rechaza una foto, puedes volver a intentarlo.')
   if(seen.length>=capacity(f))fail(409,'Por ahora no hay más afiches financiados.')
   verifyPosterCapture(rule,x,seen,{now,opens:member.joined,closes:Number.MAX_SAFE_INTEGER},fail)
   if(!insideVenezuela(x.lat,x.lng,x.accuracy))fail(422,'La ubicación no está dentro de Venezuela.')
   const changed=await stmt(db,`INSERT OR IGNORE INTO caracas_captures
    (id,worker,state,lat,lng,accuracy,taken,uploaded,jpeg,digest,ai_consent,gallery_ok)
    SELECT ?,?,'checking',?,?,?,?,?,?,?,1,?
    WHERE (SELECT revision FROM caracas_job WHERE id=1)=? AND ${activePlacements}<?
     AND (SELECT count(*) FROM caracas_captures WHERE uploaded>? AND worker=?)<70
     AND (SELECT count(*) FROM caracas_captures WHERE uploaded>?)<250`,
    cid,id,x.lat,x.lng,x.accuracy,x.takenAt,now,bytes.buffer,digest,Number(x.shareThumbnail===true),revision,capacity(f),now-day,id,now-day).run()
   if(changed.meta.changes){const check=inspect(env,cid,svc.judge,credit);if(c.wait)c.wait(check);else await check;return json({id:cid},201)}
  }fail(409,'Espera antes de volver a enviar. Revisa tus entregas.')
 }
 const x=await body(req,550);if(!uuid.test(x.id||''))fail(400,'Selecciona una entrega.')
 const entry=await one(db,'SELECT id,state,worker,tries,checked FROM caracas_captures WHERE id=?',x.id)
 if(!entry||(!reviewer&&entry.worker!==id))fail(404,'No se encontró la entrega.')
 if(op==='feature'){
  if(!reviewer||entry.worker===id)fail(403,'Reviewer required.')
  await publishPosterThumbnail(env,entry.id)
  if(!await one(db,'SELECT 1 FROM poster_gallery WHERE capture=?',entry.id))fail(409,'No shareable photo.')
  return json({ok:true})
 }
 if(op==='review'&&entry.worker===id)fail(403,'Cannot review your own work.')
 if(op==='retry'){
  if(entry.tries>=3||!['checking','review'].includes(entry.state))fail(409,'No se puede repetir esta verificación. Solicita una nueva toma.')
  if(entry.checked>now-15000)fail(429,'Espera unos segundos antes de reintentar.')
  await inspect(env,entry.id,svc.judge,credit);return json({ok:true})
 }
 if(x.decision==='reject'){
  const r=await stmt(db,"UPDATE caracas_captures SET state='rejected',reason='El solicitante pidió otra foto.',jpeg=NULL,lat=NULL,lng=NULL WHERE id=? AND state IN ('checking','review','pass')",entry.id).run()
  if(!r.meta.changes&&entry.state!=='rejected')fail(409,'Esa entrega ya está finalizada.');return json({ok:true})
 }
 if(x.decision!=='accept'||!['review','pass','approved'].includes(entry.state))fail(409,'Esta entrega no está lista para aprobar.')
 if(entry.state!=='approved'){
  try{await approvePlacement(db,entry.id,'reviewer',credit,id)}catch(e){
   if(/no funded placements remaining|unfunded/.test(String(e)+' '+String(e?.cause)))fail(409,'No hay recompensas financiadas disponibles.')
   throw e
  }
 }
 // A retry may have taken the inspection lock, or a concurrent decision may
 // have rejected the entry. Only acknowledge an actual worker earnings credit.
 const credited=await one(db,`SELECT 1 FROM campaign_credit k JOIN submissions s
  ON s.id='campaign:'||k.capture AND s.worker=k.worker AND s.state='accepted'
  WHERE k.capture=? AND k.worker=?`,entry.id,entry.worker)
 if(!credited)fail(409,'Esta entrega no está lista para aprobar. Actualiza el panel.')
 return json({ok:true})
}
// Runs on every scheduled tick, paused or not. The review deadline and automatic
// approval need the campaign to be open: while it is switched off nobody can review,
// so a pending entry must not be rejected unpaid and lose its evidence.
export async function cleanCaracas(env,now=Date.now()){
 const db=env.DB,cutoff=now-CAMPAIGN_CAPTURE_RETENTION_MS
 if(env.CAMPAIGN_ENABLED==='1')await stmt(db,"UPDATE caracas_captures SET state='rejected',reason='Plazo de revisión vencido.',jpeg=NULL,lat=NULL,lng=NULL WHERE state IN ('checking','review','pass') AND uploaded<?",now-14*day).run()
 if(env.CAMPAIGN_ENABLED==='1'&&autoApprove(env)){
  const ready=await list(db,"SELECT id FROM caracas_captures WHERE state='pass' ORDER BY uploaded,id LIMIT 24")
  for(const {id} of ready)await autoCredit(db,id)
 }
 await stmt(db,'DELETE FROM caracas_demo_usage WHERE until_ms<?',now).run()
 // The public gallery stops showing an approved photo 14 days after its check.
 await stmt(db,"UPDATE caracas_captures SET jpeg=NULL WHERE jpeg IS NOT NULL AND state='approved' AND checked<?",now-14*day).run()
 // Hard cap: no finished capture keeps its photo past the retention period.
 await stmt(db,"UPDATE caracas_captures SET jpeg=NULL WHERE jpeg IS NOT NULL AND state IN ('approved','rejected') AND uploaded<?",cutoff).run()
 // Precise GPS of a finished capture goes at the same cutoff. While the campaign
 // is still open, approved coordinates stay: they are the reference points for the
 // duplicate-spot check. Once the approved count reaches the goal they stay for
 // CAMPAIGN_CLOSED_GPS_GRACE_MS more, then go. The coarse map cell is kept.
 // The schema records no "goal reached" time, so the anchor is the latest approval:
 // the credit time, or the check time for an approval without a credit row.
 // Independently, no approved coordinates outlive CAMPAIGN_APPROVED_GPS_CEILING_MS.
 const closed=`(SELECT count(*) FROM caracas_captures WHERE state='approved')>=(SELECT poster_goal FROM caracas_job WHERE id=1)
  AND (SELECT max(coalesce(k.at,c.checked)) FROM caracas_captures c LEFT JOIN campaign_credit k ON k.capture=c.id WHERE c.state='approved')<?`
 await stmt(db,`UPDATE caracas_captures SET lat=NULL,lng=NULL WHERE (lat IS NOT NULL OR lng IS NOT NULL)
  AND ((state='rejected' AND uploaded<?) OR (state='approved' AND ${closed}) OR (state='approved' AND uploaded<?))`,cutoff,now-CAMPAIGN_CLOSED_GPS_GRACE_MS,now-CAMPAIGN_APPROVED_GPS_CEILING_MS).run()
 // Thumbnail bytes go as soon as the contributor withdraws consent or the photo
 // passes its cutoff. A trigger already does this on update; this sweep catches
 // any row left behind.
 await stmt(db,`DELETE FROM poster_gallery WHERE capture IN (SELECT id FROM caracas_captures
  WHERE gallery_ok=0 OR jpeg IS NULL OR state!='approved' OR uploaded<?)`,cutoff).run()
}
