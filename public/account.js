export async function account(){
 const r=await fetch('/api/nostr/status',{cache:'no-store'});if(!r.ok)throw Error('Could not connect.')
 const data=await r.json(),link=document.querySelector('[data-account]')
 if(link){
  const full=data.signedIn?'You':'Sign in with Nostr'
  const from=['/league','/league/'].includes(location.pathname)&&location.hash==='#league'?'?from=league':location.pathname==='/dashboard'?'?from=task-map':['#leo-caracas','#poster-dashboard'].includes(location.hash)?'?from=poster-dashboard':location.hash==='#poster-map'?'?from=poster-map':location.hash==='#testimonial-reviews'?'?from=testimonial-reviews':''
  link.href=data.signedIn?'/league#you':'/league'+from+'#signin'
  link.setAttribute('aria-label',full)
  const long=link.querySelector('.account-full'),short=link.querySelector('.account-short')
  if(long&&short){long.textContent=full;short.textContent=data.signedIn?'You':'Sign in'}
  else link.textContent=full
 }
 const onHome=['','#home','#work'].includes(location.hash)
 const homeAction=document.querySelector('[data-home-sign-out]')
 if(homeAction){
  homeAction.hidden=!data.signedIn||!onHome
  configureSignOut(homeAction.querySelector('button'),homeAction.querySelector('[role="status"]'))
 }
 const earningsSetup=document.querySelector('[data-earnings-setup]')
 if(earningsSetup)earningsSetup.hidden=!onHome||data.earningsSetup!==true
 return data
}

