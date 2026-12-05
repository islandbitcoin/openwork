// Operator activation is explicit. No flag, rate polling or requester payment tops up the wallet.
import {lockedDeposit} from './market-pay.js'
import {payoutsReady,isReady,paymentsOn,PAYMENTS_OFF} from './payout-access.js'
const ID='venue-caracas-60-v1'
const priceFeeds=['https://api.exchange.coinbase.com/products/BTC-USD/ticker','https://api.kraken.com/0/public/Trades?pair=XBTUSD&count=1']
const problem=(msg,status=503)=>{throw Object.assign(new Error(msg),{status})}
function cents(raw){
 if(typeof raw!=='string'||!/^\d{1,9}(?:\.\d{1,10})?$/.test(raw))problem('Invalid BTC/USD price.')
 const [whole,fraction='']=raw.split('.')
 // Both sources quote USD cents or tenths. Keep a cents snapshot and refuse
 // silently rounding an exchange quote seen at sub-cent precision.
 if(/[1-9]/.test(fraction.slice(2)))problem('Unsupported BTC/USD precision.')
 const c=Number(whole)*100+Number(fraction.slice(0,2).padEnd(2,'0'))
 if(c<100000||c>10000000000)problem('BTC/USD price outside supported range.')
 return c
}
export async function campaignRate({fetcher=(...a)=>fetch(...a),now=Date.now}={}){
 const [a,b]=await Promise.all(priceFeeds.map(async url=>{
  const source=url.includes('coinbase')?'Coinbase':'Kraken',ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),6000)
  try{
   const r=await fetcher(url,{headers:{accept:'application/json','cache-control':'no-cache'},redirect:'manual',signal:ctrl.signal})
   if(!r.ok)problem(source+' BTC/USD price returned '+r.status+'.')
   return await r.json()
  }catch(e){if(e?.status)throw e;problem(source+' BTC/USD request failed ('+e.name+' '+String(e.message).slice(0,100)+').')}finally{clearTimeout(timer)}
 }))
 const trades=b?.result?.XXBTZUSD
 if(!Array.isArray(b?.error)||b.error.length||!Array.isArray(trades)||!trades.length)problem('Kraken price unavailable.')
 const last=trades[trades.length-1],stamp=now(),coinAt=Date.parse(a.time),krakenAt=Math.floor(last[2]*1000)
 for(const t of [coinAt,krakenAt])if(!Number.isSafeInteger(t)||stamp-t>120000||stamp-t< -5000)problem('BTC/USD trade timestamp is stale.')
 const c=cents(a.price),k=cents(last[0]);if(Math.abs(c-k)*100>Math.min(c,k))problem('BTC/USD exchanges differ by more than 1%.')
 // Integer cents. Round the authorized ceiling down, each worker's dollar up, once.
 const divisor=BigInt(c+k),unitSats=Number((20000000000n+divisor-1n)/divisor)
 return {stamp,coinAt,krakenAt,c,k,unitSats,totalSats:50*unitSats,bundleSats:Number((1200000000000n+divisor-1n)/divisor),cap:Number(20000000000000n/divisor)}
}
export async function activateWalletLimit(env,options={}){
 if(env.CAMPAIGN_ENABLED!=='1')problem('Campaign activation is disabled.')
 const db=env.DB,read=()=>db.prepare('SELECT activated,cap FROM wallet_limits WHERE id=1').first()
 const saved=await read();if(saved)return saved
 const p=await campaignRate(options)
 await db.prepare('INSERT INTO wallet_limits(id,activated,coin_cents,kraken_cents,coin_at,kraken_at,cap) VALUES(1,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING')
 .bind(p.stamp,p.c,p.k,p.coinAt,p.krakenAt,p.cap).run()
 return read()
}
async function readBundle(env){
 const row=await env.DB.prepare("SELECT p.unit_sats,p.total_sats,d.state,d.expiry FROM bundle_price p LEFT JOIN bundle_deposits d ON d.task='venue-caracas-60-v1' WHERE p.id=1").first()
 const status=row?.state==='funded'?'funded':row?.state==='open'?'unpaid':row?'confirming':env.CAMPAIGN_ENABLED==='1'?'unpaid':'disabled'
 const unitSats=row?.unit_sats??null,totalSats=row?.total_sats??null
 const campaignSats=unitSats===null?null:50*unitSats,feeSats=unitSats===null?null:totalSats-51*unitSats
 return {status,unitSats,totalSats,campaignSats,demoSats:unitSats,feeSats,
  campaignPrincipalSats:campaignSats,demoPrincipalSats:unitSats,feePoolSats:feeSats,invoiceSats:totalSats,hasInvoice:!!row?.state}
}
export async function fundingState(env){
 const {status,unitSats,campaignSats}=await readBundle(env)
 const mission=status==='funded'?await env.DB.prepare("SELECT budget+reward*(SELECT count(*) FROM campaign_credit) AS budget FROM missions WHERE id='campaign:caracas-50-v1'").first():null
 return {status,unitSats,totalSats:mission?.budget??campaignSats}
}
// The operator creates the only provider invoice. The insert also reserves the authorized
// total before the mint is contacted. After a lost creation response, never create a second
// invoice. A frozen intent must be reconciled privately with Forge.
export async function campaignCheckout(env,{create=false,walletFactory,now=Date.now,fetcher}={}){
 let {hasInvoice,...b}=await readBundle(env)
 if(b.status==='funded'||!create&&b.totalSats===null)return b
 let issuer=false
 if(b.totalSats===null){
  if(env.CAMPAIGN_ENABLED!=='1')problem('Checkout is disabled.')
  // A NEW bundle invoice needs payments switched on. An existing one keeps syncing.
  if(!paymentsOn(env))problem(PAYMENTS_OFF)
  const db=env.DB
  if(!await db.prepare('SELECT cap FROM wallet_limits WHERE id=1').first())problem('Activate the spending ceiling first.')
  const p=await campaignRate({now,fetcher})
  if(p.bundleSats<=51*p.unitSats)problem('This exchange rate leaves no fee reserve.')
  const claim=await db.prepare('INSERT INTO bundle_price(id,created,coin_at,kraken_at,coin_cents,kraken_cents,unit_sats,total_sats) VALUES(1,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING RETURNING id')
    .bind(p.stamp,p.coinAt,p.krakenAt,p.c,p.k,p.unitSats,p.bundleSats).first()
  issuer=!!claim;({hasInvoice,...b}=await readBundle(env))
 }
 if(!issuer&&!hasInvoice)return b
 const result=await lockedDeposit(env,ID,b.totalSats,{create:issuer,unitSats:b.unitSats,walletFactory,now})
 return {...b,...result}
}
// 0013 guards this table against unauthorized captures. An idempotent replay is allowed
// for the original worker only. Always run after approving the capture in the same D1 batch.
export function campaignCredit(db,captureId){
 return db.prepare("INSERT INTO campaign_credit(capture,worker,at) SELECT id,worker,unixepoch()*1000 FROM caracas_captures c WHERE id=? AND state='approved' AND NOT EXISTS(SELECT 1 FROM campaign_credit WHERE capture=c.id AND worker=c.worker) ON CONFLICT(capture) DO NOTHING").bind(captureId)
}

