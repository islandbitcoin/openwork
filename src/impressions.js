import {chunkUpload} from './impression-chunks.js'
import {uploadTracking} from './impression-tracking.js'
import {addCaptionStates,captionHeaders,removeDeclinedCaptions,reviewerCaptions,sameOriginCaptions} from './impression-captions.js'
import {storeVideo,playVideo} from './impression-video.js'
import {lockedDeposit} from './market-pay.js'
import {signedKey,campaignReviewer} from './reviewer.js'
import {payoutsReady,isReady} from './payout-access.js'
async function testimonialAlias(worker){
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode('openwork:testimonial-worker:v1:'+worker))
 return Array.from(new Uint8Array(digest,0,4),b=>b.toString(16).padStart(2,'0')).join('').toUpperCase()
}
async function approvedVideos(db){
 // Keep the video if its earnings record cannot be verified. Never substitute the current quote.
 const {results}=await db.prepare(`SELECT a.id,a.at AS submittedAt,s.reviewed AS creditedAt,s.amount AS creditedSats,
  s.worker,CASE WHEN p.show_name=1 THEN p.handle END AS workerHandle
  FROM impression_answers a LEFT JOIN submissions s ON s.id='impression:'||a.id
   AND s.worker=a.worker AND s.mission='leo:impressions' AND s.state='accepted'
  LEFT JOIN worker_profiles p ON p.worker=s.worker
  WHERE a.state='accepted' AND a.answer='video:v1' ORDER BY s.reviewed DESC,a.at DESC,a.id`).all()
 return Promise.all(results.map(async ({worker,...record})=>({...record,workerAlias:worker?await testimonialAlias(worker):null})))
}
export async function syncImpressions(env){
 const p=await env.DB.prepare('SELECT unit FROM impression_price WHERE id=1').first()
 if(!p)return
 // H3: a NEW testimonial invoice waits for a working withdrawal route (fails closed).
 // An invoice that already exists keeps syncing.
 if(!await env.DB.prepare("SELECT 1 FROM impression_deposit WHERE task='leo-impressions-v1'").first()&&!await isReady(()=>payoutsReady(env)))return
 return lockedDeposit(env,'leo-impressions-v1',5*p.unit,{create:true,unitSats:p.unit})
}
export async function impressions(req,env,{id,json,fail,body,wait}){
 const db=env.DB,url=new URL(req.url),op=url.pathname.split('/')[3]||''
 const activeKey=env.CARACAS_REVIEWER_NPUB?await signedKey(env,id):null
 const reviewer=await campaignReviewer(env,id,activeKey)
 if(op==='captions'||op==='captions.vtt')return reviewerCaptions(req,env,reviewer,op==='captions.vtt')
 const includeCaptions=reviewer&&(op==='review'||op==='approved')&&url.searchParams.get('captions')==='1'&&sameOriginCaptions(req)
 if(op==='review'&&['GET','POST'].includes(req.method)&&!reviewer)fail(activeKey?403:401,'Sign in as the testimonial reviewer.')
 if(op==='approved'){
  if(req.method!=='GET')fail(405,'Use GET.')
  if(!reviewer)fail(activeKey?403:401,'Sign in as the testimonial reviewer.')
  const rows=await approvedVideos(db)
  return json({approved:includeCaptions?await addCaptionStates(rows,env.IMPRESSION_VIDEOS):rows},200,captionHeaders)
 }
 if(req.method==='GET'&&op==='video'){
  const ref=new URL(req.url).searchParams.get('id')
  const video=reviewer&&ref?await db.prepare("SELECT at FROM impression_answers WHERE id=? AND answer='video:v1'").bind(ref).first():null
  if(!video)fail(404,'Video unavailable.')
  const day=Number.isFinite(video.at)?new Date(video.at).toISOString().slice(0,10)+'-':''
  return playVideo(req,env.IMPRESSION_VIDEOS,ref,'testimonial-'+day+String(ref).slice(0,8))
 }
 if(req.method==='POST'){
  if(['upload-start','upload-part','upload-finish','upload-cancel'].includes(op)){
   const response=await chunkUpload(op,req,env,{id,reviewer,fail,body,track:uploadTracking(req,db,wait)})
   if(response)return json(response)
  }else if(op==='submit'){
   const track=uploadTracking(req,db,wait)
   await track('upload_started')
   let reason='session'
   try{
    if(!id)fail(401,'Start a session first.')
    reason='reviewer'
    if(reviewer)fail(403,'The requester cannot submit.')
    reason='availability'
    const spot=await db.prepare("SELECT 1 FROM impression_deposit WHERE state='funded' AND NOT EXISTS(SELECT 1 FROM impression_answers WHERE worker=?) AND (SELECT count(*) FROM impression_answers WHERE state!='declined')<5").bind(id).first()
    if(!spot){reason='no_spot';fail(409,'No spot is available for this account.')}
    const ref=crypto.randomUUID()
    reason='storage'
    await storeVideo(req,env.IMPRESSION_VIDEOS,ref,(status,message)=>{
     reason=({400:'incomplete',413:'file_size',415:'unsupported_format'})[status]||'storage'
     fail(status,message)
    })
    reason='save'
    try{await db.prepare("INSERT INTO impression_answers(id,worker,answer,at) VALUES(?,?,'video:v1',?)").bind(ref,id,Date.now()).run()}
    catch(e){
     if(!/unique|no funded spots/i.test(String(e)+e.cause))throw e
     reason='no_spot';await env.IMPRESSION_VIDEOS.delete(ref)
     fail(409,'You already responded or all funded spots are taken.')
    }
   }catch(e){await track('upload_failed',reason);throw e}
   // Only confirm after BOTH object storage and the pending review insert succeeded.
   await track('received')
  }else if(!id)fail(401,'Start a session first.')
  else if(op==='review'){
   const x=await body(req,10000)
   if(!['accepted','declined'].includes(x.state)||typeof x.id!=='string'||!x.id||x.id.length>128)fail(400,'Invalid decision.')
   // The database credits Earnings in this same write. A retried request may
   // acknowledge the recorded decision, but must never apply it a second time.
   const saved=await db.prepare(`UPDATE impression_answers SET state=? WHERE id=? AND state='pending' AND worker!=?
    AND (?='declined' OR EXISTS(SELECT 1 FROM impression_price p JOIN impression_deposit d ON d.amount=5*p.unit WHERE d.state='funded' AND p.id=1))
    RETURNING id,answer`).bind(x.state,x.id,id,x.state).first()
   let answer=saved?.answer
   if(!saved){
    const current=await db.prepare('SELECT worker,state,answer FROM impression_answers WHERE id=?').bind(x.id).first()
    if(!current)fail(404,'Submission unavailable.')
    if(current.worker===id)fail(403,'You cannot review your own submission.')
    if(current.state==='pending')fail(503,'The reward could not be credited. The submission is still pending.')
    if(current.state!==x.state)fail(409,'This submission already has a different decision.')
    answer=current.answer
   }
   if(x.state==='declined'&&answer==='video:v1'){
    const cleanup=removeDeclinedCaptions(env.IMPRESSION_VIDEOS,x.id)
    if(wait)wait(cleanup);else await cleanup
   }
  }else fail(404,'Not found.')
 }else if(req.method!=='GET'||!['','fund','review'].includes(op))fail(404,'Not found.')
 const d=await db.prepare('SELECT state,amount,invoice,expiry FROM impression_deposit').first(),funded=d?.state==='funded'
 if(op==='fund')return json({funded,total:d?.amount,expiry:d?.expiry,invoice:d?.state==='open'&&d.expiry>Date.now()/1000?d.invoice:null})
 const count=await db.prepare("SELECT count(*) n FROM impression_answers WHERE state!='declined'").first('n')
 const queue=reviewer?(await db.prepare(`SELECT id,answer,at,worker!=? AS canReview FROM impression_answers
  WHERE state='pending' AND (?=0 OR answer='video:v1') ORDER BY at,id`).bind(id,Number(op==='review')).all()).results.map(r=>({...r,canReview:!!r.canReview})):[]
 return json({funded,remaining:funded?5-count:0,reward:d?d.amount/5:null,mine:id?await db.prepare('SELECT state FROM impression_answers WHERE worker=?').bind(id).first('state'):null,reviewer,queue:includeCaptions?await addCaptionStates(queue,env.IMPRESSION_VIDEOS):queue},200,reviewer?captionHeaders:{})
}
