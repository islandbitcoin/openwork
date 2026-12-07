import {planner} from './planner-api.js'
import {testerFunding,privateVenue} from './private-venue.js'
import {pruneImpressionUploads} from './impression-chunks.js'
import {impressionEvent,pruneImpressionEvents} from './impression-tracking.js'
import {impressions,syncImpressions} from './impressions.js'
import {roomFunding,completedPosterMap} from './room.js'
import {jobVideo} from './job-video.js'
import {caracas,cleanCaracas} from './caracas.js'
import {syncPosterGallery} from './poster-gallery.js'
import {activateWalletLimit,campaignCheckout,finalPosterFunding,expandTo250} from './campaign-pay.js'
import {market,syncMarketplace} from './market.js'
import {payoutsReady,requirePayouts,hasRecentPayoutSignIn,enrolledKeySignedIn,settleKeyChanges,PAYOUT_KEY_REQUIRED} from './payout-access.js'
import {keyChangeChallenge,changeKey,keepKey,keyChangeStatus,sessionReplaced,stopKeyChange,proveEnrolledKey,proveWithdrawal,shortNpub} from './payout-key.js'
import {locationResult,placeReview} from './place-review.js'
import {forge} from './forge.js'
import {funding} from './funding.js'
import {league} from './league.js'
import {reviewerKey,reviewerLogin,signedKey,campaignReviewer,additionalPosterReviewer} from './reviewer.js'
import {taskMap} from './task-map.js'
import {jobAdmin,removeMarketJob} from './job-admin.js'
const json=(o,status=200,headers={})=>new Response(JSON.stringify(o),{status,headers:{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff',...headers}});
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const hash=async x=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',typeof x==='string'?new TextEncoder().encode(x):x)),v=>v.toString(16).padStart(2,'0')).join('');
// Lifetime of the ow_session cookie, in seconds: 400 days, the longest Max-Age browsers accept.
// The cookie is a worker's only credential unless they saved a recovery code, so every new,
// restored and renewed cookie uses this one value, and /api/nostr/status renews it on each visit.
const SESSION_MAX_AGE=400*24*60*60;
const sessionCookie=(token,secure=true)=>'ow_session='+token+'; HttpOnly; '+(secure?'Secure; ':'')+'SameSite=Strict; Path=/; Max-Age='+SESSION_MAX_AGE;
const loopbackPreview=(env,url)=>env.PLANNER_LOCAL==='1'&&url.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(url.hostname);
const sessionToken=req=>(req.headers.get('Cookie')||'').match(/(?:^|;\s*)ow_session=([a-f\d]{64})(?:;|$)/)?.[1];
async function user(req,db){const t=sessionToken(req);return t&&await db.prepare('SELECT id FROM workers WHERE token_hash=?').bind(await hash(t)).first('id')}
async function state(db,id){
 const rows=id?(await db.prepare('SELECT mission,state,count(*) AS n,sum(amount) AS amount FROM submissions WHERE worker=? GROUP BY mission,state').bind(id).all()).results:[];
 const count=m=>rows.find(x=>x.mission===m&&x.state==='accepted')?.n||0;
 const places=count('place'),books=count('book');const level=id?await db.prepare('SELECT level FROM worker_progress WHERE worker=?').bind(id).first('level'):1;
 const firstPlace=places?await db.prepare("SELECT id,amount FROM submissions WHERE worker=? AND mission='place' AND state='accepted' ORDER BY reviewed,stamp,id LIMIT 1").bind(id).first():null;
 const missions=(await db.prepare("SELECT id,level,title,brief,reward,budget>=reward AS funded FROM missions WHERE id IN ('place','book','nuance') ORDER BY level,id").all()).results;
 const area=await db.prepare('SELECT venue,lat,lng,radius,footprint FROM place_policy WHERE id=1').first();
 const venue=area&&!area.footprint?{venue:area.venue,radius:area.radius}:area;
 return {missions,venue,level,firstPlace,places,books,earned:rows.filter(x=>x.state==='accepted').reduce((n,x)=>n+x.amount,0),pending:rows.filter(x=>x.state==='pending').reduce((n,x)=>n+x.n,0),history:id?(await db.prepare('SELECT s.mission,s.state,s.amount,s.stamp,r.reason AS reviewReason FROM submissions s LEFT JOIN place_reviews r ON r.submission=s.id WHERE s.worker=? ORDER BY s.stamp DESC LIMIT 25').bind(id).all()).results:[]}
}
async function body(req,limit){
 if(!req.headers.get('content-type')?.startsWith('application/json'))fail(415,'Use JSON.');
 const r=req.body?.getReader();if(!r)fail(400,'Missing body.');let chunks=[],n=0;while(true){const {done,value}=await r.read();if(done)break;n+=value.byteLength;if(n>limit){await r.cancel();fail(413,'Image too large.')}chunks.push(value)}
 const a=new Uint8Array(n);let pos=0;for(const c of chunks){a.set(c,pos);pos+=c.length}try{const v=JSON.parse(new TextDecoder().decode(a));if(v&&typeof v==='object'&&!Array.isArray(v))return v}catch{}fail(400,'Invalid request.')
}
async function identity(env,id,includeCampaign=false){
 const key=await signedKey(env,id)
 const auth={signedIn:!!key,taskMap:!!key&&key===reviewerKey(env.WORLD_MAP_REVIEWER_NPUB)}
 if(includeCampaign){
  const enabled=env.CAMPAIGN_ENABLED==='1'
  auth.testimonialReview=enabled&&await campaignReviewer(env,id,key)
  auth.campaignMap=auth.testimonialReview||(enabled&&await additionalPosterReviewer(env,id,key))
 }
 return auth
}
// An organizer is separate from a browser's ordinary worker/wallet. The same
// verified key owns its planner drafts on another device and after a new login.
async function plannerRequester(env,id){
 const key=await signedKey(env,id)
 return key?'planner:'+await hash('openwork:organizer:v1:'+key):null
}
function photo(s){if(typeof s!=='string'||s.length>420000||s.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(s))fail(400,'Invalid photo.');const b=Uint8Array.from(atob(s),c=>c.charCodeAt(0));if(b.length<16||b[0]!==255||b[1]!==216||b[2]!==255||b.at(-2)!==255||b.at(-1)!==217)fail(400,'Use a JPEG photo.');return b}
export default {async scheduled(event,env,ctx){
 ctx.waitUntil(pruneImpressionUploads(env).catch(()=>console.warn('Testimonial storage cleanup deferred.')))
 if(new Date(event.scheduledTime).getUTCMinutes()===0)ctx.waitUntil(pruneImpressionEvents(env.DB).catch(()=>{}))
 ctx.waitUntil(syncMarketplace(env))
 // A key change that has waited its 14 days completes even if nobody visits.
 ctx.waitUntil(settleKeyChanges(env.DB).catch(e=>console.warn('Key change settlement deferred.',String(e?.message??e))))
 // Privacy cleanup runs during a pause too.
 ctx.waitUntil(cleanCaracas(env).catch(()=>console.warn('Poster retention cleanup deferred.')))
 if(env.CAMPAIGN_ENABLED==='1'){
  ctx.waitUntil(syncPosterGallery(env).catch(()=>console.warn('Poster gallery maintenance deferred.')))
  ctx.waitUntil(Promise.all([testerFunding(env),syncImpressions(env),campaignCheckout(env,{create:false}),roomFunding(env,false),finalPosterFunding(env),expandTo250(env)]).catch(()=>console.warn('Campaign maintenance deferred.')))
 }
},async fetch(req,env,ctx){
 const url=new URL(req.url),p=url.pathname,db=env.DB,method=req.method;
 try{
 if(/^\/replay(?:\/|\.html)?$/.test(p))return new Response(null,{status:302,headers:{location:'/market','cache-control':'no-store'}});
 if(p==='/caracas-brief.mp4')return jobVideo(req,env.ASSETS);
 if(!p.startsWith('/api/'))return env.ASSETS.fetch(req);
 if(method==='POST'&&req.headers.get('origin')!==url.origin)fail(403,'Same-origin request required.');
 if(env.PLANNER_LOCAL==='1'&&method==='POST'&&!p.startsWith('/api/planner/')&&p!=='/api/session')fail(403,'The private planner preview cannot start payments or publish work.');
 if(p.startsWith('/api/planner/')){const id=await user(req,db);return await planner(req,env,{id,requester:()=>plannerRequester(env,id),body,json,fail})}
 if(p==='/api/review/fund-final-posters'&&method==='POST'){
  if(env.CAMPAIGN_ENABLED!=='1'||!env.REVIEW_TOKEN||req.headers.get('authorization')!=='Bearer '+env.REVIEW_TOKEN)fail(403,'Private operation.')
  // H3: opening a NEW top-up invoice needs a working withdrawal route; an existing one still syncs.
  if(!await db.prepare('SELECT 1 FROM poster_topup').first())await requirePayouts(()=>payoutsReady(env),fail)
  return json(await finalPosterFunding(env,{create:true}))
 }
 if(p==='/api/review/activate-campaign-limit'&&method==='POST'){
  if(env.CAMPAIGN_ENABLED!=='1'||!env.REVIEW_TOKEN||req.headers.get('authorization')!=='Bearer '+env.REVIEW_TOKEN)fail(403,'Private operation.')
  try{return json(await activateWalletLimit(env))}catch(e){if(e.status)throw e;fail(503,'Activation failed: '+String(e.message).slice(0,180))}
 }
 if(p==='/api/admin/jobs'||p==='/api/admin/jobs/remove'||p==='/api/admin/key-changes/stop'){
  const removing=p!=='/api/admin/jobs'
  if(method!==(removing?'POST':'GET'))fail(405,'Unsupported request.')
  const admin=await user(req,db),auth=await identity(env,admin)
  if(!auth.signedIn)fail(401,'Sign in with Nostr to open the admin dashboard.')
  if(!auth.taskMap)fail(403,'This Nostr account does not have admin access.')
  // Legacy sign-ins for viewing the map cannot authorize a destructive action.
  const canRemove=(removing||url.searchParams.has('job'))&&!!await db.prepare('SELECT 1 FROM nostr_login WHERE worker=? AND pubkey=? AND until_ms>?').bind(admin,reviewerKey(env.WORLD_MAP_REVIEWER_NPUB),Date.now()).first()
  if(p==='/api/admin/key-changes/stop'){
   // A stop needs the admin key's own live personal grant, like a delete. It can
   // only stop a waiting request; nothing here completes or speeds one.
   if(!canRemove)fail(403,'Sign in with the admin Nostr account to stop a change.')
   return json(await stopKeyChange({db,id:(await body(req,256))?.id,admin,fail}))
  }
  if(removing){
   if(!canRemove)fail(403,'Sign in with the admin Nostr account to delete a task.')
   return json(await removeMarketJob(db,(await body(req,256))?.job,admin,fail))
  }
  const data=await jobAdmin(env,url.searchParams,fail)
  if(data.job)data.job.canRemove=canRemove&&['marketplace','poster_job'].includes(data.job.kind)&&!data.job.removed
  return json(data)
 }
 if(p==='/api/venue/approvals'){
  if(method!=='GET')fail(405,'Unsupported request.')
  // One snapshot of committed venue rewards. Polling never touches worker sessions or payment flows.
  const count=await db.prepare(`SELECT (SELECT count(*) FROM room_credits)
    + (SELECT count(*) FROM tester_credits) + (SELECT count(*) FROM demo_credit) AS n`).first('n')
  return json({count})
 }
 if(p==='/api/caracas/completed-map'){
  if(env.CAMPAIGN_ENABLED!=='1')fail(404,'Not open.')
  if(method!=='GET')fail(405,'Unsupported request.')
  const auth=await identity(env,await user(req,db),true)
  if(!auth.campaignMap)fail(auth.signedIn?403:401,auth.signedIn?'This account cannot open the campaign map.':'Sign in with Nostr to open the campaign map.')
  return json({posters:await completedPosterMap(db)})
 }
 if(p==='/api/caracas'||p.startsWith('/api/caracas/')){
  // While the campaign is off, a contributor can still read their own entries and take a photo down.
  if(env.CAMPAIGN_ENABLED!=='1'&&!(p==='/api/caracas/hide-photo'&&method==='POST')&&!(p==='/api/caracas'&&method==='GET'))fail(404,'Not open.')
  return await caracas(req,env,{id:await user(req,db),body,json,fail,hash,wait:ctx?.waitUntil?.bind(ctx)})
 }
 if(p.startsWith('/api/private-venue/'))return await privateVenue(req,env,{id:await user(req,db),json,fail,body,hash})
 if(p==='/api/impressions/events')return await impressionEvent(req,db,{body,fail})
 if(p==='/api/impressions'||p.startsWith('/api/impressions/'))return await impressions(req,env,{id:await user(req,db),json,fail,body,wait:ctx?.waitUntil?.bind(ctx)})
 if(p==='/api/market'||p.startsWith('/api/market/')){const id=await user(req,db);return await market(req,env,{id,requester:()=>plannerRequester(env,id),payoutsReady:o=>payoutsReady(env,o),body,json,fail,hash})}
 if(p.startsWith('/api/place-review/')){if(env.PLACE_CHECK==='location')return json({error:'Photo review is disabled for this task.'},410);return await placeReview(req,env,{json,fail,body})}
 if(p==='/api/wallet/fund'||p==='/api/wallet/sync')return await funding(req,env,{json,fail});
 if(p.startsWith('/api/wallet/')){
  const id=await user(req,db);
  if(['/api/wallet/balance','/api/wallet/pay','/api/wallet/pay-challenge','/api/wallet/reconcile'].includes(p)&&!(await identity(env,id)).signedIn)fail(401,'Sign in with Nostr.');
  if(p==='/api/wallet/balance'&&method==='GET'){
   const result=await forge(req,env,{id,body,json,fail})
   if(!result.ok)return result
   // For the screen (audit H1), none of them authorizes anything:
   // payoutKeySignedIn: this browser is signed in with the enrolled key, so Withdraw is
   //  offered; each withdrawal still needs that key's own signature.
   // payoutKeyFresh: that sign-in is under five minutes old, so an immediate key change is offered.
   // payoutKeyLinked: an enrolled key exists, so the screen offers "Lost access" only then.
   // linkedKey: the enrolled key in short form, so the screen signs on this device when it holds it;
   //  only to a browser signed in with that key, so another holder of the cookie is not told which account to ask for.
   const payoutKeySignedIn=await enrolledKeySignedIn(db,id)
   const payoutKeyFresh=await hasRecentPayoutSignIn(db,id)
   const linked=await db.prepare('SELECT payout_pubkey FROM workers WHERE id=?').bind(id).first('payout_pubkey')
   return json({...await result.json(),payoutKeySignedIn,payoutKeyFresh,payoutKeyLinked:!!linked,linkedKey:linked&&payoutKeySignedIn?shortNpub(linked):null})
  }
  // A withdrawal's one-time challenge, for this worker only, made by a cookie-holding
  // browser signed in with the enrolled key. It is signed by that key (proveWithdrawal).
  if(p==='/api/wallet/pay-challenge'&&method==='POST'){
   if(!await enrolledKeySignedIn(db,id))fail(403,PAYOUT_KEY_REQUIRED);
   return await keyChangeChallenge({db,id,req,now:Date.now(),json,action:'withdraw'})
  }
  if(p==='/api/wallet/pay'){
   if(!['pilot','on'].includes(env.LIVE_PAYMENTS))fail(503,'Payouts are paused.');
   if(method!=='POST')fail(404,'Not found.');
   if(req.headers.get('origin')!==url.origin)fail(403,'Same-origin request required.');
   // Only the enrolled payout key moves the balance: this browser is signed in with it, and
   // it signed this invoice over a one-time challenge, spent here before any payment step.
   // A sign-in grant alone belongs to the cookie, which others may hold, and is never enough.
   if(!await enrolledKeySignedIn(db,id))fail(403,PAYOUT_KEY_REQUIRED);
   const x=await body(req,4096);
   await proveWithdrawal({db,id,req,now:Date.now(),fail,x,hash});
   return await forge(req,env,{id,body:async()=>x,json,fail});
  }
  return await forge(req,env,{id,body,json,fail});
 }
 if(p==='/api/status'&&method==='GET')return json(await state(db,await user(req,db)));
 if(p==='/api/recovery/challenge'&&method==='POST'){
  const id=await user(req,db);if(!id)fail(401,'Start a session first.');
  return await keyChangeChallenge({db,id,req,now:Date.now(),json,action:'save'})
 }
 if(p==='/api/recovery/save'&&method==='POST'){
  const id=await user(req,db);if(!id)fail(401,'Start a session first.');
  // A code restores the account in another browser and signs this one out. On an
  // enrolled account a copied cookie could use that to hide a waiting key change
  // from the owner's browser, so minting one needs `event`: the enrolled key's
  // signature, now, over a challenge made for this save (/api/recovery/challenge).
  // A sign-in grant is not enough: it belongs to the cookie, which others may hold.
  // Unenrolled workers keep the cookie rule.
  await settleKeyChanges(db,id);
  const enrolled=await db.prepare('SELECT payout_pubkey FROM workers WHERE id=?').bind(id).first('payout_pubkey');
  if(enrolled)await proveEnrolledKey({db,id,key:enrolled,req,now:Date.now(),fail,event:(await body(req,4096))?.event,hash});
  const code=crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','');
  await db.prepare('UPDATE workers SET recovery_hash=? WHERE id=?').bind(await hash(code),id).run();
  return json({code})
 }
 if(p==='/api/recovery/restore'&&method==='POST'){
  const {code}=await body(req,256);if(typeof code!=='string'||!/^[a-f0-9]{64}$/.test(code))fail(403,'Invalid recovery code.');
  const token=crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','');
  // One statement: the code is spent as the credential rotates, so it works once even under a race.
  // Migration 0052 revokes every Nostr grant and challenge on that rotation.
  const r=await db.prepare('UPDATE workers SET token_hash=?,recovery_hash=NULL WHERE recovery_hash=?').bind(await hash(token),await hash(code)).run();
  if(r.meta.changes!==1)fail(403,'Invalid recovery code.');
  return json({ok:true},200,{'set-cookie':sessionCookie(token)})
 }
 if(p==='/api/session'&&method==='POST'){
  if(await user(req,db))return json({ok:true});
  const t=crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','');await db.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,?)').bind(crypto.randomUUID(),await hash(t),Date.now()).run();
  return json({ok:true},201,{'set-cookie':sessionCookie(t,!loopbackPreview(env,url))})
 }
 if(p==='/api/nostr/logout'&&method==='POST'){
  const id=await user(req,db)
  if(id){
   // Keep the worker's browser identity, earnings and historical signer.
   // Revoke active grants and outstanding challenges together.
   await db.batch([...['nostr_login','reviewer_login','map_reviewer_login'].map(table=>
    db.prepare(`UPDATE ${table} SET nonce=NULL,deadline=0,until_ms=0 WHERE worker=?`).bind(id)),
    db.prepare('UPDATE payout_key_nonce SET nonce=NULL,deadline=0 WHERE worker=?').bind(id)])
  }
  return json({ok:true})
 }
 if(p==='/api/nostr/status'&&method==='GET'){
  const id=await user(req,db);
  // A matured key change completes before anything is reported.
  if(id)await settleKeyChanges(db,id);
  const auth=await identity(env,id,true);
  if(id){const change=await keyChangeStatus(db,id);if(change)auth.keyChange=change}
  else if(sessionToken(req)){
   // A cookie a recovery restore replaced: the old browser is told when, and nothing else.
   const replaced=await sessionReplaced(db,await hash(sessionToken(req)));if(replaced)auth.sessionReplaced=replaced
  }
  if(id&&!auth.signedIn){
   const needsSetup=await db.prepare(`
    SELECT 1 FROM wallet_available
    WHERE worker=?1 AND sats>0
      AND NOT EXISTS(SELECT 1 FROM nostr_login WHERE worker=?1 AND pubkey IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM map_reviewer_login WHERE worker=?1 AND pubkey IS NOT NULL)
   `).bind(id).first();
   if(needsSetup)auth.earningsSetup=true;
  }
  // Every app page calls this on load (account.js), so it renews a known worker's cookie:
  // same token, fresh lifetime, nothing else written. An unknown cookie gets no Set-Cookie.
  return json(auth,200,id?{'set-cookie':sessionCookie(sessionToken(req),!loopbackPreview(env,url))}:{});
 }
 if(['/api/nostr/challenge','/api/nostr/login'].includes(p)&&method==='POST'){
  const id=await user(req,db);if(!id)fail(401,'Start a worker session first.')
  return await reviewerLogin({db,id,scope:'personal',op:p.endsWith('/challenge')?'reviewer-challenge':'reviewer-login',req,now:Date.now(),fail,body,json,hash})
 }
 if(p==='/api/payout-key/challenge'&&method==='POST'){
  const id=await user(req,db);if(!id)fail(401,'Start a worker session first.')
  return await keyChangeChallenge({db,id,req,now:Date.now(),json})
 }
 if(p==='/api/payout-key/change'&&method==='POST'){
  const id=await user(req,db);if(!id)fail(401,'Start a worker session first.')
  return await changeKey({db,id,req,now:Date.now(),fail,body,json,hash})
 }
 // No cookie: the enrolled key's signature alone stops a waiting change.
 if(p==='/api/payout-key/keep'&&method==='POST')return await keepKey({db,req,now:Date.now(),fail,body,json,hash})
 if(['/api/league','/api/ranks'].includes(p)&&!(await identity(env,await user(req,db))).signedIn)fail(401,'Sign in with Nostr.')
 if(p==='/api/league'||p==='/api/ranks'||p==='/api/me')return await league(req,env,{id:await user(req,db),body,json,fail});
 if(p==='/api/submit'&&method==='POST'){
  const id=await user(req,db);if(!id)fail(401,'Start a worker session first.');
  const x=await body(req,430000),m=await db.prepare("SELECT id,level,reward,budget FROM missions WHERE id=? AND id IN ('place','book','nuance')").bind(String(x.mission||'')).first();if(!m)fail(404,'Unknown task.');
  const info=await state(db,id);if(info.level<m.level)fail(403,'This level is locked.');
  const now=Date.now();let pic=null,digest,meta={};
  if(m.level<3){pic=photo(x.jpeg);digest=await hash(pic);const t=x.takenAt;if(!Number.isSafeInteger(t)||t<now-600000||t>now+120000)fail(400,'Take a fresh photo.');
  meta.takenAt=t;
  if(m.level===1){let g=x.position;if(!g||!Number.isFinite(g.lat)||Math.abs(g.lat)>90||!Number.isFinite(g.lng)||Math.abs(g.lng)>180||!Number.isFinite(g.accuracy)||g.accuracy<=0||g.accuracy>100)fail(400,'A location fix within 100 m is needed.');meta.position={lat:g.lat,lng:g.lng,accuracy:g.accuracy}}
  else if(x.permission!==true)fail(400,'Confirm permission to share the page.');else meta.permission=true
  }else{const txt=typeof x.text==='string'?x.text.trim():'';if(txt.length<12||txt.length>2000)fail(400,'Use 12 to 2,000 characters.');meta.text=txt;digest=await hash(id+'|'+m.id+'|'+txt)}
  const ownReceipt=()=>db.prepare('SELECT state FROM submissions WHERE worker=? AND mission=? AND hash=?').bind(id,m.id,digest).first('state');
  const existing=await ownReceipt();if(existing)return json({state:existing,replayed:true});
  if(m.budget<m.reward)fail(409,'This task is waiting for funding.');
  const gpsOnly=m.id==='place'&&env.PLACE_CHECK==='location';
  const policy=gpsOnly?await db.prepare('SELECT * FROM place_policy WHERE id=1').first():null;
  if(gpsOnly){
   const check=locationResult(meta,now,policy);
   if(check==='no_venue')fail(503,'The task location is not configured.');
   if(check!=='inside')fail(422,check==='outside'?'You are outside the hackathon task area. No reward was claimed.':'GPS could not confirm you are inside the task area. Try a fresh photo with a more precise location.');
  }
  const submission=crypto.randomUUID();
  try{const insert=db.prepare('INSERT INTO submissions(id,worker,mission,amount,stamp,body,photo,hash) VALUES(?,?,?,?,?,?,?,?)').bind(submission,id,m.id,m.reward,now,JSON.stringify(meta),pic?.buffer??null,digest);
  if(gpsOnly){
   // revision is NOT NULL; if the venue changes concurrently the whole batch rolls back.
   const credit=db.prepare("INSERT INTO place_reviews(submission,revision,verdict,reason,at) VALUES(?,(SELECT revision FROM place_policy WHERE id=1 AND revision=?),'approved','location_only',?)").bind(submission,policy.revision,now);
   await db.batch([insert,credit])
  }else await insert.run()}catch(e){const received=await ownReceipt();if(received)return json({state:received,replayed:true});if(/unique|unfunded|locked|pending limit/i.test(String(e)+' '+e.cause))fail(409,'Already submitted, locked, or no funded place remains.');throw e}
  return json({state:gpsOnly?'accepted':'pending'},201)
 }
 if(p==='/api/task-map'||p==='/api/task-map/challenge'||p==='/api/task-map/login'){
  const id=await user(req,db),npub=env.WORLD_MAP_REVIEWER_NPUB,key=reviewerKey(npub)
  if(!id)fail(401,'Sign in with Nostr.')
  if(p==='/api/task-map'&&method==='GET'){
   if(!(await identity(env,id)).taskMap)fail(403,'Reviewer sign-in required.')
   return json(await taskMap(db))
  }
  if(method==='POST'&&p!=='/api/task-map')return await reviewerLogin({db,id,npub,scope:'world',op:p.endsWith('/challenge')?'reviewer-challenge':'reviewer-login',req,now:Date.now(),fail,body,json,hash})
  fail(405,'Unsupported request.')
 }
 if(p.startsWith('/api/review/')){
  if(!env.REVIEW_TOKEN||req.headers.get('authorization')!=='Bearer '+env.REVIEW_TOKEN)fail(403,'Private review.');

  if(p==='/api/review/queue'&&method==='GET')return json((await db.prepare("SELECT id,mission,amount,stamp,body FROM submissions WHERE state='pending' AND mission IN ('place','book','nuance') ORDER BY stamp LIMIT 20").all()).results);
  let match=p.match(/^\/api\/review\/([\da-f-]{36})\/(photo|accept|decline)$/);
  if(match&&match[2]==='photo'&&method==='GET'){const b=await db.prepare('SELECT photo FROM submissions WHERE id=?').bind(match[1]).first('photo');if(!b)fail(404,'No photo.');return new Response(new Uint8Array(b),{headers:{'content-type':'image/jpeg','cache-control':'no-store','x-content-type-options':'nosniff'}})}
  if(match&&method==='POST'&&match[2]!=='photo'){const s=match[2]==='accept'?'accepted':'declined';const r=await db.prepare("UPDATE submissions SET state=?,reviewed=? WHERE id=? AND state='pending' AND mission IN ('place','book','nuance')").bind(s,Date.now(),match[1]).run();return json({changed:r.meta.changes===1})}
 }
 return json({error:'Not found.'},404)
 }catch(e){return json({error:e.status?e.message:'Temporarily unavailable.'},e.status||503)}
}};