export async function finalPosterFunding(env,{create=false,...deps}={}){
 const db=env.DB;
 if(!create&&!await db.prepare("SELECT 1 FROM poster_topup WHERE state!='funded'").first())return;
 const b=await readBundle(env);if(b.status!=='funded')problem('Original campaign must be funded first.')
 return lockedDeposit(env,'venezuela-final-100',100*b.unitSats,{...deps,unitSats:b.unitSats,create})
}

export async function expandTo250(env,deps={}){
 const db=env.DB
 if(!await db.prepare("SELECT 1 FROM poster_250_intent WHERE NOT EXISTS(SELECT 1 FROM poster_250 WHERE state='funded')").first())return
 const b=await readBundle(env)
 if(b.status!=='funded'||!await db.prepare("SELECT 1 FROM poster_topup WHERE state='funded'").first())problem('Previous 150 posters must be funded.')
 // H3: a NEW expansion invoice waits for a working withdrawal route (fails closed).
 // An invoice that already exists keeps syncing.
 if(!await db.prepare('SELECT 1 FROM poster_250').first()&&!await isReady(deps.payoutsReady??(()=>payoutsReady(env))))return
 return lockedDeposit(env,'venezuela-next-100',100*b.unitSats,{...deps,unitSats:b.unitSats,create:true})
}
