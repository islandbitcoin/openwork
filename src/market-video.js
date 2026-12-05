// A posting video belongs to the requesting browser. Its private staging
// objects and temporary draft metadata never enter the marketplace listing.
import {fileMetadata,objectKey,discardAttachment,storageError} from './market-attachment.js'
import {storeVideo} from './impression-video.js'
import {largeVideoLimit,partBytes,parts,expected,exactSlice,joined,putVideoPart} from './video-parts.js'

const lifetime=6*3600000,leaseTime=45*60000
const uuid=/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i
const prefix=id=>'market-video-staging/'+id+'/'
const partKey=(id,i)=>prefix(id)+i
const keys=u=>Array.from({length:parts(u)},(_,i)=>partKey(u.id,i+1))
const invalid='Choose an MP4, MOV, WebM or 3GP file with a video track.'
const expired='The upload expired. Choose the video again.'
const busy='The video is already finishing. Try again shortly.'

async function sweep(env,u){
 await env.IMPRESSION_VIDEOS.delete(keys(u))
 await env.DB.prepare("DELETE FROM market_video_uploads WHERE id=? AND state='discard'").bind(u.id).run()
}
const trySweep=(env,u)=>sweep(env,u).catch(()=>console.warn('Task video cleanup deferred.'))

export async function pruneMarketVideos(env,now=Date.now()){
 const {DB:db,IMPRESSION_VIDEOS:bucket}=env
 if(!bucket)return
 await db.prepare("UPDATE market_video_uploads SET state='discard' WHERE expires<=?1 AND (state='open' OR (state='finishing' AND lease_until<=?1))").bind(now).run()
 const {results}=await db.prepare("SELECT id,bytes FROM market_video_uploads WHERE state='discard' ORDER BY expires LIMIT 8").all()
 for(const u of results)await sweep(env,u)
}

