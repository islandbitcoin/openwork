import {DatabaseSync} from 'node:sqlite'
import fs from 'node:fs'
import worker from '../../src/worker.js'
// Audit H2: a recovery restore is a new browser credential. It spends the code and
// signs out every Nostr grant and challenge until the signer signs again.
// `given`: a database that already holds every migration (and, for a withdrawal, a funded wallet).
export async function recoveryFixture(given){
 const {createHash}=await import('node:crypto'),{schnorr}=await import('@noble/curves/secp256k1.js'),{bech32}=await import('@scure/base')
 const db=given||new DatabaseSync(':memory:')
 if(!given)for(const f of fs.readdirSync(new URL('../../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())
  db.exec(fs.readFileSync(new URL('../../migrations/'+f,import.meta.url),'utf8'))
 const key=()=>schnorr.utils.randomSecretKey(),hex=secret=>Buffer.from(schnorr.getPublicKey(secret)).toString('hex')
 const npub=secret=>bech32.encode('npub',bech32.toWords(schnorr.getPublicKey(secret)))
 const admin=key(),campaign=key(),additional=key()
 // Like bind(), plus read batches, which the job dashboard uses.
 const read=sql=>/^\s*(select|with)\b/i.test(sql)
 const DB={async batch(q){db.exec('BEGIN');try{const out=q.map(s=>s.step());db.exec('COMMIT');return out}catch(e){db.exec('ROLLBACK');throw e}},prepare(sql){
  const st=db.prepare(sql),b=(...v)=>({bind:b,first:async k=>{const r=st.get(...v);return k?(r?.[k]??null):r||null},all:async()=>({results:st.all(...v)}),
   run:async()=>({meta:{changes:st.run(...v).changes}}),step:()=>read(sql)?{results:st.all(...v),meta:{}}:{results:[],meta:{changes:st.run(...v).changes}}})
  return b()}}
 const env={DB,LIVE_PAYMENTS:'on',PLANNER_ENABLED:'1',CAMPAIGN_ENABLED:'1',WORLD_MAP_REVIEWER_NPUB:npub(admin),
  CARACAS_REVIEWER_NPUB:npub(campaign),CARACAS_ADDITIONAL_REVIEWER_NPUB:npub(additional)},origin='https://test.invalid'
 const call=(path,cookie='',data)=>worker.fetch(new Request(origin+'/api/'+path,{method:data?'POST':'GET',
  headers:{cookie,origin,'content-type':'application/json','x-ow-work-enabled':'yes'},body:data?JSON.stringify(data):undefined}),env)
 const session=async()=>(await call('session','',{})).headers.get('set-cookie').split(';')[0]
 const challenge=async(cookie,prefix='nostr/')=>(await call(prefix+'challenge',cookie,{})).json()
 const sign=(event,secret)=>{
  event.pubkey=hex(secret)
  event.id=createHash('sha256').update(JSON.stringify([0,event.pubkey,event.created_at,event.kind,event.tags,event.content])).digest('hex')
  event.sig=Buffer.from(schnorr.sign(Buffer.from(event.id,'hex'),secret)).toString('hex')
  return {event}
 }
 // The last key that signed in personally on each cookie: the person at that browser.
 const signers=new Map()
 const login=async(cookie,secret,prefix='nostr/')=>{
  const s=(await call(prefix+'login',cookie,sign(await challenge(cookie,prefix),secret))).status
  if(s===200&&prefix==='nostr/')signers.set(cookie,secret)
  return s
 }
 // A withdrawal as the screen sends it: `secret` (by default the last personal signer of
 // this cookie) signs a fresh /api/wallet/pay-challenge with ['invoice', SHA-256 of the
 // invoice] and, when given, ['amount', amount]. With no signer, or when the challenge is
 // refused, the body carries no event. `template` signs that challenge instead; `edit`
 // changes the event before signing. The response carries `sent`, the body, for replays.
 // The suite's "withdraws": a body past every gate stops at invoice validation (400).
 const withdraw=async(cookie,{secret=signers.get(cookie),invoice='not-an-invoice',amount,template,edit=e=>e}={})=>{
  const data={invoice,...(amount===undefined?{}:{amount})}
  const t=secret&&(template??await(await call('wallet/pay-challenge',cookie,{})).json())
  if(t?.tags){
   const h=createHash('sha256').update(String(invoice)).digest('hex')
   data.event=sign(edit({...t,tags:[...t.tags,['invoice',h],...(amount===undefined?[]:[['amount',String(amount)]])]}),secret).event
  }
  const r=await call('wallet/pay',cookie,data);r.sent=data;return r
 }
 const status=async cookie=>(await call('nostr/status',cookie)).json()
 const workerOf=()=>db.prepare('SELECT id FROM workers ORDER BY rowid DESC').get().id
 const earn=(id,n)=>{
  db.exec("UPDATE missions SET budget=budget+10 WHERE id='place'")
  db.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES(?,?,'place',10,0,'{}',?)").run('earned-'+n,id,'proof-'+n)
  db.prepare("UPDATE submissions SET state='accepted' WHERE id=?").run('earned-'+n)
 }
 const restore=async code=>{const r=await call('recovery/restore','',{code});return {status:r.status,cookie:r.headers.get('set-cookie')?.split(';')[0]}}
 // An enrolled worker's code needs `secret`, the enrolled key, to sign the save challenge.
 const saveCode=async(cookie,secret)=>{
  const data=secret?sign(await(await call('recovery/challenge',cookie,{})).json(),secret):{}
  return (await(await call('recovery/save',cookie,data)).json()).code
 }
 const row=(table,id)=>({...db.prepare('SELECT pubkey,nonce,deadline,until_ms FROM '+table+' WHERE worker=?').get(id)})
 // The job dashboard's campaign summary needs a funded campaign; only its sign-in gate matters here.
 const adminJobs=async(cookie,body)=>{env.CAMPAIGN_ENABLED='0';try{const r=await call('admin/jobs',cookie);return body?r.json():r.status}finally{env.CAMPAIGN_ENABLED='1'}}
 return {db,env,call,adminJobs,session,challenge,sign,login,withdraw,status,workerOf,earn,restore,saveCode,row,key,hex,admin,campaign,additional}
}
