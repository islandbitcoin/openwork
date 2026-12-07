import {account,configureSignOut,localDay,replacedNotice,signIn,signedWithdrawal,stopChangeControls,withSigner} from './account.js';
import {setupLanguage} from './language.js';
import {withdrawForm} from './withdraw.js';
const $=s=>document.querySelector(s),V=$('#view'),N=$('#notice'),H=$('#heading');let closeCamera=()=>{};let tab='League',epoch=0;
function node(t,txt,cls){const e=document.createElement(t);if(txt!==undefined)e.textContent=txt;if(cls)e.className=cls;return e}
function btn(label,fn,cls='action'){const b=node('button',label,cls);b.type='button';b.onclick=fn;return b}
async function api(path,body){const r=await fetch('/api/'+path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)});const j=await r.json().catch(()=>({error:'The server could not confirm the request.'}));if(!r.ok)throw Object.assign(Error(j.error||'Could not connect.'),{status:r.status,data:j});return j}
const tabs=['You'];for(const t of tabs){const b=btn(t,()=>{location.hash=t.toLowerCase()},'navbtn');b.dataset.tab=t;$('nav').append(b)};setupLanguage();
function box(){const c=node('section',undefined,'card');V.append(c);return c}
// League: standing card, podium, ranked list and a small celebration when you climb.
const calm=matchMedia('(prefers-reduced-motion: reduce)').matches,MEDAL=['🥇','🥈','🥉'];
function avatar(r){const v=node('span',r.alias&&!r.me?r.alias.emoji:/^An? /.test(r.name)?r.icon:r.name[0].toUpperCase(),'avatar t-'+r.tier.toLowerCase()+(r.me?' mine':r.alias?' animal':''));v.setAttribute('aria-hidden','true');return v}
function countUp(n,to,suffix){if(calm||to<=0){n.textContent=to.toLocaleString()+suffix;return}const t0=performance.now(),step=t=>{const k=Math.min(1,(t-t0)/900);n.textContent=Math.round(to*(1-Math.pow(1-k,3))).toLocaleString()+suffix;if(k<1&&n.isConnected)requestAnimationFrame(step)};requestAnimationFrame(step)}
function fillTo(fill,share){requestAnimationFrame(()=>requestAnimationFrame(()=>{fill.style.width=Math.round(Math.max(0,Math.min(1,share))*100)+'%'}))}
function timeLeft(ms){if(ms<=0)return 'Closing…';const s=Math.floor(ms/1000),d=Math.floor(s/86400),two=v=>String(v).padStart(2,'0');return (d?d+'d ':'')+two(Math.floor(s%86400/3600))+':'+two(Math.floor(s%3600/60))+':'+two(s%60)}
function literal(tag,text){const e=node(tag,text);e.translate=false;return e}
// A nickname carries both languages; CSS shows the one that matches the page, so the language switch needs no reload.
function nick(tag,a){const e=node(tag,undefined,'nick');e.translate=false;for(const k of ['en','es']){const s=node('span',a[k]);s.dataset.lang=k;e.append(s)}return e}
function displayName(tag,r){if(r.alias&&!r.me)return nick(tag,r.alias);return /^(?:A |An )/.test(r.name)||r.name==='You'?node(tag,r.name):literal(tag,r.name)}
function podium(rows){const p=node('div',undefined,'podium');for(const i of [1,0,2]){const r=rows[i];if(!r)continue;const spot=node('div',undefined,'spot place-'+Math.min(r.rank,3)+(r.me?' mine':''));spot.append(node('span',MEDAL[Math.min(r.rank,3)-1],'medal'),avatar(r),displayName('b',r),node('small',r.xp.toLocaleString()+' XP'),node('div',String(r.rank),'plinth'));p.append(spot)}return p}
function rankList(rows){const list=node('ol',undefined,'ranklist');rows.forEach((r,i)=>{const li=node('li',undefined,'rankrow'+(r.me?' me':'')),who=node('span',undefined,'who');li.style.setProperty('--i',i);who.append(displayName('b',r),node('small',r.icon+' '+r.tier));li.append(node('span',String(r.rank),'pos'),avatar(r),who);if(r.me)li.append(node('span','YOU','you-chip'));li.append(node('span',r.xp.toLocaleString()+' XP','xp'));list.append(li)});return list}
function leagueBoard(rows,empty){const w=node('div');if(!rows.length){w.append(node('p',empty,'empty'));return w}w.append(podium(rows.slice(0,3)));if(rows.length>3)w.append(rankList(rows.slice(3)));return w}
function leagueHero(c,lg,me,id){
 c.classList.add('league-hero');const top=node('div',undefined,'line'),clock=node('span','','clock'),end=Date.parse(lg.week.end);top.append(node('span','WEEKLY LEAGUE','eyebrow'),clock);c.append(top);
 const tick=()=>{clock.textContent='⏱ '+timeLeft(end-Date.now())};tick();const timer=setInterval(()=>{if(epoch!==id||!clock.isConnected)clearInterval(timer);else tick()},1000);
 const s=lg.me;if(!s){c.append(node('h2','Join this week’s league'),node('p','Your first accepted task this week puts you on the board.'),btn('Find work',()=>location.assign('/#home'),'action lime'));return}
 const standing=node('div',undefined,'standing'),xp=node('b','0 XP'),meta=node('div');countUp(xp,s.xp,' XP');meta.append(xp,node('small','of '+s.of+' this week'+(me?.streak?.days?' · 🔥 '+me.streak.days+'-day streak':'')));standing.append(node('span','#'+s.rank,'big-rank'),meta);c.append(standing);
 // The server names the rank to pass and whether #1 is shared: lg.rows holds only the top of the board.
 const runnerUp=lg.rows.find(r=>!r.me&&r.xp<s.xp);
 const chase=s.rank===1?(s.tied?'You’re tied for #1. One more task takes the crown!':runnerUp?'You lead by '+(s.xp-runnerUp.xp).toLocaleString()+' XP. Hold the crown!':'You’re #1. Keep going!'):s.toNext.toLocaleString()+' XP to pass #'+(s.nextRank??s.rank-1)+(s.toTop3&&s.toTop3!==s.toNext?' · '+s.toTop3.toLocaleString()+' to the podium':'');
 const bar=node('div',undefined,'bar glow'),fill=node('i');bar.append(fill);c.append(bar,node('small',chase,'chase'));fillTo(fill,s.rank===1?1:s.xp/(s.xp+s.toNext));
}
function celebrate(c,lg){
 const s=lg.me;if(!s)return;const key='ow:league:'+lg.week.start;let last=null;try{last=JSON.parse(localStorage.getItem(key));localStorage.setItem(key,JSON.stringify(s.rank))}catch{}
 const text=last&&s.rank>=last?'':s.rank===1?'👑 You’re #1 this week!':s.rank<=3&&(!last||last>3)?'🏆 You made the podium!':last?'▲ You climbed '+(last-s.rank)+' place'+(last-s.rank>1?'s':'')+'!':'✦ You’re on the board at #'+s.rank+'!';
 if(!text)return;const toast=node('div',text,'toast');toast.setAttribute('role','status');c.append(toast);if(calm)return;
 const fx=node('div',undefined,'confetti');fx.setAttribute('aria-hidden','true');for(let i=0;i<30;i++){const bit=node('i');bit.style.left=Math.random()*100+'%';bit.style.animationDelay=Math.random()*.4+'s';bit.style.background=['#e1fa80','#ffd75e','#ffffff','#8fe3b0'][i%4];bit.style.setProperty('--r',Math.round(Math.random()*720-360)+'deg');fx.append(bit)}c.append(fx);setTimeout(()=>fx.remove(),2800)
}
function nameSettings(me,hero){
 const card=box(),lab=node('label','Name (3 to 20 letters, digits or _)'),field=node('input');
 field.value=me.handle||'';field.maxLength=20;field.autocomplete='off';field.spellcheck=false;lab.append(field);
 const choices=node('fieldset',undefined,'league-name-options'),shownAs=node('p'),status=node('small');
 choices.append(node('legend','What should others see in the League?'));
 const radios={};
 for(const [key,label] of [['tier','Show only my tier'],['nickname','Show an animal nickname'],['name','Show my name in Ranks']]){
  const option=node('label'),radio=node('input');radio.type='radio';radio.name='league-name';radio.value=key;
  option.append(radio,node('span',label));choices.append(option);radios[key]=radio;
 }
 function display(profile){
  radios[profile.showName?'name':profile.showNickname?'nickname':'tier'].checked=true;
  shownAs.replaceChildren(node('span','Others see you as'),' “',profile.showName?literal('span',profile.shownAs):profile.showNickname&&profile.alias?nick('span',profile.alias):node('span',profile.shownAs),'”.');
 }
 display(me);status.setAttribute('role','status');
 const save=btn('Save changes',async()=>{
  save.disabled=field.disabled=choices.disabled=true;status.textContent='';
  try{
   await api('session',{});
   const saved=await api('me',{handle:field.value.trim()||null,showName:radios.name.checked,showNickname:radios.nickname.checked});
   display(saved);field.value=saved.handle||'';
   hero.querySelector('h2').replaceWith(saved.handle?literal('h2',saved.handle):node('h2','You'));status.textContent='Saved.';
  }catch(e){status.textContent=e.message}finally{save.disabled=field.disabled=choices.disabled=false}
 },'secondary');
 card.append(node('h2','Your name'),shownAs,lab,choices,node('small','If you choose a nickname, OpenWork gives you one that stays the same each week. You can switch back to your tier at any time.'),save,status);
}
function you(me,afterTier=()=>{}){
 const c=box();c.classList.add('league-hero');c.append(node('span',me.tier.icon+' '+me.tier.name.toUpperCase(),'eyebrow'),me.handle?literal('h2',me.handle):node('h2',me.signedIn?'You':'Guest explorer'),node('p',me.xp.total+' XP · '+me.xp.week+' this week'+(me.streak.days?' · 🔥 '+me.streak.days+'-day streak':'')));
 const bar=node('div',undefined,'bar glow'),fill=node('i');fillTo(fill,me.tier.progress);bar.append(fill);c.append(bar,node('small',me.tier.next?me.tier.toGo+' XP to '+me.tier.next.name+'.':'Top tier reached.'));
 if(me.rank.week||me.rank.allTime)c.append(node('small',[me.rank.week&&'#'+me.rank.week.rank+' of '+me.rank.week.of+' this week',me.rank.allTime&&'#'+me.rank.allTime.rank+' of '+me.rank.allTime.of+' all time'].filter(Boolean).join(' · ')+'.'));
 afterTier()
 nameSettings(me,c);
 const k=box();k.append(node('h2','Skills'),node('small','You earn a skill after '+me.skills[0].need+' accepted pieces of work that need it.'));
 for(const x of me.skills){const r=node('div',undefined,'line skill'),l=node('span');l.append(node('b',x.name),node('small',x.what));r.append(l,node('span',x.earned?'✓ Earned':x.open?x.count+' / '+x.need:'Soon','tag'));k.append(r)}
 const posted=me.posted.drafts+me.posted.live+me.posted.completed;if(posted){const p=box();p.append(node('h2','Your posts'),node('p',me.posted.live+' live · '+me.posted.completed+' completed · '+me.posted.drafts+' unpaid drafts.'));const a=node('a','Open the task board','secondary action');a.href='/';p.append(a)}
}
function browserBackup(panel) {
 const download=node('a','Download private backup','action secondary');download.hidden=true;
 download.download='openwork-private-account.json';
 const status=node('p');status.setAttribute('role','status');
 const save=btn('Save account backup',async()=>{
  save.disabled=true;
  try{
   const {localSigner}=await import('./local-account.js');
   const signer=await localSigner();
   if(!signer)throw Error('This device has no OpenWork account key.');
   const secret=await signer.backup();
   // An enrolled account needs its key to sign the save challenge. This device holds a key,
   // so it signs that challenge without asking; the browser's sign-in is not touched. If the
   // enrolled key is another one, the server refuses and says so.
   let code;
   try{({code}=await api('recovery/save',{}))}
   catch(e){if(e.status!==403)throw e;({code}=await api('recovery/save',{event:await signer.sign(await api('recovery/challenge',{}))}))}
   recoverySaved();
   const data=new Blob([JSON.stringify({version:1,secret,code})],{type:'application/json'});
   const path=URL.createObjectURL(data);
   if(download.href.startsWith('blob:'))URL.revokeObjectURL(download.href);
   download.href=path;download.hidden=false;
   setTimeout(()=>{URL.revokeObjectURL(path);if(download.href===path)download.hidden=true},300000);
   download.focus();
   status.textContent='Keep this file private. It can be used to access your account and earnings.';
  }catch(e){status.textContent=e.message}
  finally{save.disabled=false}
 },'secondary');
 panel.append(save,download,status);
}
// Payout key change (from /api/nostr/status keyChange): the waiting or recently ended change.
function keyChangeNotice(change){
 const box=node('div',undefined,'key-change');box.setAttribute('role','status');
 const line=(...parts)=>{const p=node('p');p.append(...parts);box.append(p)};
 if(change.state==='waiting'){
  line('A new Nostr account is waiting to be linked to your earnings. It can withdraw from ',localDay(change.due),'.');
  line('Until then, only the account linked now can withdraw. If you did not ask for this, use Stop a change and sign with that account.');
  line('New account: ',node('code',change.newKey));
  // The stop is the cookieless keep event signed by the account linked now, never a sign-in:
  // another holder of this cookie could keep replacing the one sign-in challenge per worker.
  box.append(stopChangeControls({linked:change.linkedKey}));
 }else if(change.state==='done')line('Your earnings are linked to a new Nostr account since ',localDay(change.endedAt),'.');
 else if(change.state==='cancelled')line('The change was stopped on ',localDay(change.endedAt),' because the account linked to your earnings signed in.');
 else if(change.state==='stopped')line('OpenWork stopped this change on ',localDay(change.endedAt),'.');
 if(change.askAgain>Date.now())line('You can ask again from ',localDay(change.askAgain),'.');
 return box;
}
// Lost the enrolled key: only the new key signs a one-time challenge, so the server records a
// 14-day wait. An immediate change needs the enrolled key's own signature (linkDifferentChoices).
function keyChangeChoices(id){
 const wrap=node('div'),choices=node('div'),panel=node('div',undefined,'profile-signer'),status=node('p');status.setAttribute('role','status');
 const run=(label,options,cls)=>btn(label,async()=>{
  for(const b of choices.children)b.disabled=true;status.textContent='';
  try{
   const result=await withSigner(panel,status,options,async sign=>{const template=await api('payout-key/challenge',{});return api('payout-key/change',{event:await sign(template)})});
   panel.replaceChildren();status.textContent='';
   if(epoch===id)await render('Earnings');
   if(result.state==='done'&&epoch===id)N.textContent='Done. Withdrawals now use the new account.';
  }catch(e){
   panel.replaceChildren();status.replaceChildren();
   if(e.status===429&&e.data?.askAgain)status.append('A change was stopped recently. ','You can ask again from ',localDay(e.data.askAgain),'.');
   else status.textContent=e.status?e.message:'Invalid or expired signature.';
  }finally{for(const b of choices.children)b.disabled=false}
 },cls);
 const local=run('Create a new account on this device',{local:true,create:true},'secondary'),remote=run('Use a Nostr signer',{},'secondary');
 void import('./local-account.js').then(m=>m.localSigner()).then(saved=>{if(saved)local.textContent='Use the account on this device'}).catch(()=>{});
 choices.append(local,remote);wrap.append(choices,panel,status);return wrap;
}
// "Link a different Nostr account": both accounts sign the same one-time challenge. First the
// new account's key is read; then the account linked now signs `old`, whose 'p' tag names that
// key; then the new account signs `event`. The server records an immediate change only with a
// valid `old`; without one it records a 14-day wait.
function linkDifferentChoices(id){
 const wrap=node('div'),choices=node('div'),confirm=node('div'),panel=node('div',undefined,'profile-signer'),oldPanel=node('div',undefined,'profile-signer'),status=node('p');
 status.setAttribute('role','status');confirm.hidden=true;let pick=null,drop=null,attempt=0;
 const choose=(label,options)=>btn(label,()=>{confirm.hidden=true;const p=pick;pick=drop=null;p?.(options)},'secondary');
 const oldLocal=choose('Confirm on this device',{local:true});
 confirm.append(node('p','Next, sign with the account linked to your earnings to confirm.'),oldLocal,choose('Use a Nostr signer',{}));
 // Backing out of either signer drops this attempt and offers the start again, without a reload.
 // A late answer from a dropped attempt is ignored and posts nothing.
 const cancel=btn('Cancel',()=>{attempt++;const d=drop;pick=drop=null;confirm.hidden=true;cancel.hidden=true;panel.replaceChildren();oldPanel.replaceChildren();status.textContent='';for(const b of choices.children)b.disabled=false;d?.(Object.assign(Error('Cancelled.'),{cancelled:true}))},'secondary');cancel.hidden=true;
 const oldSigner=()=>new Promise((resolve,reject)=>{pick=resolve;drop=reject;confirm.hidden=false;void import('./local-account.js').then(m=>m.localSigner()).then(saved=>{oldLocal.hidden=!saved}).catch(()=>{oldLocal.hidden=true})});
 const run=(label,options,cls)=>btn(label,async()=>{
  const mine=++attempt,live=()=>{if(mine!==attempt)throw Object.assign(Error('Cancelled.'),{cancelled:true})};
  for(const b of choices.children)b.disabled=true;status.textContent='';cancel.hidden=false;
  try{
   const result=await withSigner(panel,status,options,async(signNew,newKey)=>{
    const key=await newKey();live();const oldOptions=await oldSigner();live();
    const template=await api('payout-key/challenge',{});live();
    const old=await withSigner(oldPanel,status,oldOptions,signOld=>signOld({...template,tags:[...template.tags,['p',key]]}));live();
    const event=await signNew(template);live();
    return api('payout-key/change',{event,old});
   });
   cancel.hidden=true;panel.replaceChildren();oldPanel.replaceChildren();status.textContent='';
   if(epoch===id)await render('Earnings');
   if(result.state==='done'&&epoch===id)N.textContent='Done. Withdrawals now use the new account.';
  }catch(e){
   if(e.cancelled||mine!==attempt)return;
   cancel.hidden=true;panel.replaceChildren();oldPanel.replaceChildren();confirm.hidden=true;pick=drop=null;status.replaceChildren();
   if(e.status===429&&e.data?.askAgain)status.append('A change was stopped recently. ','You can ask again from ',localDay(e.data.askAgain),'.');
   else status.textContent=e.status?e.message:'Invalid or expired signature.';
  }finally{if(mine===attempt)for(const b of choices.children)b.disabled=false}
 },cls);
 const local=run('Create a new account on this device',{local:true,create:true},'secondary'),remote=run('Use a Nostr signer',{},'secondary');
 // This device holds at most one key, and while Earnings are verified it is usually the linked one,
 // so with a key here only a Nostr signer can be the new account.
 void import('./local-account.js').then(m=>m.localSigner()).then(saved=>{if(saved)local.hidden=true}).catch(()=>{});
 choices.append(local,remote);wrap.append(choices,panel,confirm,oldPanel,cancel,status);return wrap;
}
// Earnings: balance, withdrawal, payouts and work history, shown on You.
function earnings(s,w,id,change){const c=box();c.id='earnings';c.append(node('span','EARNINGS','eyebrow'));c.append(node('h2',w.available+' sats available'),node('p',s.pending+' submissions awaiting review.'));if(change)c.append(keyChangeNotice(change));for(const pay of w.payouts||[])c.append(node('p',pay.amount+' sats · '+pay.state));if(w.available>0&&!w.payoutKeySignedIn){
 // Audit H1: Withdraw is offered to a browser signed in with the enrolled key, which then
 // signs each withdrawal. This step remains for a worker with no enrolled key, who enrolls
 // with this same sign-in, and for a browser signed in with any other account.
 const panel=node('div'),status=node('p');status.setAttribute('role','status');
 const verify=(label,local,cls)=>btn(label,async function(){
  const activeButton=this;activeButton.disabled=true;
  try{await signIn(panel,status,async()=>{
   const current=await api('wallet/balance');
   if(!current.payoutKeySignedIn){panel.replaceChildren();status.textContent='Use the Nostr account linked to your earnings.';return}
   if(epoch===id)await render('Earnings');
  },{local})}finally{activeButton.disabled=false}
 },cls);
 c.append(node('h3','Confirm your account to withdraw'),node('p','Sign with the Nostr account linked to your earnings. The first account you confirm becomes the only one that can withdraw them.'),verify('Confirm on this device',true),verify('Use a Nostr signer',false,'secondary'),panel,status);
 // Lost the enrolled key: a new one asks, and waits 14 days unless the enrolled key or an admin stops it.
 // Only for a worker with an enrolled key (balance payoutKeyLinked): with none, the sign-in above enrolls.
 if(w.payoutKeyLinked===true&&change?.state!=='waiting'&&!(change?.askAgain>Date.now()))c.append(node('h3','Lost access to this Nostr account?'),node('p','You can link a new Nostr account. It can withdraw after 14 days. Until then, the account linked now can stop the change.'),keyChangeChoices(id));
}if(w.available>0&&w.payoutKeySignedIn){const part=w.withdrawable||w.available;if(part<w.available)c.append(node('p','Withdraw up to '+part+' sats at a time. The rest stays available.'));c.append(node('p','Each withdrawal asks the Nostr account linked to your earnings to sign it.'));
 // The linked account signs this invoice inside the Withdraw tap: on this device when it
 // holds that account, otherwise in a Nostr signer, one approval (account.js signedWithdrawal).
 const signPanel=node('div',undefined,'profile-signer'),signStatus=node('p');signStatus.setAttribute('role','status');
 closeCamera=withdrawForm(c,part,async(invoice,amount)=>{try{await signedWithdrawal(signPanel,signStatus,invoice,amount,w.linkedKey)}catch(e){if(e.message==='Sign again with the Nostr account linked to your earnings.'&&epoch===id){await render('Earnings');N.textContent=e.message;return}throw e}finally{signPanel.replaceChildren();signStatus.textContent=''}if(epoch===id)await render('Earnings')},w.amountlessSupported===true);c.append(signPanel,signStatus)}if(w.payoutKeyFresh){
 // The enrolled key just signed in, so a change signed by the new key applies at once.
 const more=node('details'),summary=node('summary','Link a different Nostr account');
 more.append(summary,node('p','Sign with the account linked now and with the new one. The new one replaces it for withdrawals right away.'),linkDifferentChoices(id));c.append(more);
}if((w.payouts||[]).some(p=>p.state!=='paid'&&p.state!=='failed'))c.append(btn('Check payment status',async()=>{try{await api('wallet/reconcile',{});await render('Earnings')}catch(e){N.textContent=e.message}},'secondary'));if(s.history.length)c.append(node('h3','Recent work'));const more=node('details');more.append(node('summary','Earlier work ('+Math.max(0,s.history.length-3)+')'));for(const [i,x] of s.history.entries()){const why={outside:'Outside the task area',boundary:'Location overlaps the edge of the task area',poor_fix:'Location was too imprecise',capture_time:'Capture time could not be verified',photo_uncertain:'Photo needs a second look',repeat:'Possible repeat photo',location_only:'Location verified',venue_and_photo:'Venue and photo verified'}[x.reviewReason];const row=node('p');row.append(node('span',({'campaign:caracas-50-v1':'Poster campaign','tester:venue-ten':'Venue test','demo:venue-one-v1':'Venue demonstration','room:posters-25':'Venue posters','leo:impressions':'First impressions video'})[x.mission]||(x.mission.startsWith('posted:')?'Posted task':x.mission)),' · ',node('span',x.state),' · '+x.amount+' sats');if(why)row.append(' · ',node('span',why));(i<3?c:more).append(row)}if(s.history.length>3)c.append(more);if(!s.history.length)c.append(node('small','Your work history will appear here.'));return c}
// Only explicit local destinations may follow sign-in.
function signInReturn(){
 if(location.hash!=='#signin')return null;
 const from=new URLSearchParams(location.search).get('from');
 return from==='league'?'/league#league':from==='task-map'?'/dashboard':from==='poster-dashboard'?'/#poster-dashboard':from==='poster-map'?'/#poster-map':from==='testimonial-reviews'?'/#testimonial-reviews':from==='planner-brief'?'/planner#brief':from==='planner'?'/planner':null;
}
// Guide: how the league works, in plain words, readable before signing in. Caps, tiers and the
// skill threshold come from the server, so the guide stays true when the rules change.
async function guide(id){
 // /api/league needs a Nostr sign-in; /api/me is public and carries the rules.
 const me=await api('me');if(epoch!==id)return;const r=me.rules,week=7*864e5,monday=4*864e5,end=(Math.floor((Date.now()-monday)/week)+1)*week+monday;
 H.textContent='How the league works';
 const row=(name,what,tag)=>{const r=node('div',undefined,'line skill'),l=node('span');l.append(node('b',name));if(what)l.append(node('small',what));r.append(l,node('span',tag,'tag'));return r};
 const a=box(),top=node('div',undefined,'line');a.classList.add('league-hero');const clock=node('span','','clock'),tick=()=>{clock.textContent='⏱ '+timeLeft(end-Date.now())};tick();const timer=setInterval(()=>{if(epoch!==id||!clock.isConnected)clearInterval(timer);else tick()},1000);top.append(node('span','WEEKLY LEAGUE','eyebrow'),clock);
 a.append(top,node('h2','Get work approved, earn XP, climb the board.'),node('p','Whoever has the most XP this week is #1.'),node('small','Ranks use XP, never sats, so nobody can buy a top spot.'));
 const e=box();e.append(node('h2','How to earn XP'),node('p','You earn XP when your work is approved.'),
  row('Venezuela poster campaign','','10 XP per poster'),
  row('Paid venue demo and room poster job','','10 XP per photo'),
  row('Private venue test and video testimonials','','0 XP'),
  node('h3','Jobs posted on the task board'),
  node('p','Poster jobs earn up to 10 XP per approved poster. Other jobs earn up to 20 XP per job.'),
  node('p','Both are limited to 1 XP per sat of the total job reward. If a job pays 5 sats for 2 posters, you earn 5 XP in total.'));
 const w=box();w.append(node('h2','The week'),node('p','Each week starts Monday at 00:00 UTC, which is Sunday at 8 pm in Caracas. Everyone starts the week at 0 XP.'),node('p','The All time board adds up every week, so nothing you earn is lost.'));
 const f=box();f.append(node('h2','Fair play'),node('p','At most '+r.posterWeeklyCap+' XP a week counts from any one requester’s jobs, and '+r.marketWeeklyCap+' from all requesters together.'),node('p','The Venezuela campaign, paid venue demo and room poster job count as one requester.'),node('p','Work on a job you posted yourself never counts.'),node('p','Each photo must be your own and new. Repeat photos are rejected.'),node('p','Tied workers share the same rank.'));
 const t=box();t.append(node('h2','Tiers'),node('small','Your tier comes from all-time XP, so it never goes down.'));for(const x of r.tiers)t.append(row(x.icon+' '+x.name,'','From '+x.at+' XP'));
 const n=box();n.append(node('h2','Your name'),node('p','On the board you appear as your tier, like “A Novice”.'),node('p','In You, you can choose an animal nickname like “Swift Fox 27”, or enter a name of your own. Save your choice to show it in the League.'),node('p','Your name stays private unless you choose to show it. The board never shows your photos or where you were.'));
 const k=box();k.append(node('h2','Streaks and skills'),node('p','🔥 Your streak counts the days in a row with approved work.'),node('p','You earn a skill after '+(me.skills[0]?.need??5)+' approved pieces of one kind of work. Your skills are listed in You.'));
 const go=node('div',undefined,'profile-links'),see=node('a','See the league','action'),work=node('a','Find work','action secondary');see.href='#league';work.href='/#home';go.append(see,work);V.append(go)
}
// A restore spends the recovery code. Remind the worker to save a new one until they do.
let recoveryUsed=false;
function recoveryPending(){if(recoveryUsed)return true;try{return sessionStorage.getItem('ow:recovery-used')==='1'}catch{return false}}
function recoveryNoticed(){recoveryUsed=true;try{sessionStorage.setItem('ow:recovery-used','1')}catch{}}
function recoverySaved(){recoveryUsed=false;try{sessionStorage.removeItem('ow:recovery-used')}catch{}document.getElementById('recovery-used')?.remove()}
function recoveryUsedNotice(text){const p=node('p',text);p.id='recovery-used';p.setAttribute('role','status');return p}
function recoveryForm(){
 const restore=node('details'),summary=node('summary','Recover my worker account'),field=node('input'),label=node('label','Recovery code');
 field.type='password';field.autocomplete='off';label.append(field);
 const submit=btn('Restore',async()=>{
  submit.disabled=true;
  try{
   await api('recovery/restore',{code:field.value.trim()});
   recoveryNoticed();
   if(location.hash==='#you')await render('You');
   else location.hash='you';
  }catch(e){N.textContent=e.message}
  finally{submit.disabled=false}
 },'secondary');
 const backup=node('input');backup.type='file';backup.accept='.json,application/json';
 const backupLabel=node('label','Open a private account backup');backupLabel.append(backup);
 backup.onchange=async()=>{
  const file=backup.files?.[0];if(!file)return;
  backup.disabled=true;
  try{
   if(file.size>4096)throw Error('Invalid account backup.');
   const saved=JSON.parse(await file.text());
   if(saved?.version!==1||typeof saved.secret!=='string'||!/^[a-f0-9]{64}$/.test(saved.code))throw Error('Invalid account backup.');
   const {restoreSigner,localSigner}=await import('./local-account.js');
   const signer=await localSigner();
   if(!signer)await restoreSigner(saved.secret);
   else if(await signer.backup()!==saved.secret)throw Error('Use a different browser to restore this account.');
   field.value=saved.code;
   submit.focus();
  }catch(e){N.textContent=e.message}
  finally{backup.value='';backup.disabled=false}
 };
 restore.append(summary,backupLabel,label,submit,stopChangeControls());
 return restore;
}
async function render(t=tab){
 const toEarnings=t==='Earnings';if(toEarnings)t='You';
 closeCamera();const id=++epoch;tab=t;H.textContent=t;V.replaceChildren();N.textContent='';for(const b of $('nav').children)b.setAttribute('aria-current',b.dataset.tab===t?'page':'false');
 try{if(t==='Guide'){void account().catch(()=>{});await guide(id);return}
 const auth=await account().catch(()=>({signedIn:false,taskMap:false}));if(epoch!==id)return;
 if(t==='Sign in with Nostr'||!auth.signedIn){
  const target=signInReturn(),role=target==='/#testimonial-reviews'?'testimonialReview':['/#poster-dashboard','/#poster-map'].includes(target)?'campaignMap':null,worldSignIn=target==='/dashboard';
  if(auth.signedIn&&(!role||auth[role])&&(!worldSignIn||auth.taskMap)){location.replace(signInReturn()||'#you');return}
  const needsEarningsSetup=auth.earningsSetup===true&&(toEarnings||t==='You')&&!role&&!worldSignIn;
  H.textContent=needsEarningsSetup?'Set up your account':'Sign in with Nostr';
  const c=box(),panel=node('div',undefined,'profile-signer'),message=node('p');message.setAttribute('role','status')
  if(needsEarningsSetup)c.append(node('p','Sign in to view and withdraw your earnings.'));
  if(auth.sessionReplaced)c.append(replacedNotice(auth.sessionReplaced));
  if(recoveryPending())c.append(recoveryUsedNotice('Account restored. Your recovery code is now used up. Sign in, then save a new recovery code or account backup.'));
  const existing=btn('Sign in with Nostr',()=>start({}));
  const local=btn('Continue on this device',()=>start({local:true}));
  const create=btn('Create account',()=>start({local:true,create:true}));
  async function start(options){
   create.disabled=local.disabled=existing.disabled=true;
   await signIn(panel,message,async()=>{
    if(epoch!==id)return;
    const next=await account();
    if(!next.signedIn)throw Error('Sign-in failed.');
    if(worldSignIn&&!next.taskMap){panel.replaceChildren();message.textContent='This account does not have access to the worldwide task map.';return}
    if(role&&!next[role]){panel.replaceChildren();message.textContent='Use the Nostr account assigned to this campaign.';return}
    if(signInReturn())location.replace(signInReturn());
    else if(toEarnings)await render('Earnings');
    else if(location.hash==='#league')await render('League');
    else if(location.hash==='#you')await render('You');
    else location.replace('#you');
   },options);
   create.disabled=local.disabled=existing.disabled=false;
  }
  const learn=node('a','How the league works','action secondary guide-link');learn.href='#guide';
  if(!role&&!worldSignIn){
   c.append(create,local);
   void import('./local-account.js').then(m=>m.localSigner()).then(saved=>{
    if(epoch!==id)return;
    create.hidden=!!saved;local.hidden=!saved;
   }).catch(()=>{local.hidden=true});
  }
  c.append(existing,panel,message,recoveryForm(),learn);
  if(location.hash==='#signin'&&target)void start({});
  return
 }
 if(t==='You'&&auth.signedIn){
  const links=node('div',undefined,'profile-links');
  const league=node('a','League','action');
  league.href='/league#league';
  links.append(league);
  if(auth.campaignMap){
   const review=node('a','Poster campaign dashboard','action');
   review.href='/#poster-dashboard';links.append(review);
   if(auth.testimonialReview){const videos=node('a','Review testimonials','action secondary');videos.href='/#testimonial-reviews';links.append(videos)}
   const map=node('a','Completed poster map','action secondary');
   map.href='/#poster-map';links.append(map);
  }
  if(auth.taskMap){
   const map=node('a','Task map','action secondary');
   map.href='/dashboard';
   const admin=node('a','Jobs admin','action secondary');
   admin.href='/#admin';
   links.append(map,admin);
  }
  const signOut=btn('Sign out',null,'action secondary'),signOutStatus=node('p');
  signOutStatus.setAttribute('role','status');
  configureSignOut(signOut,signOutStatus);
  links.append(signOut);
  V.append(links,signOutStatus);
 }
 const s=t==='You'?await api('status'):null;if(epoch!==id)return;
 if(t==='League'){const [lg,all,me]=await Promise.all([api('league'),api('ranks'),api('me').catch(()=>null)]);if(epoch!==id)return;
  const h=box();leagueHero(h,lg,me,id);celebrate(h,lg);
  const c=box(),seg=node('div',undefined,'seg'),area=node('div'),how=node('a','How the league works','action secondary guide-link');seg.setAttribute('role','group');seg.setAttribute('aria-label','Leaderboard');
  const show=k=>{for(const b of seg.children)b.setAttribute('aria-pressed',String(b.dataset.k===k));area.replaceChildren(k==='week'?leagueBoard(lg.rows,'The first accepted task this week opens the league.'):leagueBoard(all,'The first accepted task opens the leaderboard.'))};
  for(const [k,label] of [['week','This week'],['all','All time']]){const b=btn(label,()=>show(k),'seg-btn');b.dataset.k=k;seg.append(b)}
  how.href='#guide';
  c.append(seg,area,how);show('week')}
 // Earnings (and the withdraw form) must render even when the league query behind /api/me fails.
 if(t==='You'){const [me,w]=await Promise.all([api('me').catch(()=>null),s.earned?api('wallet/balance'):{available:0,payouts:[]}]);if(epoch!==id)return;let card;if(me)you(me,()=>{card=earnings(s,w,id,auth.keyChange)});else card=earnings(s,w,id,auth.keyChange);if(toEarnings)card.scrollIntoView({block:'start'});const c=box();c.append(node('h2','Account recovery'));if(recoveryPending())c.append(recoveryUsedNotice('Your old recovery code and backup file no longer work. Save a new one now.'));const shown=r=>{recoverySaved();const code=node('code',r.code);code.style.overflowWrap='anywhere';c.append(node('p','Save this privately. It restores your earnings and replaces any previous code.'),code)};
  // An enrolled account: the account linked to the earnings signs the save challenge, on this device or in a signer.
  const savePanel=node('div',undefined,'profile-signer'),saveStatus=node('p'),saveWith=node('div');saveStatus.setAttribute('role','status');saveWith.hidden=true;
  const signedSave=(label,options)=>btn(label,async()=>{saveWith.hidden=true;try{shown(await withSigner(savePanel,saveStatus,options,async sign=>api('recovery/save',{event:await sign(await api('recovery/challenge',{}))})));savePanel.replaceChildren();saveStatus.textContent=''}catch(e){savePanel.replaceChildren();saveStatus.textContent=e.status?e.message:'Invalid or expired signature.';saveWith.hidden=false}},'secondary');
  saveWith.append(signedSave('Confirm on this device',{local:true}),signedSave('Use a Nostr signer',{}));
  c.append(btn('Save a recovery code',async()=>{try{await api('session',{});shown(await api('recovery/save',{}))}catch(e){if(e.status===403){saveStatus.textContent=e.message;saveWith.hidden=false}else N.textContent=e.message}},'secondary'),saveWith,savePanel,saveStatus);const backupBox=node('div');c.append(backupBox);void import('./local-account.js').then(m=>m.localSigner()).then(saved=>{if(saved&&epoch===id)browserBackup(backupBox)}).catch(()=>{});c.append(recoveryForm())}
 }catch(e){if(epoch===id){N.textContent=e.message;V.append(btn('Try again',()=>render(t)))}}
}
function route(){const t=location.hash.slice(1);render(t==='guide'?'Guide':t==='signin'?'Sign in with Nostr':t==='earnings'?'Earnings':t==='you'?'You':'League')}
window.addEventListener('hashchange',route);window.addEventListener('pageshow',event=>{if(event.persisted)route()});route();