export async function marketVideo(op,req,env,{id,body,json,fail},validateDraft,insertDraft){
 const {DB:db,IMPRESSION_VIDEOS:bucket}=env,now=Date.now()
 if(!id)fail(401,'Start a browser session first.')
 if(!bucket)fail(503,storageError)
 const saved=key=>db.prepare('SELECT id FROM market_tasks WHERE owner=? AND request_key=?').bind(id,key).first('id')
 const receipt=ref=>db.prepare('SELECT t.id FROM market_task_files f JOIN market_tasks t ON t.id=f.task WHERE f.upload_id=? AND t.owner=?').bind(ref,id).first('id')
 const row=ref=>db.prepare('SELECT * FROM market_video_uploads WHERE id=? AND owner=?').bind(ref,id).first()
 try{
  if(op==='start'){
   const raw=await body(req,32768),file=fileMetadata(raw.file,fail,true)
   const x=validateDraft(raw,fail,file),draft=JSON.stringify(x)
   const prior=await saved(x.key);if(prior)return json({id:prior})
   // Never reuse expired parts for a new selection, including after a retry.
   await db.prepare("UPDATE market_video_uploads SET state='discard' WHERE owner=?1 AND request_key=?2 AND expires<=?3 AND (state='open' OR (state='finishing' AND lease_until<=?3))").bind(id,x.key,now).run()
   await db.prepare("INSERT OR IGNORE INTO market_video_uploads(id,owner,request_key,draft,bytes,state,expires) SELECT ?,?,?,?,?,'open',? WHERE (SELECT count(*) FROM market_video_uploads)<24 AND (SELECT count(*) FROM market_video_uploads WHERE owner=? AND state!='discard')<4 AND NOT EXISTS(SELECT 1 FROM market_tasks WHERE request_key=?)").bind(crypto.randomUUID(),id,x.key,draft,file.size,now+lifetime,id,x.key).run()
   const u=await db.prepare("SELECT id,draft FROM market_video_uploads WHERE owner=? AND request_key=? AND state!='discard'").bind(id,x.key).first()
   if(!u){const done=await saved(x.key);if(done)return json({id:done});fail(429,'Uploads are busy. Try again in a few minutes.')}
   if(u.draft!==draft)fail(409,'This upload belongs to another draft. Choose the video again.')
   return json({uploadId:u.id,chunkBytes:partBytes})
  }
  const url=new URL(req.url),ref=op==='part'?url.searchParams.get('uploadId'):(await body(req,256)).uploadId
  if(typeof ref!=='string'||!uuid.test(ref))fail(404,'Upload unavailable.')
  if(op==='finish'){const done=await receipt(ref);if(done)return json({id:done})}
  const u=await row(ref)
  if(!u){if(op==='cancel')return json({ok:true});fail(404,'Upload unavailable.')}
  if(op==='cancel'){
   const cancelled=await db.prepare("UPDATE market_video_uploads SET state='discard' WHERE id=? AND owner=? AND (state!='finishing' OR lease_until<=?) RETURNING id").bind(ref,id,now).first()
   if(!cancelled&&await row(ref))fail(409,busy)
   if(cancelled)await trySweep(env,u)
   return json({ok:true})
  }
  if(u.state==='discard'||u.expires<=now)fail(410,expired)
  if(op==='part'){
   if(u.state!=='open')fail(409,busy)
   const raw=url.searchParams.get('part'),i=Number(raw)
   if(!/^[1-9]\d?$/.test(raw||'')||i>parts(u))fail(400,'Invalid video part.')
   const bytes=await exactSlice(req,expected(u,i),()=>fail(400,'The video part was incomplete. Retry it.'))
   const key=partKey(ref,i)
   if(!await putVideoPart(bucket,key,bytes))fail(409,'This part belongs to a different recording. Choose the video again.')
   // A cancel or cron sweep may have finished while the request body arrived.
   const latest=await row(ref)
   if(!latest||latest.state==='discard'){await bucket.delete(key);fail(410,expired)}
   return json({ok:true})
  }
  // Use a fresh final object per attempt. A displaced or expired lease cannot
  // overwrite the winner or delete the object after a lost commit response.
  const task=crypto.randomUUID()
  const locked=await db.prepare("UPDATE market_video_uploads SET state='finishing',lease=?,lease_until=? WHERE id=? AND owner=? AND expires>? AND (state='open' OR (state='finishing' AND lease_until<=?)) RETURNING id").bind(task,now+leaseTime,ref,id,now,now).first()
  if(!locked){const done=await receipt(ref);if(done)return json({id:done});fail(409,busy)}
  try{
   const x=JSON.parse(u.draft),listed=await bucket.list({prefix:prefix(ref),limit:parts(u)+1})
   const sizes=new Map(listed.objects.map(o=>[o.key,o.size]))
   if(listed.truncated||sizes.size!==parts(u)||keys(u).some((key,j)=>sizes.get(key)!==expected(u,j+1)))fail(409,'One or more video parts are missing. Retry the upload.')
   await db.prepare('INSERT INTO market_file_staging(id,created,owner,bytes) VALUES(?,?,?,?)').bind(task,now,id,u.bytes).run()
   const video={body:joined(bucket,u,fail,partKey),headers:new Headers({'content-length':String(u.bytes)})}
   // storeVideo validates the full container before it releases the final
   // bytes. Retain normal marketplace download headers for the final object.
   await storeVideo(video,{put(key,stream,options){
    if(options.httpMetadata.contentType!==x.file.mime)fail(415,invalid)
    return bucket.put(key,stream,{httpMetadata:{contentType:'application/octet-stream'}})
   }},objectKey(task),fail,largeVideoLimit)
   await db.batch([
    insertDraft(task,id,x,now,null),
    db.prepare("INSERT INTO market_task_files(task,filename,mime,size,upload_id) VALUES((SELECT s.id FROM market_file_staging s JOIN market_video_uploads u ON s.id=u.lease WHERE s.id=? AND s.created>0 AND u.id=? AND u.owner=? AND u.state='finishing'),?,?,?,?)").bind(task,ref,id,x.file.name,x.file.mime,x.file.size,ref),
    db.prepare('DELETE FROM market_file_staging WHERE id=?').bind(task),
    db.prepare("UPDATE market_video_uploads SET state='discard' WHERE id=? AND lease=?").bind(ref,task),
   ])
   await trySweep(env,u)
   return json({id:task},201)
  }catch(e){
   await discardAttachment(env,task).catch(()=>console.warn('Task video cleanup deferred.'))
   const done=await saved(u.request_key)
   const state=done||e.status===415?'discard':'open'
   await db.prepare("UPDATE market_video_uploads SET state=?,lease=NULL,lease_until=0 WHERE id=? AND lease=? AND state='finishing'").bind(state,ref,task).run()
   if(done)return json({id:done})
   throw e
  }
 }catch(e){if(e.status)throw e;if(/draft storage limit/.test(String(e)+e.cause))fail(429,'Too many unpaid drafts or attachments. Try again later.');fail(503,storageError)}
}
