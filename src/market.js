import {posterConfig,proof,purgeMarketProof} from './posters.js'
import { requesterDeposit } from './market-pay.js'
import { marketWork,expireMarketClaims } from './market-work.js'
import {taskFileType,openAttachment,objectKey,discardAttachment,pruneAttachments,storageError} from './market-attachment.js'
import {marketVideo,pruneMarketVideos} from './market-video.js'
import {requirePayouts} from './payout-access.js'
const storageLimit='Too many unpaid drafts or attachments. Try again later.'
const expiredDraft='This unpaid draft expired. Create a new task.'
// Unbilled drafts (no deposit receipt) expire after this long.
const draftLifeMs=7*86400000
const fields='t.id,title,details,reward,state,created,published,link,coalesce(f.filename,t.filename) AS filename,coalesce(f.mime,t.mime) AS mime,f.size,poster,(rm.task IS NOT NULL) AS removed'
const fromTasks=' FROM market_tasks t LEFT JOIN market_task_files f ON f.task=t.id LEFT JOIN market_removals rm ON rm.task=t.id '
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const project=r=>({id:r.id,title:r.title,details:r.details,reward:r.reward,state:r.removed&&r.state==='published'?'removed':r.state,...(r.removed?{removed:true}:{}),created:r.created,published:r.published,...(r.poster?{poster:JSON.parse(r.poster)}:{}),media:[
 ...(r.filename?[{type:'file',name:r.filename,mime:r.mime,...(r.size?{size:r.size}:{}),url:'/api/market/'+r.id+'/media'}]:[]),
 ...(r.link?[{type:'link',name:'Supporting link',url:r.link}]:[])]})