export function configureSignOut(button,status){
 button.onclick=async()=>{
  button.disabled=true
  status.textContent=''
  try{
   const response=await fetch('/api/nostr/logout',{
    method:'POST',cache:'no-store',signal:AbortSignal.timeout(15000)
   })
   if(!response.ok)throw new Error()
   location.reload()
  }catch{
   status.textContent='Could not sign out. Try again.'
   button.disabled=false
  }
 }
}
const post=async(path,body)=>{const r=await fetch('/api/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error('Sign-in failed.');return r.json()}
// A personal sign-in with an event signer, without any screen of its own.
export async function authenticate(sign){await post('session',{});const req=await post('nostr/challenge',{});await post('nostr/login',{event:await sign(req)})}
export async function signIn(panel,status,done,options={}){
 try{await withSigner(panel,status,options,async sign=>{await authenticate(sign);await done()})}
 catch{panel.replaceChildren();status.textContent='Sign-in failed or expired. Try again.'}
}
// A local date that the language switch formats again (language.js, data-local-day).
export function localDay(ms){
 const t=document.createElement('time');t.dateTime=new Date(ms).toISOString();t.setAttribute('data-local-day','')
 t.textContent=new Intl.DateTimeFormat(document.documentElement.lang||'en',{year:'numeric',month:'long',day:'numeric'}).format(new Date(ms))
 return t
}
// The enrolled key stops a waiting payout key change with its signature alone: no cookie,
// no sign-in. Resolves to the number of changes stopped.
export async function keepPayoutKey(panel,status,options){
 return withSigner(panel,status,options,async sign=>{
  const event=await sign({kind:27235,created_at:Math.floor(Date.now()/1000),tags:[['u',location.origin+'/api/payout-key/keep'],['method','POST']],content:''})
  const r=await fetch('/api/payout-key/keep',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({event})})
  const j=await r.json().catch(()=>({}))
  if(!r.ok)throw Object.assign(Error(typeof j.error==='string'?j.error:'Invalid or expired signature.'),{status:r.status})
  return j.stopped
 })
}
// The short npub form the server shows (src/payout-key.js shortNpub), from 64 hex characters.
const CHARSET='qpzry9x8gf2tvdw0s3jn54khce6mua7l',GEN=[0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3]
export function shortNpub(hex){
 const words=[];let acc=0,bits=0
 for(const h of hex.match(/../g)){acc=((acc<<8)|parseInt(h,16))&0xffff;bits+=8;while(bits>=5){bits-=5;words.push((acc>>bits)&31)}}
 if(bits)words.push((acc<<(5-bits))&31)
 let chk=1
 for(const v of [3,3,3,3,0,14,16,21,2,...words,0,0,0,0,0,0]){const top=chk>>>25;chk=((chk&0x1ffffff)<<5)^v;for(let i=0;i<5;i++)if((top>>>i)&1)chk^=GEN[i]}
 chk^=1
 const npub='npub1'+[...words,...[0,1,2,3,4,5].map(i=>(chk>>>(5*(5-i)))&31)].map(x=>CHARSET[x]).join('')
 return npub.slice(0,12)+'…'+npub.slice(-6)
}
// This device's key, short form, or null; signing an unsent empty event asks nothing of the person.
async function localShortKey(){
 const {localSigner}=await import('./local-account.js'),saved=await localSigner()
 if(!saved)return null
 return shortNpub((await saved.sign({kind:27235,created_at:Math.floor(Date.now()/1000),tags:[],content:''})).pubkey)
}
// One withdrawal, signed by the account linked to the earnings (src/payout-key.js
// proveWithdrawal): a fresh challenge, then that account signs it with the invoice's
// SHA-256 and the amount. When this device holds the linked account (`linked`, the
// balance's short form) it signs here, inside the Withdraw tap; otherwise a Nostr signer
// approves it, once. Resolves to the pay answer; errors carry the server's text and status.
export async function signedWithdrawal(panel,status,invoice,amount,linked){
 let local=false
 try{local=!!linked&&await localShortKey()===linked}catch{}
 // Only the pay call's timeout means "payment status unknown" (withdraw.js); a slow challenge is a plain failure.
 const post=async(path,body)=>{
  const r=await fetch('/api/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(30000)})
   .catch(e=>{if(path!=='wallet/pay'&&e?.name==='TimeoutError')throw Error('Could not connect.');throw e})
  const j=await r.json().catch(()=>({error:'The server could not confirm the request.'}))
  if(!r.ok)throw Object.assign(Error(j.error||'Could not connect.'),{status:r.status,data:j})
  return j
 }
 return withSigner(panel,status,{local},async sign=>{
  const template=await post('wallet/pay-challenge',{})
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(invoice))),b=>b.toString(16).padStart(2,'0')).join('')
  const event=await sign({...template,tags:[...template.tags,['invoice',digest],['amount',String(amount)]]})
  return post('wallet/pay',{invoice,amount,event})
 })
}
// "Stop a change": the enrolled key signs on this device or in a Nostr signer. With `linked`
// (the account linked now, short form) it names that account and offers this device only
// when this device holds that account.
export function stopChangeControls({linked}={}){
 const wrap=document.createElement('div'),panel=document.createElement('div'),status=document.createElement('p'),choices=document.createElement('div')
 const make=(label,cls)=>{const b=document.createElement('button');b.type='button';b.className=cls;b.textContent=label;return b}
 const open=make('Stop a change','action secondary'),local=make('Confirm on this device','action secondary'),remote=make('Use a Nostr signer','action secondary')
 status.setAttribute('role','status');panel.className='profile-signer';choices.hidden=true;local.hidden=true
 if(linked){const who=document.createElement('p'),code=document.createElement('code');code.textContent=linked;who.append('To stop it, sign with this account: ',code);choices.append(who)}
 choices.append(local,remote);wrap.append(open,choices,panel,status)
 open.onclick=async()=>{
  open.hidden=true;choices.hidden=false
  try{
   if(linked){const mine=await localShortKey();local.hidden=mine!==linked}
   else{const {localSigner}=await import('./local-account.js');local.hidden=!await localSigner()}
  }catch{}
 }
 const run=options=>async()=>{
  local.disabled=remote.disabled=true;status.textContent=''
  try{
   const stopped=await keepPayoutKey(panel,status,options)
   panel.replaceChildren()
   status.textContent=stopped>0?'Stopped. The account linked to your earnings stays the same.':'No change was waiting for this account.'
  }catch(e){panel.replaceChildren();status.textContent=e.status?e.message:'Invalid or expired signature.'}
  finally{local.disabled=remote.disabled=false}
 }
 local.onclick=run({local:true});remote.onclick=run({})
 return wrap
}
// Shown in a browser whose cookie a recovery restore replaced (status sessionReplaced).
export function replacedNotice({at}){
 const box=document.createElement('div'),p=document.createElement('p')
 p.setAttribute('role','status')
 p.append('This browser was signed out on ',localDay(at),' because a recovery code was used. If that was not you, sign with the Nostr account linked to your earnings to stop any change.')
 box.append(p,stopChangeControls())
 return box
}
// The signer choice shared by sign-in, the payout key change and its stop:
// this device's key, a browser extension (NIP-07), or a remote signer by QR or Primal link.
// use(sign,publicKey) runs while the signer is connected; its result is returned and its errors thrown.
// publicKey() resolves the signer's key as 64 hex characters.
const hexKey=k=>{if(!/^[0-9a-f]{64}$/.test(k||''))throw Error('The signer did not share its public key.');return k}
// A signer with no key call (this device's key) signs an unsent, empty event; that asks nothing of the person.
const keyFromSigning=sign=>async()=>hexKey((await sign({kind:27235,created_at:Math.floor(Date.now()/1000),tags:[],content:''})).pubkey)
export async function withSigner(panel,status,{local=false,create=false,remoteOnly=false}={},use){
  if(local){
   const {localSigner}=await import('./local-account.js')
   const signer=await localSigner({create})
   if(!signer)throw Error('No saved account on this device.')
   return use(signer.sign,keyFromSigning(signer.sign))
  }
  status.textContent='Approve the request in your Nostr signer.'
  if(!remoteOnly&&window.nostr?.signEvent)return use(e=>window.nostr.signEvent(e),async()=>hexKey(await window.nostr.getPublicKey()))
  const {connect}=await import('./vendor/primal/primal.js'),{renderQR}=await import('./market-qr.js'),{uri,start}=connect()
  const link=document.createElement('a'),qr=document.createElement('canvas')
  link.className='action';link.href=uri.replace(/^nostrconnect:/,'primalconnect:');link.textContent='Open Primal'
  // Listen before exposing either the QR or the deep link. Some phones suspend
  // the browser as soon as the app opens. A QR render error must not cancel mobile sign-in.
  const waiting=start()
  if(remoteOnly){
   const actions=document.createElement('div'),appLink=document.createElement('a'),hint=document.createElement('p')
   actions.className='rv-signer-apps'
   appLink.className='action secondary';appLink.href=uri;appLink.textContent='Open another signer'
   qr.setAttribute('role','img');qr.setAttribute('aria-label','Nostr sign-in QR code')
   hint.textContent='Scan this code with a Nostr signer on another device.'
   actions.append(link,appLink)
   panel.replaceChildren(actions,hint,qr)
   status.textContent='Approve the request in your Nostr signer.'
  }else{
   panel.replaceChildren(link,qr)
   status.textContent='Open Primal on this phone or scan the QR with Primal on another device.'
  }
  void renderQR(qr,uri).catch(()=>qr.remove())
  const remote=await waiting
  let timeout
  try{
   const sign=e=>Promise.race([remote.signEvent(e),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Signature expired.')),115000)})])
   return await use(sign,typeof remote.getPublicKey==='function'?async()=>hexKey(await remote.getPublicKey()):keyFromSigning(sign))
  }finally{clearTimeout(timeout);await remote.close()}
}
