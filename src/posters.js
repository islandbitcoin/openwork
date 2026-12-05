// Only the target areas supplied in the brief are public. Submitted positions
// stay server-side; the requester and assigned worker receive proof IDs.
import {insideCaracas,insideVenezuela,venezuelaPosterIssue} from '../public/poster-geo.js'
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const goodCoord=(v,max)=>Number.isFinite(v)&&Math.abs(v)<=max
export function posterConfig(p,file,link,fail){
 if(p===undefined||p===null)return null
 if(Array.isArray(p)||typeof p!=='object'||typeof p.requester!=='string'||!p.requester.trim()||p.requester.trim().length>100||/[\u0000-\u001f\u007f]/.test(p.requester))fail(400,'Enter the requester name (up to 100 characters).')
 if(!link&&!(file?.mime==='application/pdf'||file?.mime?.startsWith('image/')))fail(400,'Attach a poster image or PDF, or provide an HTTPS link to the design.')
 const count=p.count===undefined?10:p.count
 if(!Number.isInteger(count)||count<1||count>50)fail(400,'Choose 1 to 50 poster placements.')
 if(p.city!==undefined&&!['caracas','venezuela'].includes(p.city))fail(400,'Choose Caracas, Venezuela, or specific areas on the map.')
 const city=p.city==='caracas'||p.city==='venezuela',areas=p.areas??[]
 if(!Array.isArray(areas)||areas.length>10||(!city&&!areas.length))fail(400,'Choose Caracas, Venezuela, or 1 to 10 target areas.')
 const clean=areas.map(a=>{
  if(!a||!goodCoord(a.lat,90)||!goodCoord(a.lng,180)||!Number.isFinite(a.radius)||a.radius<25||a.radius>50000)fail(400,'Each target area needs coordinates and a radius from 25 to 50,000 metres.')
  return {lat:a.lat,lng:a.lng,radius:a.radius}
 })
 return {requester:p.requester.trim(),count,areas:clean,...(city?{city:p.city}:{})}
}
export function metres(a,b){
 const rad=n=>n*Math.PI/180
 const h=Math.sin(rad(b.lat-a.lat)/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(b.lat))*Math.sin(rad(b.lng-a.lng)/2)**2
 return 12742000*Math.asin(Math.sqrt(Math.min(1,h)))
}
export function posterInside(rule,spot){
 return rule.city==='venezuela'?insideVenezuela(spot.lat,spot.lng,spot.accuracy):rule.city==='caracas'?insideCaracas(spot.lat,spot.lng,spot.accuracy):rule.areas.some(a=>metres(a,spot)+spot.accuracy<=a.radius)
}
// Browser canvas produces an 8-bit JPEG. Strip comments and application
// metadata, including EXIF, before hashing or serving the private receipt.
function jpegBytes(s,fail){
 const bad=()=>fail(400,'Take a fresh JPEG photo up to 1 MiB.')
 if(typeof s!=='string'||!s.length||s.length%4||s.length>1398104||!/^[A-Za-z0-9+/]+={0,2}$/.test(s))bad()
 return canonicalPosterJpeg(Uint8Array.from(atob(s),x=>x.charCodeAt(0)),bad)
}
export function canonicalPosterJpeg(b,bad){
 if(!(b instanceof Uint8Array)||b.length<16||b.length>1048576||b[0]!==255||b[1]!==216)bad()
 const chunks=[b.subarray(0,2)];let i=2,frame=false,scan=false,end=false
 while(i<b.length){
  const start=i;if(b[i++]!==255)bad();while(b[i]===255)i++
  const marker=b[i++]
  if(marker===217){if(i!==b.length||!frame||!scan)bad();chunks.push(b.subarray(start,i));end=true;break}
  if(!marker||marker===216||marker>=208&&marker<=215||i+2>b.length)bad()
  const len=b[i]*256+b[i+1];if(len<2||i+len>b.length)bad()
  if([192,193,194].includes(marker)){
   if(frame||len<11||b[i+2]!==8)bad()
   const height=b[i+3]*256+b[i+4],width=b[i+5]*256+b[i+6],components=b[i+7];
   if(!width||!height||width*height>16000000||![1,3,4].includes(components)||len!==8+3*components)bad()
   frame=true
  }
  const clean=!(marker>=224&&marker<=239||marker===254)
  if(marker===218){
   if(!frame||len<6)bad();scan=true;i+=len
   const entropyStart=i
   while(i+1<b.length){
    if(b[i]!==255){i++;continue}
    if(b[i+1]===0||(b[i+1]>=208&&b[i+1]<=215)){i+=2;continue}
    if(b[i+1]===255){i++;continue}
    break
   }
   if(i===entropyStart)bad()
   chunks.push(b.subarray(start,i));continue
  }
  i+=len;if(clean)chunks.push(b.subarray(start,i))
 }
 if(!end)bad()
 const out=new Uint8Array(chunks.reduce((n,v)=>n+v.length,0));let n=0
 for(const v of chunks){out.set(v,n);n+=v.length}return out
}
async function hash(bytes){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('')}
// Shared by both whole-job and per-placement reward policies. This has no
// ownership, funding or reward side effects. Never send the coordinates back
// in a public receipt. The caller must also atomically guard the seen-set and
// enforce a unique digest in its persistence transaction.
export async function readPosterCapture(x,fail,{confirmSite=true}={}){
 if(confirmSite&&x.permitted!==true)fail(400,'Confirm you have permission to post at this location.')
 if(!goodCoord(x.lat,90)||!goodCoord(x.lng,180)||!Number.isFinite(x.accuracy)||x.accuracy<=0||x.accuracy>100)fail(422,'Wait for a location fix accurate to 100 metres or better.')
 if(!Number.isSafeInteger(x.takenAt))fail(422,'Take a fresh photo at the placement.')
 const bytes=jpegBytes(x.jpeg,fail),digest=await hash(bytes)
 return {bytes,digest}
}
export function verifyPosterCapture(rule,x,seen,{now,opens,closes},fail){
 if(!Number.isFinite(now)||!Number.isFinite(opens)||!Number.isFinite(closes)||now>=closes)
  fail(409,'This poster task is no longer open.')
 if(!Number.isSafeInteger(x.takenAt)||x.takenAt<opens||x.takenAt>=closes||x.takenAt<now-600000||x.takenAt>now+30000)
  fail(422,'Take a fresh photo at the placement after claiming the task.')
 if(!goodCoord(x.lat,90)||!goodCoord(x.lng,180)||!Number.isFinite(x.accuracy)||x.accuracy<=0||x.accuracy>100)
  fail(422,'Wait for a location fix accurate to 100 metres or better.')
 if(rule.city==='venezuela'){const issue=venezuelaPosterIssue(x.lat,x.lng,x.accuracy);if(issue)fail(422,issue)}
 else if(!posterInside(rule,x))fail(422,'Your location and its accuracy range must fit inside the target area.')
 // A reference whose coordinates were purged is not a place: metres() would read
 // NULL as 0. It is skipped here, and the caller must not pass the photo
 // automatically when any reference was skipped (see inspect() in caracas.js).
 if(seen.some(p=>Number.isFinite(p.lat)&&Number.isFinite(p.lng)&&metres(p,x)<50+p.accuracy+x.accuracy))fail(422,'Move at least 50 metres from the other placement, allowing for GPS accuracy.')
}
// Retention period for marketplace poster proof. The owner reviews this at the
// product gate. Proof goes this long after the attempt is decided (accepted and
// paid, rejected, or expired). A submitted attempt is still under review and keeps
// everything. The attempt row and the earnings ledger are never touched.
export const MARKET_PROOF_RETENTION_MS=30*86400000
// The table requires a photo blob and coordinates, so purged proof keeps a fixed
// 16-byte zero placeholder, the coarse 0.1-degree map cell, the largest allowed
// accuracy and the capture day. The digest stays so a photo cannot be reused.
const purgedPhoto='zeroblob(16)'
export async function purgeMarketProof(db,now=Date.now(),limit=200){
 return (await db.prepare(`UPDATE market_placements SET jpeg=${purgedPhoto},lat=round(lat,1),lng=round(lng,1),accuracy=100,taken=taken-taken%86400000
  WHERE id IN (SELECT p.id FROM market_placements p JOIN market_attempts a ON a.id=p.attempt
   WHERE a.state IN ('accepted','rejected','expired') AND a.decided<? AND p.jpeg!=${purgedPhoto} LIMIT ?)`).bind(now-MARKET_PROOF_RETENTION_MS,limit).run()).meta.changes
}
export async function placements(db,attempt){
 const rows=await db.prepare(`SELECT id,jpeg=${purgedPhoto} AS purged FROM market_placements WHERE attempt=? ORDER BY uploaded,id`).bind(attempt).all()
 return rows.results.map(p=>p.purged?{id:p.id,purged:true}:{id:p.id})
}
export async function placement(req,env,c,task,rule){
 if(req.method!=='POST')c.fail(405,'Use POST.')
 if(req.headers.get('origin')!==new URL(req.url).origin)c.fail(403,'Same-origin request required.')
 if(!c.id)c.fail(401,'Open a worker session first.')
 const db=env.DB, a=await db.prepare("SELECT id,created,expires,state FROM market_attempts WHERE task=? AND worker=? AND state IN ('claimed','submitted','accepted') ORDER BY created DESC LIMIT 1").bind(task,c.id).first()
 if(!a)c.fail(409,'Claim this poster task before adding photos.')
 const x=await c.body(req,1401000)
 const {bytes,digest}=await readPosterCapture(x,c.fail)
 const checkReplay=async()=>{
  const p=await db.prepare('SELECT id,attempt,taken,lat,lng,accuracy FROM market_placements WHERE digest=?').bind(digest).first()
  if(!p)return false
  if(p.attempt===a.id&&p.taken===x.takenAt&&p.lat===x.lat&&p.lng===x.lng&&p.accuracy===x.accuracy)return true
  c.fail(409,'A repeat photo cannot count as another placement.')
 }
 if(await checkReplay())return true
 if(a.state!=='claimed'||Date.now()>=a.expires)c.fail(409,'Your poster claim is no longer open.')
 // Serialize geometry checks without relying on SQLite trig functions: rows are
 // append-only and the INSERT is conditional on the count used to test spacing.
 for(let n=0;n<12;n++){
  const now=Date.now()
  const rows=(await db.prepare('SELECT lat,lng,accuracy FROM market_placements WHERE attempt=?').bind(a.id).all()).results
  if(await checkReplay())return true
  if(rows.length>=rule.count)c.fail(409,'All required placement photos are already recorded.')
  verifyPosterCapture(rule,x,rows,{now,opens:a.created,closes:a.expires},c.fail)
  try{
   const r=await db.prepare("INSERT INTO market_placements(id,attempt,digest,lat,lng,accuracy,taken,uploaded,permitted,jpeg) SELECT ?,?,?,?,?,?,?,?,1,? WHERE (SELECT count(*) FROM market_placements WHERE attempt=?)=?").bind(crypto.randomUUID(),a.id,digest,x.lat,x.lng,x.accuracy,x.takenAt,now,bytes.buffer,a.id,rows.length).run()
   if(r.meta.changes===1)return false
  }catch(e){
   if(await checkReplay())return true
   if(/poster claim changed/i.test(String(e)+' '+e?.cause))c.fail(409,'The poster claim changed. Refresh before retrying.')
   throw e
  }
 }
 c.fail(409,'Another placement was saved at the same time. Retry this photo.')
}
export async function proof(req,db,c,task,id){
 if(req.method!=='GET'||!c.id||!uuid.test(id))c.fail(404,'Photo not found.')
 const row=await db.prepare("SELECT p.jpeg FROM market_placements p JOIN market_attempts a ON a.id=p.attempt JOIN market_tasks t ON t.id=a.task WHERE p.id=? AND t.id=? AND (t.owner=? OR (a.worker=? AND (a.state IN ('submitted','accepted') OR (a.state='claimed' AND a.expires>?)))) AND p.jpeg!="+purgedPhoto).bind(id,task,c.id,c.id,Date.now()).first()
 if(!row)c.fail(404,'Photo not found.')
 return new Response(new Uint8Array(row.jpeg),{headers:{'content-type':'image/jpeg','content-disposition':'inline; filename="placement.jpg"','cache-control':'private, no-store','content-security-policy':"sandbox; default-src 'none'",'x-content-type-options':'nosniff','cross-origin-resource-policy':'same-origin','referrer-policy':'no-referrer'}})
}
