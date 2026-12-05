// A published task has one paid completion. The task owner and the submitting
// worker may read that completion. Public responses never include evidence.
import {placements,placement} from './posters.js'
import {requirePayouts} from './payout-access.js'
const posterLifetime=48*60*60*1000
const lifetime = 30 * 60 * 1000
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
export async function expireMarketClaims(db, now=Date.now(), task=null){
 if(task) {
  await db.prepare("UPDATE market_attempts SET state='expired',decided=? WHERE task=? AND state='claimed' AND expires<=?").bind(now,task,now).run()
 } else {
  const exists=await db.prepare("SELECT 1 AS due FROM market_attempts WHERE state='claimed' AND expires<=? LIMIT 1").bind(now).first()
  if(exists)await db.prepare("UPDATE market_attempts SET state='expired',decided=? WHERE id IN (SELECT id FROM market_attempts WHERE state='claimed' AND expires<=? ORDER BY expires LIMIT 100)").bind(now,now).run()
 }
}
async function workView(db,c,task){
 const t=await db.prepare('SELECT owner,state,reward,poster,EXISTS(SELECT 1 FROM market_removals WHERE task=t.id) AS removed FROM market_tasks t WHERE id=?').bind(task).first()
 if(!t||(t.state==='draft'&&t.owner!==c.id))c.fail(404,'Task not found.')
 const owner=t.owner===c.id
 const q=owner
  ? db.prepare("SELECT id,worker,state,expires,answer FROM market_attempts WHERE task=? ORDER BY created DESC,rowid DESC LIMIT 1").bind(task)
  :c.id?db.prepare("SELECT id,worker,state,expires,answer FROM market_attempts WHERE task=? AND worker=? ORDER BY created DESC,rowid DESC LIMIT 1").bind(task,c.id):null
 const a=q?await q.first():null
 const active=!!a&&['claimed','submitted','accepted'].includes(a.state)
 const v={role:owner?'requester':a?'worker':'visitor',state:t.removed&&t.state==='published'?'removed':t.state,mine:!!(a&&a.worker===c.id&&active),reward:t.reward}
 if(t.poster){
  const rule=JSON.parse(t.poster);v.required=rule.count
  if(owner||v.mine)v.placements=a?await placements(db,a.id):[]
 }
 if(a?.state==='claimed')v.claimExpires=a.expires
 if(a&&['submitted','accepted','rejected'].includes(a.state))v.submission={id:a.id,text:a.answer,state:({submitted:'pending',accepted:'accepted',rejected:'declined'})[a.state]}
 return v
}
function changed(r){return Number(r?.meta?.changes)>0}
export async function marketWork(req,env,c,task,action){
 if(!uuid.test(task))c.fail(404,'Task not found.')
 const db=env.DB,now=Date.now()
 if(action==='work'&&req.method==='GET'){
  await expireMarketClaims(db,now,task)
  return c.json(await workView(db,c,task))
 }
 if(action==='placement'&&req.method==='POST'){
  const t=await db.prepare('SELECT poster FROM market_tasks WHERE id=?').bind(task).first()
  if(!t?.poster)c.fail(404,'Poster task not found.')
  const replayed=await placement(req,env,c,task,JSON.parse(t.poster))
  return c.json({...await workView(db,c,task),...(replayed?{replayed:true}:{})},replayed?200:201)
 }
 if(req.method!=='POST'||!['claim','submit','review'].includes(action))c.fail(405,'Unsupported request.')
 if(req.headers.get('origin')!==new URL(req.url).origin)c.fail(403,'Same-origin request required.')
 if(!c.id)c.fail(401,'Start a worker session first.')
 const x=await c.body(req,action==='submit'?20000:512)
 await expireMarketClaims(db,now,task)
 const view=await workView(db,c,task)
 if(action==='claim'){
  if(view.role==='requester')c.fail(403,'You cannot claim your own task.')
  if(view.mine)return c.json(view)
  if(view.state!=='published')c.fail(409,'This task is no longer available.')
  // H3: a new claim needs a working withdrawal route. Fails closed.
  await requirePayouts(c.payoutsReady,c.fail)
  try {
   await db.prepare("INSERT INTO market_attempts(id,task,worker,state,created,expires) VALUES(?,?,?,'claimed',?,?)").bind(crypto.randomUUID(),task,c.id,now,now+(view.required?posterLifetime:lifetime)).run()
  }catch(e){
   const message=String(e)+' '+e?.cause
   if(/unique|task not available|finish an open claim/i.test(message)){
    const latest=await workView(db,c,task)
    if(latest.mine)return c.json(latest)
    c.fail(409,/finish an open claim/i.test(message)?'Finish one of your three open claims first.':'Another worker has claimed this task.')
   }
   throw e
  }
 }else if(action==='submit'){
  const text=typeof x?.text==='string'?x.text.trim():''
  if(!text||text.length>4000)c.fail(400,'Describe the completed work in 1 to 4,000 characters.')
  if(!view.mine)c.fail(409,'Claim this task first. Expired claims reopen for other workers.')
  if(view.submission){
   if(view.submission.text===text)return c.json(view)
   c.fail(409,'You already submitted a different answer.')
  }
  if(view.required&&view.placements?.length!==view.required)c.fail(409,'Add all '+view.required+' distinct placement photos before submitting.')
  const r=await db.prepare("UPDATE market_attempts SET state='submitted',answer=?,submitted=? WHERE task=? AND worker=? AND state='claimed' AND expires>?").bind(text,now,task,c.id,now).run()
  if(!changed(r)){
   const latest=await workView(db,c,task)
   if(latest.mine&&latest.submission?.text===text)return c.json(latest)
   c.fail(409,'This claim is no longer available.')
  }
 }else{
  if(view.role!=='requester')c.fail(403,'Only the requester can review work.')
  if(!uuid.test(x?.submission)||!['accept','reject'].includes(x?.decision))c.fail(400,'Select the current submission and a review decision.')
  const next=x.decision==='accept'?'accepted':'rejected'
  const r=await db.prepare("UPDATE market_attempts SET state=?,decided=? WHERE id=? AND task=? AND state='submitted' AND EXISTS(SELECT 1 FROM market_tasks WHERE id=? AND owner=? AND state='submitted')").bind(next,now,x.submission,task,task,c.id).run()
  if(!changed(r)){
   const old=await db.prepare('SELECT state FROM market_attempts WHERE id=? AND task=?').bind(x.submission,task).first('state')
   if(old!==next)c.fail(409,'The submission has changed. Refresh before reviewing.')
  }
 }
 return c.json(await workView(db,c,task))
}
