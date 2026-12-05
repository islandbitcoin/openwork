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
export async function signIn(panel,status,done,{local=false,create=false,remoteOnly=false}={}){
 const api=async(path,body)=>{const r=await fetch('/api/'+path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error('Sign-in failed.');return r.json()}
 async function authenticate(sign){await api('session',{});const req=await api('nostr/challenge',{});await api('nostr/login',{event:await sign(req)});await done()}
 try{
  if(local){
   const {localSigner}=await import('./local-account.js')
   const signer=await localSigner({create})
   if(!signer)throw Error('No saved account on this device.')
   await authenticate(signer.sign)
   return
  }
  status.textContent='Approve the request in your Nostr signer.'
  if(!remoteOnly&&window.nostr?.signEvent){await authenticate(e=>window.nostr.signEvent(e));return}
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
   await authenticate(e=>Promise.race([remote.signEvent(e),new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('Signature expired.')),115000)})]))
  }finally{clearTimeout(timeout);await remote.close()}
 }catch{panel.replaceChildren();status.textContent='Sign-in failed or expired. Try again.'}
}
