const host='brain.openwork.works'
const headers={'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff','x-robots-tag':'noindex','content-security-policy':"default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"}
const res=(body,status,type,extra={})=>new Response(body,{status,headers:{...headers,'content-type':type,...extra}})
const valid=(v,key)=>typeof key==='string'&&key.length===64&&v===key
const landingAssets=new Set(['/about','/about/','/about/landing.css','/about/landing.js','/about/media/fieldwork.webp','/about/media/geist.woff2','/about/media/Geist-OFL.txt'])
const readInvite=p=>p==='/join/caracas'||p==='/join/caracas/'||p==='/join/venezuela'||p==='/join/venezuela/'
export default {async fetch(request,env) {
 const u=new URL(request.url)
 if(u.hostname!==host)return res('Not found',404,'text/plain')
 if((u.pathname==='/report'||u.pathname==='/report/')&&['GET','HEAD'].includes(request.method))return res('',302,'text/plain',{location:'https://openwork-report.pages.dev/'})
 if((u.pathname==='/landing'||u.pathname==='/landing/')&&['GET','HEAD'].includes(request.method))u.pathname='/about/'
 if(['/single-player','/single-player/'].includes(u.pathname))return res('',302,'text/plain',{location:'/league'})
 if(u.pathname==='/api/submit'&&request.method==='POST')return res(JSON.stringify({error:'Single-player is paused.'}),410,'application/json')
 if(/^\/replay(?:\/|\.html)?$/.test(u.pathname))return new Response(null,{status:302,headers:{location:'/#home','cache-control':'no-store'}});
 if(u.pathname==='/pilot'&&request.method==='GET')return res('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Open Work Brain pilot</title><h1>Private pilot</h1><p id="info">Opening your invitation…</p><script src="/pilot-entry.js"></script></html>',200,'text/html')
 if(u.pathname==='/pilot-entry.js'&&request.method==='GET')return res(`(async()=>{const info=document.getElementById('info'),token=location.hash.slice(1);try{if(!/^[a-f0-9]{64}$/.test(token)){info.textContent='Scan the private pilot QR again to open the complete invitation.';return}const r=await fetch('/pilot',{method:'POST',headers:{'Content-Type':'text/plain'},body:token,signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error('invite');history.replaceState(null,'','/pilot');location.replace('/')}catch{info.textContent='The invitation could not open. Scan the private pilot QR again or try your browser.'}})()`,200,'text/javascript')
 if(u.pathname==='/pilot'&&request.method==='POST'){
   if(request.headers.get('origin')!==u.origin||(request.headers.has('content-length')&&Number(request.headers.get('content-length'))!==64)||!valid(await request.text(),env.PILOT_TOKEN))return res('Invalid invite',403,'text/plain')
   return res('Ready',200,'text/plain',{'set-cookie':'__Host-ow_pilot='+env.PILOT_TOKEN+'; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400'})
 }
 if(readInvite(u.pathname)&&['GET','HEAD'].includes(request.method))return new Response(null,{status:302,headers:{location:'/#caracas-posters','cache-control':'no-store'}})
 const pilot=valid((request.headers.get('cookie')||'').match(/(?:^|;\s*)__Host-ow_pilot=([a-f\d]{64})(?:;|$)/)?.[1],env.PILOT_TOKEN)||valid(request.headers.get('x-ow-pilot'),env.PILOT_TOKEN)
 const paid=pilot||env.OPEN_FOR_WORK==='yes',read=['GET','HEAD'].includes(request.method);
 const publicAssets=new Set(['/','/league','/league/','/poster-ui.js','/presentation.js','/job-admin.js','/poster-map.js','/campaign-ui.js','/language.js','/poster-geo.js','/poster-map.css','/vendor/leaflet/map.js','/vendor/leaflet/leaflet.css','/vendor/leaflet/LICENSE.txt','/caracas-roads.json','/caracas-poster.png','/afiche-libertad.jpg','/caracas-brief.mp4','/caracas-brief.jpg','/testimonial-selfie.webp','/venezuela-data.js','/caracas-invite.png','/poster-map-sources.txt','/caracas-boundary-data.js','/caracas-boundary-license.txt','/market.js','/market.css','/header.css','/header-menu.js','/planner','/planner/','/planner.css','/planner.js','/account.js','/local-account.js','/vendor/nostr-signer.js','/dashboard','/task-map.css','/task-map.js','/task-bounds.js','/world-outline.js','/venezuela-map.js','/vendor/primal/primal.js','/market-qr.js','/market-qr-LICENSE.txt','/app.js','/invoice.js','/withdraw.js','/vendor/jsqr/jsQR.js','/style.css','/location.js','/venue.js','/quality.js','/venue-celebration.js','/venue-celebration.css']);
 const privateOps=/^\/api\/(?:review|place-review)(?:\/|$)|^\/api\/wallet\/(?:fund|sync|check)$/.test(u.pathname);
 if(privateOps&&!pilot)return res('Not found',404,'text/plain');
 const browse=(['/api/venue/approvals','/api/task-map','/api/caracas/completed-map','/api/caracas/dashboard'].includes(u.pathname)&&request.method==='GET')||read&&(landingAssets.has(u.pathname)||publicAssets.has(u.pathname)||['/api/planner/availability','/api/nostr/status','/api/status','/api/ranks','/api/league','/api/me','/api/admin/jobs','/api/market','/api/caracas','/api/caracas/demo-status','/api/caracas/room'].includes(u.pathname)||/^\/api\/market\/[a-f0-9-]{36}(?:\/(?:media|work|proof\/[a-f0-9-]{36}))?$/.test(u.pathname)||/^\/api\/caracas\/gallery(?:\/[a-f0-9-]{36})?$/.test(u.pathname)||/^\/api\/caracas\/proof\/[a-f0-9-]{36}$/.test(u.pathname));
 // While paid work is paused, keep consent withdrawal, recovery and existing funds reachable.
 const protectExisting=['/api/caracas/hide-photo','/api/session','/api/recovery/challenge','/api/recovery/save','/api/recovery/restore','/api/nostr/challenge','/api/nostr/login','/api/wallet/balance','/api/wallet/pay','/api/wallet/pay-challenge','/api/wallet/reconcile','/api/payout-key/challenge','/api/payout-key/change','/api/payout-key/keep','/api/admin/key-changes/stop'].includes(u.pathname)
 if(!paid&&!browse&&!protectExisting&&!(u.pathname==='/api/nostr/logout'&&request.method==='POST'))return res(JSON.stringify({error:'Paid work is not open yet.'}),503,'application/json',{'retry-after':'60'})
 if(u.pathname==='/')u.pathname='/market';else if(['/league','/league/'].includes(u.pathname))u.pathname='/';
 const pass=new Request(u,request);pass.headers.delete('x-ow-pilot');pass.headers.set('x-ow-work-enabled',paid?'yes':'no');pass.headers.set('cookie',(pass.headers.get('cookie')||'').split(';').filter(x=>!x.trim().startsWith('__Host-ow_pilot=')).join(';'))
 return env.BRAIN.fetch(pass)
}};
