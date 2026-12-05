import {lockedDeposit} from './market-pay.js'
import {payoutsReady,isReady} from './payout-access.js'
import {readPosterCapture} from './posters.js'
import {judgePoster} from './poster-vision.js'
import {locationResult} from '../public/venue.js'
export async function testerFunding(env,options={}){
 const p=await env.DB.prepare('SELECT unit FROM tester_price WHERE id=1').first()
 if(!p)return
 // H3: a NEW tester invoice waits for a working withdrawal route (fails closed),
 // as testimonial funding does. An invoice that already exists keeps syncing.
 if(!await env.DB.prepare("SELECT 1 FROM tester_deposit WHERE task='private-venue-ten-v1'").first()&&!await isReady(()=>payoutsReady(env)))return
 return lockedDeposit(env,'private-venue-ten-v1',10*p.unit,{...options,create:true,unitSats:p.unit})
}
export async function privateVenue(req,env,{id,json,fail,body,hash},judge=judgePoster){
 const db=env.DB,op=new URL(req.url).pathname.split('/').pop()
 if(!id)fail(403,'Use your private invitation on your phone.')
 if(op==='bind'&&req.method==='POST'){
 const x=await body(req,256);if(!/^[a-f0-9]{64}$/.test(x.key||''))fail(403,'Private invitation required.')
 await db.prepare('UPDATE tester_price SET worker=? WHERE id=1 AND worker IS NULL AND invite_hash=?').bind(id,await hash(x.key)).run()
 }
 const p=await db.prepare('SELECT unit FROM tester_price WHERE worker=?').bind(id).first()
 if(!p)fail(403,'Open the invitation in the browser you use for testing.')
 const funded=!!await db.prepare("SELECT 1 FROM tester_deposit WHERE state='funded'").first()
 const n=await db.prepare('SELECT count(*) n FROM tester_credits').first('n')
 if((op==='status'&&req.method==='GET')||(op==='bind'&&req.method==='POST'))return json({funded,remaining:10-n,unit:p.unit})
 if(req.method!=='POST'||op!=='photo')fail(404,'Not found.')
 return json(await privateVenuePhoto(env,id,await body(req,1410000),fail,judge))
}
export async function privateVenuePhoto(env,id,x,fail,judge=judgePoster){
 const db=env.DB,p=await db.prepare("SELECT unit FROM tester_price WHERE id=1 AND EXISTS(SELECT 1 FROM tester_deposit WHERE state='funded') AND (SELECT count(*) FROM tester_credits)<10").first()
 if(!p)fail(409,'No funded test reward is available.')
 const pin=await db.prepare('SELECT lat,lng,radius FROM caracas_demo_venue WHERE id=1').first()
 if(locationResult({position:x,takenAt:x.takenAt},Date.now(),pin)!=='inside')fail(422,'Take a fresh photo at the venue with precise location enabled.')
 if(x.aiConsent!==true)fail(400,'Confirm photo review.')
 const {bytes,digest}=await readPosterCapture(x,fail,{confirmSite:false})
 if(await db.prepare('SELECT 1 FROM tester_credits WHERE digest=? OR taken=?').bind(digest,x.takenAt).first())fail(409,'This photo already earned a reward.')
 const verdict=await judge(env,bytes);if(verdict.status!=='pass')return {credited:false,status:verdict.status,reason:verdict.reason}
 try{await db.prepare('INSERT INTO tester_credits VALUES(?,?,?)').bind(digest,id,x.takenAt).run()}catch(e){if(!/unique|repeated photo/i.test(String(e)+e.cause))throw e;fail(409,'Already used or no test reward remains.')}
 return {credited:true,status:'pass',earnedSats:p.unit}
}
