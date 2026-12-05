import {campaignRate} from './campaign-pay.js'
import {lockedDeposit} from './market-pay.js'
import {readPosterCapture} from './posters.js'
import {locationResult} from '../public/venue.js'
import {judgePoster} from './poster-vision.js'
import {rewardSettlements} from './reward-settlements.js'
import {paymentsOn,PAYMENTS_OFF} from './payout-access.js'
const fail=(code,text)=>{throw Object.assign(Error(text),{status:code})}
const q=(db,sql,...a)=>a.length?db.prepare(sql).bind(...a):db.prepare(sql)
const ttl=15*60000
export async function roomFunding(env,create=false,options={}){
 const db=env.DB,read=()=>q(db,'SELECT * FROM room_price').first()
 // A NEW room invoice needs payments switched on. An existing one keeps syncing.
 if(create&&!paymentsOn(env)&&!await q(db,"SELECT 1 FROM room_deposits WHERE task='room-posters-25-v1'").first())fail(503,PAYMENTS_OFF)
 let p=await read();
 if(create&&!p){const r=await campaignRate(options);await q(db,'INSERT INTO room_price VALUES(1,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING RETURNING id',r.stamp,r.coinAt,r.krakenAt,r.c,r.k,r.unitSats,25*r.unitSats+1600).first();p=await read()}
 if(!p)return {status:'unfunded'};
 const res=await lockedDeposit(env,'room-posters-25-v1',p.total_sats,{...options,create,unitSats:p.unit_sats})
 return {...res,unitSats:p.unit_sats,total:p.total_sats,feeReserve:1600}
}
export async function roomStatus(db,id,now=Date.now()){
 const funded=!!await q(db,"SELECT 1 FROM room_deposits WHERE state='funded'").first();
 const {n}=await q(db,'SELECT count(*) n FROM room_credits').first()
 const {held}=await q(db,'SELECT count(*) held FROM room_seats WHERE until_ms>?',now).first()
 return {funded,credited:n,remaining:funded?Math.max(0,25-n-held):0,unitSats:(await q(db,'SELECT unit_sats FROM room_price').first())?.unit_sats??null,mine:id?!!await q(db,'SELECT 1 FROM room_credits WHERE worker=?',id).first():false,holdUntil:id?(await q(db,'SELECT until_ms FROM room_seats WHERE worker=? AND until_ms>?',id,now).first())?.until_ms??null:null}
}
export async function roomWork(env,id,op,x,{judge=judgePoster,now=Date.now}={}){
 const db=env.DB,t=now(),pin=await q(db,'SELECT lat,lng,radius FROM caracas_demo_venue WHERE id=1').first()
 if(locationResult({position:x,takenAt:x.takenAt},t,pin)!=='inside')fail(422,'Take the photo inside the hackathon venue with a recent, precise location.')
 const status=await roomStatus(db,id,t);if(status.mine)return {credited:true,earnedSats:status.unitSats,already:true}
 if(!status.funded)fail(409,'The room rewards are not funded yet.')
 if(op==='claim'){
  const seat=await q(db,`INSERT INTO room_seats(worker,until_ms) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM room_credits WHERE worker=?) AND
   (SELECT count(*) FROM room_credits)+(SELECT count(*) FROM room_seats WHERE worker!=? AND until_ms>?)<25
   ON CONFLICT(worker) DO UPDATE SET until_ms=excluded.until_ms RETURNING until_ms`,id,t+ttl,id,id,t).first()
  if(!seat)fail(409,'All 25 rewards are claimed or reserved.');return {holdUntil:seat.until_ms}
 }
 if(x.aiConsent!==true)fail(400,'Confirm photo review.')
 const {bytes,digest}=await readPosterCapture(x,fail,{confirmSite:false})
 if(await q(db,'SELECT 1 FROM room_credits WHERE digest=?',digest).first())fail(409,'This photo was already used. Take your own photo.')
 if(!await q(db,'UPDATE room_seats SET tries=tries+1 WHERE worker=? AND until_ms>? AND tries<16 RETURNING worker',id,t).first())fail(409,'Reserve a room reward first, or check your review limit.')
 const result=await judge(env,bytes)
 if(result.status!=='pass')return {credited:false,status:result.status,reason:result.reason}
 const end=now();const saved=await q(db,'INSERT INTO room_credits(worker,digest,at) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM room_seats WHERE worker=? AND until_ms>=?) ON CONFLICT DO NOTHING RETURNING worker',id,digest,end,id,end).first()
 if(!saved&&!await q(db,'SELECT 1 FROM room_credits WHERE worker=?',id).first())fail(409,'Reservation expired or this photo has already earned a reward.')
 return {credited:true,earnedSats:status.unitSats}
}
const campaignPosters=`WITH ${rewardSettlements}, completed AS (
 SELECT k.capture AS id,k.at,l.amount AS sats,m.lat,m.lng,
 l.withdrawn AS withdrawnSats,
 CASE WHEN l.withdrawn=l.amount THEN 'paid' WHEN l.withdrawn>0 THEN 'partial' ELSE 'credited' END AS status
 FROM campaign_credit k JOIN resolved_rewards l ON l.id='campaign:'||k.capture
 LEFT JOIN poster_map_cells m ON m.capture=k.capture)`
export async function completedPosters(db){
 return (await q(db,`${campaignPosters} SELECT * FROM completed ORDER BY at DESC,id`).all()).results
}

export async function completedPosterMap(db){
 // The durable campaign cells are already rounded to one decimal degree. Keep
 // missing locations as null, and omit the ledger's chronological order.
 return (await q(db,`${campaignPosters} SELECT lat,lng,status FROM completed ORDER BY lat,lng,status`).all()).results
}