export function validateDraft(x,fail,streamFile=null){
 const line=(s,min,max)=>typeof s==='string'&&s.trim().length>=min&&s.trim().length<=max&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(s)
 if(!uuid.test(x.requestKey)||!line(x.title,1,120)||!line(x.details,1,4000))fail(400,'Add a title (up to 120 characters) and task details (up to 4,000).')
 if(!Number.isSafeInteger(x.reward)||x.reward<1)fail(400,'Enter a positive whole number of sats.')
 let link=null,file=streamFile
 if(x.link){try{const u=new URL(x.link);if(u.protocol!=='https:'||!u.hostname||u.username||u.password||u.href.length>2000)throw Error();link=u.href}catch{fail(400,'Use a full HTTPS link without a login or password.')}}
 if(x.file&&!streamFile){const f=x.file;if(!line(f.name,1,150)||/[\\/\r\n]/.test(f.name)||typeof f.data!=='string'||f.data.length>1398104||!f.data.length||f.data.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(f.data))fail(400,'Choose a file up to 1 MiB, or paste an HTTPS link.')
  const bytes=Uint8Array.from(atob(f.data),c=>c.charCodeAt(0));if(bytes.length>1048576)fail(413,'Use a file under 1 MiB or paste an HTTPS link.')
  const head=String.fromCharCode(...bytes.subarray(0,16))
  const ok={'image/jpeg':head.startsWith('\xff\xd8\xff'),'image/png':head.startsWith('\x89PNG\r\n\x1a\n'),'image/webp':head.startsWith('RIFF')&&head.slice(8,12)==='WEBP','video/mp4':head.slice(4,8)==='ftyp','video/webm':head.startsWith('\x1a\x45\xdf\xa3'),'application/pdf':head.startsWith('%PDF-'),'text/plain':false}
  if(f.mime==='text/plain'){try{const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);ok['text/plain']=!/[\u0000-\u0008\u000e-\u001f]/.test(text)}catch{}}
  if(!Object.hasOwn(ok,f.mime)||!ok[f.mime])fail(415,'Choose a JPEG, PNG, WebP, MP4, WebM, PDF or text file. You can also paste a link.')
  file={name:f.name.trim(),mime:f.mime,bytes:bytes.buffer}
 }
 return {title:x.title.trim(),details:x.details.trim(),reward:x.reward,key:x.requestKey,link,file,poster:posterConfig(x.poster,file,link,fail)}
}
export async function market(req,env,c,paymentServices={}){
 let {id}=c;const {body,json,fail}=c,db=env.DB, url=new URL(req.url),method=req.method
 const open=req.headers.get('x-ow-work-enabled')==='yes'
 const insertDraft=(task,id,x,now,legacy)=>db.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,created,request_key,link,filename,mime,attachment,poster) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").bind(task,id,x.title,x.details,x.reward,now,x.key,x.link,legacy?.name??null,legacy?.mime??null,legacy?.bytes??null,x.poster?JSON.stringify(x.poster):null)
 const chunk=url.pathname.match(/^\/api\/market\/upload-(start|part|finish|cancel)$/)
 if(chunk){
  if(method!=='POST')fail(405,'Unsupported request.')
  if(!open)fail(503,'Paid work is not open in this browser yet.')
  return marketVideo(chunk[1],req,env,c,validateDraft,insertDraft)
 }
 const match=url.pathname.match(/^\/api\/market(?:\/([0-9a-f-]{36})(?:\/(checkout|sync|media|claim|submit|review|work|placement|proof)(?:\/([0-9a-f-]{36}))?)?)?$/)
 if(!match)fail(404,'Task not found.')
 const [,key,action,proofId]=match
 if(proofId&&action!=='proof'||action==='proof'&&!proofId)fail(404,'Task not found.')
 if(!key&&method==='GET'){
  await expireMarketClaims(db)
  const plannerId=id&&c.requester?await c.requester():null
  const [list,mine,assigned]=await Promise.all([db.prepare("SELECT "+fields+fromTasks+"WHERE state='published' AND rm.task IS NULL ORDER BY published DESC,id LIMIT 100").all(),id?db.prepare('SELECT '+fields+fromTasks+'WHERE owner IN (?,?) AND NOT EXISTS(SELECT 1 FROM market_expired_drafts WHERE task=t.id) ORDER BY created DESC LIMIT 50').bind(id,plannerId).all():{results:[]},id?db.prepare("SELECT "+fields+fromTasks+"WHERE t.id IN (SELECT task FROM market_attempts WHERE worker=? AND state IN ('claimed','submitted','accepted')) ORDER BY created DESC LIMIT 100").bind(id).all():{results:[]}])
  return json({paidOpen:open,tasks:list.results.map(project),mine:mine.results.map(project),assigned:assigned.results.map(project)})
 }
 if(method==='POST'&&!open)fail(503,'Paid work is not open in this browser yet.')
 if(!key&&method==='POST'){
  if(!id)fail(401,'Start a browser session first.')
  const framed=req.headers.get('content-type')?.split(';')[0].trim().toLowerCase()===taskFileType
  const upload=framed?await openAttachment(req,fail):null
  try{
   const x=validateDraft(upload?upload.meta:await body(req,1415000),fail,upload?.file)
   const dupe=()=>db.prepare('SELECT id FROM market_tasks WHERE owner=? AND request_key=?').bind(id,x.key).first('id')
   const saved=await dupe();if(saved&&await db.prepare('SELECT 1 FROM market_expired_drafts WHERE task=?').bind(saved).first())fail(410,expiredDraft);if(saved){if(upload)await upload.drain();return json({id:saved})}
   const task=crypto.randomUUID(),now=Date.now(),legacy=upload?null:x.file
   const insert=insertDraft(task,id,x,now,legacy)
   try{
    if(upload){
     if(!env.IMPRESSION_VIDEOS)fail(503,storageError)
     await db.prepare('INSERT INTO market_file_staging(id,created,owner,bytes) VALUES(?,?,?,?)').bind(task,now,id,x.file.size).run()
     await upload.store(env.IMPRESSION_VIDEOS,objectKey(task))
     // A reclaimed receipt makes the NOT NULL primary key fail and rolls back
     // the entire batch. No task is visible, or payable, before its file exists.
     await db.batch([insert,db.prepare('INSERT INTO market_task_files(task,filename,mime,size) VALUES((SELECT id FROM market_file_staging WHERE id=? AND created>0),?,?,?)').bind(task,x.file.name,x.file.mime,x.file.size),db.prepare('DELETE FROM market_file_staging WHERE id=?').bind(task)])
    }else await insert.run()
   }catch(e){
    if(upload&&env.IMPRESSION_VIDEOS)await discardAttachment(env,task).catch(()=>console.warn('Task attachment cleanup deferred.'))
    if(/draft storage limit/.test(String(e)+e.cause))fail(429,storageLimit)
    const already=await dupe();if(already)return json({id:already})
    if(upload&&!e.status)fail(503,storageError)
    throw e
   }
   return json({id:task},201)
  }finally{if(upload)await upload.close()}
 }
 if(!key||!uuid.test(key))fail(404,'Task not found.')
 const row=await db.prepare('SELECT '+fields+',owner'+fromTasks+'WHERE t.id=?').bind(key).first()
 // Only planner-created jobs have this reserved owner prefix. Their requester
 // authority follows the verified Nostr key. All ordinary jobs and worker
 // claims retain their existing browser session checks.
 if(row?.owner.startsWith('planner:')&&c.requester&&await c.requester()===row.owner){id=row.owner;c={...c,id}}
 if(!row||(row.state==='draft'&&row.owner!==id))fail(404,'Task not found.')
 if(await db.prepare('SELECT 1 FROM market_expired_drafts WHERE task=?').bind(key).first())fail(410,expiredDraft)
 if(row.removed&&row.owner!==id&&(!id||!await db.prepare("SELECT 1 FROM market_attempts WHERE task=? AND worker=? AND state IN ('claimed','submitted','accepted','rejected') LIMIT 1").bind(key,id).first()))fail(404,'Task not found.')
 if(!action&&method==='GET')return json({task:project(row)})
 if(action==='proof')return proof(req,db,c,key,proofId)
 if(action==='media'&&method==='GET'){
  if(!row.filename)fail(404,'No attachment.')
  let data
  if(row.size){
   const obj=await env.IMPRESSION_VIDEOS?.get(objectKey(key))
   if(!obj||obj.size!==row.size)fail(503,'The attachment is temporarily unavailable.')
   data=obj.body
  }else data=new Uint8Array(await db.prepare('SELECT attachment FROM market_tasks WHERE id=?').bind(key).first('attachment'))
  return new Response(data,{headers:{...(row.size?{'content-length':String(row.size)}:{}),'content-type':'application/octet-stream','content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(row.filename).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16)),'content-security-policy':"sandbox; default-src 'none'",'cache-control':'private, no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'}})
 }
 if(['claim','submit','review','work','placement'].includes(action))return marketWork(req,env,c,key,action)
 if(!['checkout','sync'].includes(action)||method!=='POST')fail(405,'Unsupported request.')
 if(row.owner!==id)fail(404,'Task not found.')
 // H3: only a checkout that would open a NEW deposit is gated. Sync, and a
 // checkout for a task that already has a deposit row, keep their path out.
 if(action==='checkout'&&!await db.prepare('SELECT 1 FROM market_deposits WHERE task=?').bind(key).first())await requirePayouts(c.payoutsReady,fail,{reward:row.reward})
 return json(await requesterDeposit(env,key,row.reward,{...paymentServices,create:action==='checkout'}))
}
async function expireUnpaidDrafts(env,now){
 const db=env.DB
 // Only drafts with no deposit receipt, never a paid or disputed job. Planner
 // handoffs hold no file, never saw the notice and reserve campaign units, so
 // they are not expired here. A draft
 // saved before 0053.sql counts its seven days from the migration; with no
 // start row the comparison is NULL and nothing expires.
 await db.prepare(`INSERT OR IGNORE INTO market_expired_drafts(task)
  SELECT t.id FROM market_tasks t WHERE t.state='draft' AND t.created<?1
  AND (SELECT at FROM market_draft_expiry_start WHERE id=1)<?1
  AND NOT EXISTS(SELECT 1 FROM planner_handoffs WHERE market_id=t.id)
  AND NOT EXISTS(SELECT 1 FROM market_deposits WHERE task=t.id)
  AND NOT EXISTS(SELECT 1 FROM market_expired_drafts WHERE task=t.id)
  ORDER BY t.created LIMIT 50`).bind(now-draftLifeMs).run()
 await db.prepare(`UPDATE market_tasks SET filename=NULL,mime=NULL,attachment=NULL
  WHERE id IN(SELECT m.task FROM market_expired_drafts m JOIN market_tasks t ON t.id=m.task
  WHERE t.attachment IS NOT NULL LIMIT 12)`).run()
 if(!env.IMPRESSION_VIDEOS)return
 const {results}=await db.prepare(`SELECT f.task FROM market_task_files f
  JOIN market_expired_drafts e ON e.task=f.task LIMIT 12`).all()
 for(const {task} of results){
  await env.IMPRESSION_VIDEOS.delete(objectKey(task))
  await db.prepare('DELETE FROM market_task_files WHERE task=?').bind(task).run()
 }
}
export async function syncMarketplace(env){
 const db=env.DB,now=Date.now()
 await expireUnpaidDrafts(env,now).catch(()=>console.warn('Draft expiry deferred.'))
 await pruneMarketVideos(env,now).catch(()=>console.warn('Task video cleanup deferred.'))
 await pruneAttachments(env,now).catch(()=>console.warn('Task attachment cleanup deferred.'))
 await db.prepare('DELETE FROM market_rate WHERE until_ms<?').bind(now).run()
 await expireMarketClaims(db)
 await purgeMarketProof(db,now).catch(()=>console.warn('Poster proof cleanup deferred.'))
 const rows=(await db.prepare("SELECT d.task,d.amount,d.expiry,d.state FROM market_deposits d LEFT JOIN market_sync s ON d.task=s.task WHERE d.state!='funded' AND coalesce(s.next_check,0)<=? ORDER BY coalesce(s.next_check,0) LIMIT 4").bind(now).all()).results
 for(const d of rows){await db.prepare('INSERT INTO market_sync(task,next_check) VALUES(?,?) ON CONFLICT(task) DO UPDATE SET next_check=excluded.next_check').bind(d.task,now+(d.state==='open'&&d.expiry*1000<now?3600000:60000)).run()
 try{await requesterDeposit(env,d.task,d.amount,{create:false})}catch{console.warn('Marketplace payment check deferred.')}}
}
