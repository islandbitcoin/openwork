import {impressionEvent} from './impression-events.js';
import {account as refreshAccount} from './account.js';
import {presentation} from './presentation.js';
import {showJobAdmin} from './job-admin.js';
import {setupLanguage} from './language.js';
import {posterAvailability,campaignVideo,showCampaign,showDemoFunding} from './campaign-ui.js';
import {posterEditor,posterBrief,proofList,placementCamera,shareTask} from './poster-ui.js';
// All money amounts and task states are confirmed by the Worker. Rendering a QR never publishes a task.
const root=document.querySelector('#content');
const homeHeading=root.querySelector('.deck-intro'),homePageTitle=document.title;
const schema=['title','details','mustShow','reward','link'],draftKey='ow.market.draft.v1';
const fileLimit=64*1024*1024,maxTaskVideoBytes=900_000_000,previewLimit=1024*1024;
const taskFileFormats=new Map([
 ['image/jpeg',['jpg','jpeg','jfif']],['image/png',['png']],['image/webp',['webp']],
 ['image/heic',['heic']],['image/heif',['heif']],['image/heic-sequence',['heics']],['image/heif-sequence',['heifs']],
 ['application/pdf',['pdf']],['text/plain',['txt']],['video/mp4',['mp4','m4v']],
 ['video/quicktime',['mov']],['video/webm',['webm']],['video/3gpp',['3gp','3gpp']],['video/3gpp2',['3g2','3gp2','3gpp2']]
]);
const taskMimeAliases=new Map([['image/jpg','image/jpeg'],['image/pjpeg','image/jpeg'],['video/x-m4v','video/mp4'],['video/mov','video/quicktime'],['video/x-quicktime','video/quicktime'],['video/3gp','video/3gpp'],['video/3g2','video/3gpp2']]);
function taskFileMime(file){
 const mime=file.type.split(';')[0].trim().toLowerCase();
 if(mime&&mime!=='application/octet-stream'&&mime!=='binary/octet-stream')return taskMimeAliases.get(mime)||mime;
 const ext=/\.([a-z0-9]+)$/i.exec(file.name.trim())?.[1].toLowerCase();
 return [...taskFileFormats].find(([,exts])=>exts.includes(ext))?.[0]||'';
}
const posterMime=mime=>mime.startsWith('image/')||mime==='application/pdf';
function taskFileAccept(k){
 const formats=[...taskFileFormats].filter(([mime])=>k.video?mime.startsWith('video/'):!k.poster||posterMime(mime));
 return formats.flatMap(([mime,exts])=>[mime,...exts.map(ext=>'.'+ext)]).join(',');
}
function taskFileIssue(file,k){
 if(!file)return '';
 if(!file.name.trim()||file.name.trim().length>150||/[\\/\p{Cc}\p{Cs}]/u.test(file.name))return 'Rename this file using 150 characters or fewer and choose it again.';
 if(!file.size)return 'This file is empty. Choose another file or remove it.';
 const mime=taskFileMime(file),video=taskFileFormats.has(mime)&&mime.startsWith('video/');
 if(video&&file.size>maxTaskVideoBytes)return 'This video is over 900 MB. Trim it on your phone or record a shorter clip.';
 if(!video&&file.size>fileLimit)return 'This file is over 64 MiB. Choose a smaller file or remove it and paste an HTTPS link.';
 if(k.video&&!(taskFileFormats.has(mime)&&mime.startsWith('video/')))return 'Choose an MP4, MOV, WebM or 3GP video, or remove the file and paste an HTTPS link.';
 if(k.poster&&!(taskFileFormats.has(mime)&&posterMime(mime)))return 'Choose a JPEG, PNG, WebP, HEIC, HEIF or PDF poster, or remove the file and paste an HTTPS link.';
 return taskFileFormats.has(mime)?'':'This file type is not supported. Choose a format listed above or remove the file.';
}
// Keep the original File in the request body. Only the short JSON header is encoded in memory.
function sendTaskFile(xhr,payload,file,onProgress,onSent){
 const metadata=new TextEncoder().encode(JSON.stringify({...payload,file:{name:file.name,mime:taskFileMime(file),size:file.size}}));
 const length=new DataView(new ArrayBuffer(4));length.setUint32(0,metadata.byteLength,false);
 const type='application/vnd.openwork.task-file',body=new Blob([length,metadata,file],{type});
 return new Promise((resolve,reject)=>{
  xhr.open('POST','/api/market');xhr.responseType='json';xhr.setRequestHeader('Content-Type',type);
  xhr.upload.onprogress=e=>{if(e.lengthComputable)onProgress(e.loaded/e.total)};
  xhr.upload.onload=onSent;
  xhr.onload=()=>{const data=xhr.response;
   if(xhr.status>=200&&xhr.status<300)return resolve(data||{});
   const fallback=xhr.status===413?'Choose a file up to 64 MiB, or paste an HTTPS link.':'Could not confirm the saved task. Check Your posts.';
   reject(Object.assign(Error(typeof data?.error==='string'?data.error:fallback),{status:xhr.status}));
  };
  xhr.onerror=xhr.onabort=()=>reject(Error('The upload was interrupted. Your draft is saved. Try again.'));
  // A large file on a cellular connection can take several minutes. Let the browser finish.
  xhr.send(body);
 });
}
let generation=0,stopPolling=()=>{}, selectedFile=null;
function stored(key){try{return JSON.parse(sessionStorage.getItem(key))}catch{return null}}
function save(key,value){try{if(value===null)sessionStorage.removeItem(key);else sessionStorage.setItem(key,JSON.stringify(value))}catch{/* Private browsing can decline storage. */}}
// One draft per kind of work ({drafts:{kind:draft}}), so opening another kind never loses one.
// A single draft saved before kinds existed is kept under its kind, or under Create your own.
const drafts=(s=>{if(s?.drafts&&typeof s.drafts==='object')return s.drafts;return s&&Object.keys(s).length?{[s.kind||'custom']:{...s,kind:s.kind||'custom'}}:{}})(stored(draftKey));
let draft={};
function el(tag,txt,cls){const n=document.createElement(tag);if(txt!==undefined)n.textContent=txt;if(cls)n.className=cls;return n}
function original(tag,text,cls){const node=el(tag,text,cls);node.setAttribute('translate','no');return node}
function a(txt,href,cls){const n=el('a',txt,cls);n.href=href;return n}
function button(txt,fn,secondary=false){const b=el('button',txt,'action'+(secondary?' secondary':''));b.type='button';b.onclick=fn;return b}
function actionLink(txt,href,secondary=false){return a(txt,href,'action'+(secondary?' secondary':''))}
function choose(title,sub,href,primary=false){const n=a('',href,'choice'+(primary?' primary':''));n.append(el('span',title,'choice-title'),el('span',sub,'choice-sub'));const arrow=el('span','→','arrow');arrow.setAttribute('aria-hidden','true');n.append(arrow);return n}
function notice(txt='',error=false){const n=el('p',txt,error?'error':'notice');n.setAttribute('role',error?'alert':'status');return n}
function clear(n){n.replaceChildren()}
function head(title,intro,back='#home',backText='Home'){clear(root);root.append(a('← '+backText,back,'back'));const h=el('div',undefined,'intro');h.append(el('h1',title));if(intro)h.append(el('p',intro));root.append(h);document.title=title+' · OpenWork'}
function card(){return el('section',undefined,'card')}
function sats(n){return Number(n).toLocaleString('en-US')+' sats'}
function idOK(s){return typeof s==='string'&&/^[\w-]{1,100}$/.test(s)}
function external(s){try{const u=new URL(s);return u.protocol==='https:'&&!u.username&&!u.password?u.href:null}catch{return null}}
function localHref(s){try{const u=new URL(s,location.origin);return u.origin===location.origin&&u.pathname.startsWith('/api/market/')?u.href:null}catch{return null}}
function routeTo(name){location.hash=name}
function openTask(id){return '#task/'+encodeURIComponent(id)}
const stateLabel=s=>({removed:'Removed from board',draft:'Awaiting prepayment',published:'Open',claimed:'In progress',submitted:'Awaiting review',completed:'Completed',paid:'Completed',expired:'Expired'})[s]||'Task';
async function api(path,data){const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),28000);try{const r=await fetch('/api/'+path,{method:data===undefined?'GET':'POST',headers:data===undefined?{}:{'Content-Type':'application/json'},body:data===undefined?undefined:JSON.stringify(data),credentials:'same-origin',cache:'no-store',signal:ctrl.signal});const j=await r.json().catch(()=>({}));if(!r.ok)throw Object.assign(Error(typeof j.error==='string'?j.error:'Could not complete this request. Try again.'),{status:r.status});return j}finally{clearTimeout(timer)}}
async function session(){return api('session',{})}
function active(g){return g===generation}
function errMsg(e){return e?.name==='AbortError'?'The request took too long. Check its status before trying again.':e?.message||'Could not connect.'}
function errorRetry(node,e){clear(node);node.append(notice(errMsg(e),true),button('Try again',()=>render(),true))}
function taskCard(t){const c=card(),line=el('div',undefined,'row');line.append(original('h2',t.title),el('span',sats(t.reward),'reward'));c.append(line,original('p',t.details?.length>160?t.details.slice(0,157)+'…':t.details,'detail'),el('p',stateLabel(t.state),'state'));if(idOK(t.id))c.append(a('View task',openTask(t.id),'small-link'));return c}
function mediaView(t){const links=[];for(const m of t.media||[]){const url=m.type==='link'?external(m.url):localHref(m.url);if(!url)continue;const n=a(m.name||(m.type==='link'?'Supporting link':'Download attachment'),url,'small-link');if(m.type==='link'){n.target='_blank';n.rel='noopener noreferrer external';n.textContent+=' ↗'}else n.download=m.name||'attachment';const li=el('li');li.append(n);links.push(li)}if(!links.length)return null;const wrap=el('div'),list=el('ul',undefined,'reference-list');list.append(...links);wrap.append(el('h3','Supporting material'),list);return wrap}
function fundedCampaign(c,paid){return paid===true&&c?.acceptingWork!==false&&(c?.venueOpen===true||(c?.state==='published'&&(c.claimed||c.placementsRemaining>0)))}
async function tasks(g){head('Openwork tasks','Prepaid tasks and their rewards.','#home','Jobs');const list=el('div',undefined,'card-list');root.append(list);list.append(el('p','Loading tasks…','busy'));try{const [d,campaign]=await Promise.all([api('market'),api('caracas').catch(()=>null)]);if(!active(g))return;clear(list);const items=d.paidOpen?(d.tasks||[]):[],campaignLive=fundedCampaign(campaign,d.paidOpen);if(campaignLive){const c=card(),line=el('div',undefined,'row');line.append(el('h2','Coloca un afiche por la libertad de los presos políticos'),el('span','US$1 por colocación','reward'));c.append(line,campaignVideo());if(Number.isInteger(campaign.placementsRemaining))c.append(el('p',posterAvailability(campaign.placementsRemaining),'hint'));c.append(a('Ver trabajo','#caracas-posters','small-link'));list.append(c)}else if(campaign?.claimed&&campaign.mine?.length){const c=card();c.append(el('h2','Tus colocaciones de afiches'),el('p','El trabajo está en pausa. Puedes ver tus entregas y retirar el permiso para mostrar una foto.','hint'),a('Ver mis colocaciones','#caracas-posters','small-link'));list.append(c)}const im=await api('impressions').catch(()=>null);if(im){const c=card();c.append(el('h2',impressionTitle),el('p','Leo L. · US$1 per response · '+(im.funded?im.remaining+' spots available':'Awaiting funding')),actionLink('View job','#first-impressions'));list.append(c)}if(items.length)list.append(...items.map(taskCard));else if(!campaignLive&&!im){const c=card();c.append(el('h2','No open tasks yet'),el('p','Tasks appear here once their Lightning payment is confirmed.','detail'),actionLink('Post a Task','#post'));list.append(c)}if((d.assigned||[]).length){list.append(el('h2','Your work','subhead'),...d.assigned.map(taskCard))}}catch(e){if(active(g))errorRetry(list,e)}}
function field(form,key,label,type,opts={}){const wrap=el('div',undefined,'field'),n=el(type==='textarea'?'textarea':'input');n.id='field-'+key;n.name=key;if(type!=='textarea')n.type=type;const l=el('label',label);l.htmlFor=n.id;for(const [k,v] of Object.entries(opts))n[k]=v;wrap.append(l,n);form.append(wrap);return {n,wrap}}
function draftSave(){if(draft.kind)drafts[draft.kind]=draft;save(draftKey,Object.keys(drafts).length?{drafts}:null)}
// Post (Alex's Post tab): pick what you need done, then one form. Every form keeps all of the task
// board's fields (title, details, reward, file, link, poster placements), so the Worker's checks are unchanged.
const KINDS={
 poster:{icon:'📣',name:'Put up posters',what:'Upload your poster and choose where it goes. One worker prints it, puts up every copy where posting is allowed and photographs each one in place with location on.',title:'',titleHint:'Put up posters for our Sunday jazz night',details:'Print the poster and put up each copy where posting is allowed: a public noticeboard, or a shop that said yes. Photograph each one in place with location on, right after you put it up.',mustShow:'Each poster up in place, whole and readable',poster:true},
 video:{icon:'▶',name:'Post a video',what:'Just upload a short video, or link one, that shows what you need. Add a title and a reward and you are done.',title:'',titleHint:'Hang our banner at the market entrance',details:'',mustShow:'',mustShowHint:'A photo of the banner up at the entrance',video:true},
 place:{icon:'⌂',name:'Check a place',what:'A shop, café or landmark: its name, whether it is open, or a notice posted there.',title:'Check a place',details:'Go to the place below and check it from the public street. Say in your answer what you found: the name on its sign, whether it is open (door, lights or opening hours) or what the posted notice, menu or price list says. Add a link to your photo.\nPlace, address and what to check: ',mustShow:'The name of the place, and what was asked: open or closed, or the notice'},
 product:{icon:'▤',name:'Photograph a product',what:'A product on a shop shelf with its price, or its full label (ingredients, nutrition).',title:'Product photo',details:'Find the product below in a shop (or at home for a label). Photograph the shelf with its price tags readable, or its whole label flat and in good light. Add a link to the photo and type the price or label in your answer.\nProduct (name, brand, size), shop, and shelf or label: ',mustShow:'That product, with its price or its whole label readable'},
 custom:{icon:'✎',name:'Create your own',what:'Say what to do, attach a file or a link if they need one, and set the reward.',title:'',details:'',mustShow:'',posterOption:true},
}
const VIDEO_BRIEF='Watch the video and do what it shows. Describe your result in your answer and add a link to any photo or video.'
function postKind(kind){const k=KINDS[kind];if(draft.kind!==kind){selectedFile=null;if(drafts[kind])draft=drafts[kind];else{draft={kind,title:k.title,details:k.details,mustShow:k.mustShow,...(k.poster?{poster:{requester:'',count:5,city:'caracas',areas:[]}}:{})};draftSave()}}return k}
function post(g,kind){for(const x of Object.keys(drafts))if(!Object.hasOwn(KINDS,x)){drafts.custom??={...drafts[x],kind:'custom'};delete drafts[x]}if(Object.hasOwn(KINDS,kind))postForm(g,kind);else postPick(g)}
function postPick(g){
 head('What do you need done?','Pick a template or write your own. You pay only the workers, up front, with no fee. You review the work before its reward is released.');
 const list=el('div',undefined,'choices template-choices');
 api('planner/availability').then(v=>{if(active(g)&&(v.enabled||v.signInRequired))list.prepend(choose('Plan a campaign from a guide','Describe the goal and review the proposed work and rewards.','/planner#brief'))}).catch(()=>{});
 const pick=(kind,primary=false)=>{
  const template=KINDS[kind];
  const link=choose(template.name,template.what,'#post/'+kind,primary);
  const icon=el('span',template.icon,'template-icon');
  icon.setAttribute('aria-hidden','true');
  link.prepend(icon);
  return link;
 };
 for(const [kind,d] of Object.entries(drafts))if(Object.hasOwn(KINDS,kind)&&(d.title||'').trim())list.append(choose('Continue your draft','“'+d.title.trim()+'” · '+KINDS[kind].name,'#post/'+kind));
 list.append(el('span','Featured','pick-label'),pick('poster',true),el('span','More templates','pick-label'),pick('video'),pick('place'),pick('product'),el('span','Custom','pick-label'),pick('custom'));
 const warning=notice(),mine=el('div',undefined,'card-list');root.append(list,warning,mine);
 api('market').then(m=>{if(!active(g))return;warning.textContent=m.paidOpen===true?'':'Public checkout is not open yet. You can prepare a draft here.';if(!m.mine?.length)return;mine.append(el('h2','Your posts','subhead'));for(const t of m.mine){const c=card(),summary=el('p',undefined,'hint');summary.append(sats(t.reward)+' · ',el('span',stateLabel(t.state)));c.append(original('h3',t.title),summary,a(t.state==='draft'?'Resume checkout':'View task',t.state==='draft'?'#pay/'+encodeURIComponent(t.id):openTask(t.id),'small-link'));mine.append(c)}}).catch(()=>{if(active(g))warning.textContent='Your posts are unavailable right now. Your draft stays here.'})
}
function postForm(g,kind){const k=postKind(kind);head(k.icon+' '+k.name,k.video?'Upload a short video that shows what you need, give it a title and set one reward. It goes live after payment.':k.poster?'Upload your poster, choose where it goes and set one reward for all placements. It goes live after payment.':'Describe the work and set one reward. Your task goes live after payment.','#post','All kinds of work');const form=el('form',undefined,'form');
const title=field(form,'title','Task title','text',{required:true,maxLength:120,placeholder:k.titleHint||'Photograph a community noticeboard'}).n;
let details,mustShow,file,link;
const addDetails=()=>{details=field(form,'details',k.video?'What should the worker do? (optional)':'What should the worker do?','textarea',{required:!k.video,maxLength:4000,placeholder:k.video?'Leave this empty if the video says it all.':'Include the location, what to deliver, and how you’ll check it.'}).n;
 mustShow=field(form,'mustShow','What must the result show? (optional)','text',{maxLength:500,placeholder:k.mustShowHint||k.mustShow||'The poster on a public noticeboard'}).n};
const addMedia=()=>{file=field(form,'file',k.video?'Your video':k.poster?'Poster file (image or PDF)':'Supporting file (optional)','file',{accept:taskFileAccept(k)});
 const hint=el('small',k.video?'MP4, MOV, WebM or 3GP up to 900 MB. You can also paste an HTTPS link below.':k.poster?'JPEG, PNG, WebP, HEIC, HEIF or PDF. Up to 64 MiB. You can also paste an HTTPS link below.':'Videos (MP4, MOV, WebM or 3GP) up to 900 MB. Images (JPEG, PNG, WebP, HEIC or HEIF), PDF or plain text up to 64 MiB. You can also paste an HTTPS link below.','hint');
 hint.id='task-file-hint';file.wrap.append(hint);
 link=field(form,'link',k.video?'Link to your video (if not attached)':k.poster?'Link to your poster (if not attached)':'Supporting link (optional)','url',{maxLength:2000,placeholder:'https://…'}).n};
if(k.video){addMedia();addDetails()}else{addDetails();addMedia()}
const savedFile=el('small','', 'hint task-file-summary'),fileError=notice('',true);
savedFile.id='task-file-selection';fileError.id='task-file-error';file.wrap.append(savedFile,fileError);
file.n.setAttribute('aria-describedby','task-file-hint task-file-selection task-file-error');
function changedDraft(){
 const uploadId=draft.videoUpload?.uploadId;delete draft.videoUpload;delete draft.key;
 if(form.querySelector('button[type=submit]:enabled')&&open)send.textContent='Continue to payment';
 if(uploadId)fetch('/api/market/upload-cancel',{method:'POST',credentials:'same-origin',keepalive:true,headers:{'Content-Type':'application/json'},body:JSON.stringify({uploadId})}).catch(()=>{});
}
const getPoster=k.poster||k.posterOption?posterEditor(form,draft.poster,!!k.poster,poster=>{if(poster)draft.poster=poster;else delete draft.poster;changedDraft();draftSave();showPay()}):()=>null;
const reward=field(form,'reward','Reward in sats','number',{required:true,min:'1',step:'1',inputMode:'numeric',placeholder:'100'}).n;
const pay=el('div',undefined,'pay-summary');form.append(pay);
function validReward(){return /^\d+$/.test(reward.value)&&Number.isSafeInteger(Number(reward.value))&&Number(reward.value)>0}
function rewardHint(){return /^\d+$/.test(reward.value)&&!Number.isSafeInteger(Number(reward.value))?'This amount is too large to record exactly.':'Enter a positive whole number of sats.'}
function showPay(){const n=Number(reward.value),ok=validReward(),count=draft.poster?.count;clear(pay);const line=el('div',undefined,'row');line.append(el('b',ok?'The worker gets '+sats(n):rewardHint()),el('span',ok?sats(n):'–','reward'));
 pay.append(line,el('p',(ok&&Number.isInteger(count)&&count>0?'One worker puts up all '+count+' posters for the whole reward: about '+sats(Math.floor(n/count))+' a poster. ':'')+'No fee: you pay only the worker, and the reward is released when you accept the work.','hint'))}
const fields={title,details,mustShow,reward,link};for(const key of schema)fields[key].value=typeof draft[key]==='string'?draft[key]:'';showPay();
function showFileError(message,focus=false){
 fileError.textContent=message;if(message)file.n.setAttribute('aria-invalid','true');else file.n.removeAttribute('aria-invalid');
 if(focus)file.n.focus();
}
function describeFile(){
 clear(savedFile);remove.hidden=!draft.fileName;
 if(draft.fileName)savedFile.append(el('span',selectedFile?'Selected file':'Reattach this file or remove it to continue.'),' · ',original('bdi',draft.fileName));
}
const remove=button('Remove file',()=>{
 selectedFile=null;file.n.value='';delete draft.fileName;delete draft.fileInfo;changedDraft();draftSave();
 showFileError('');error.textContent='';describeFile();link.focus();
},true);file.wrap.append(remove);describeFile();showFileError(taskFileIssue(selectedFile,k));
file.n.onchange=()=>{
 const next=file.n.files[0];
 if(!next)return; // Dismissing the picker keeps the current draft attachment.
 const info=JSON.stringify([next.size,taskFileMime(next),next.lastModified]);
 if(draft.fileName!==next.name||draft.fileInfo!==info)changedDraft();
 selectedFile=next;draft.fileName=next.name;draft.fileInfo=info;draftSave();
 error.textContent='';describeFile();showFileError(taskFileIssue(next,k));
};
form.addEventListener('input',e=>{
 const key=e.target.name;if(!schema.includes(key)||draft[key]===fields[key].value)return;
 error.textContent='';if(key==='link'&&external(link.value)&&!draft.fileName)showFileError('');
 draft[key]=fields[key].value;changedDraft();draftSave();showPay();
});
const warning=notice(),error=notice('',true),meter=el('progress'),send=el('button','Checking checkout…','action');send.type='submit';send.disabled=true;meter.max=100;meter.hidden=true;meter.setAttribute('aria-label','File upload progress');const storage=el('small','Anyone who opens the published task can download the original file. Photos may include their location. Review the work in this browser. Clearing site data can remove your access.','hint');
const expiry=el('small','A draft that is not paid within seven days is deleted, along with its file.','hint');
form.append(storage,expiry,warning,meter,error,send);root.append(form);let open=null,busy=false,upload;
stopPolling=()=>upload?.abort();
async function getMarket(){try{const m=await api('market');if(!active(g))return;open=m.paidOpen===true;warning.textContent=open?'':'Public checkout is not open yet. You can prepare and keep your draft here.';send.textContent=open?'Continue to payment':'Save draft'}catch(e){if(active(g)){open=null;warning.textContent='Checkout status is unavailable. Your draft stays here.';send.textContent='Try again'}}finally{if(active(g))send.disabled=false}}
getMarket();
// What the result must show is part of the task text, so workers see it with the details.
const fullDetails=()=>{const d=details.value.trim()||(k.video?VIDEO_BRIEF:''),m=mustShow.value.trim();return m?d+'\n\nThe result must show: '+m:d};
form.onsubmit=async ev=>{ev.preventDefault();if(busy)return;error.textContent='';if(!form.reportValidity())return;if(!validReward()){error.textContent=rewardHint();reward.focus();return}if(link.value&&!external(link.value)){error.textContent='Use an HTTPS link without a username or password.';return}
const attached=selectedFile,issue=taskFileIssue(attached,k)||(draft.fileName&&!attached?'Reattach this file or remove it to continue.':'');
if(issue){showFileError(issue,true);return}
if(k.video&&!link.value.trim()&&!attached){showFileError('Attach your video or paste a link to it.',true);return}
if(fullDetails().length>4000){error.textContent='Shorten the details: together with what the result must show, keep them under 4,000 characters.';return}
let poster;try{poster=getPoster()}catch(e){error.textContent=errMsg(e);return}
if(poster&&!link.value.trim()&&!(attached&&posterMime(taskFileMime(attached)))){showFileError('Attach the printable poster or provide its HTTPS link.',true);return}
if(open!==true){send.disabled=true;await getMarket();if(active(g)&&open===false)warning.textContent='Draft saved in this tab. Public checkout is not open yet.';return}
busy=true;const controls=[...form.querySelectorAll('input:enabled, textarea:enabled, button:enabled, select:enabled')];for(const n of controls)n.disabled=true;
let focusFile=false,retryVideo=false;send.textContent='Preparing checkout…';showFileError('');
try{
 await session();if(!active(g))return;
 draft.key||=crypto.randomUUID();draftSave();
 const payload={requestKey:draft.key,title:title.value.trim(),details:fullDetails(),reward:Number(reward.value)};
 if(poster)payload.poster=poster;if(link.value)payload.link=link.value.trim();
 let r;
 if(attached){
  try{await attached.slice(0,1).arrayBuffer()}catch{throw Error('Your phone could not read this file. Save it to your phone and choose it again.')}
  if(!active(g))return;
  warning.textContent='Uploading your file. Keep this page open.';meter.removeAttribute('value');meter.hidden=false;
  const progress=fraction=>{meter.value=Math.floor(fraction*100)},saving=()=>{meter.value=100;warning.textContent='File sent. Saving your task…'};
  if(attached.size>fileLimit){
   upload=new AbortController();
   const {sendTaskVideo}=await import('./task-video-upload.js');
   r=await sendTaskVideo(payload,attached,taskFileMime(attached),{signal:upload.signal,state:draft.videoUpload,
    remember:state=>{if(active(g)){draft.videoUpload=state;draftSave()}},reset:()=>{if(active(g)){changedDraft();draftSave()}},progress,
    partStarted:(i,n)=>{warning.textContent='Uploading part '+i+' of '+n+'. Keep this page open.'},saving});
  }else{upload=new XMLHttpRequest();r=await sendTaskFile(upload,payload,attached,progress,saving)}
 }else r=await api('market',payload);
 if(!idOK(r.id))throw Error('Could not confirm the saved task. Check Your posts.');
 if(!active(g))return;selectedFile=null;delete drafts[kind];draft={};draftSave();routeTo('pay/'+r.id);
}catch(e){if(active(g)){
 const message=e.status===415?'This file could not be read in the selected format. Choose another file or remove it and paste an HTTPS link.':e instanceof TypeError?'Could not connect.':errMsg(e);
 if(attached&&(e.status===413||e.status===415||message==='Your phone could not read this file. Save it to your phone and choose it again.'||message==='Choose a file with a valid name.')){showFileError(message);focusFile=true}
 else {error.textContent=message;retryVideo=!!(attached?.size>fileLimit)}
}}finally{
 upload=null;busy=false;warning.textContent='';meter.hidden=true;for(const n of controls)n.disabled=false;send.textContent=retryVideo?'Retry upload':'Continue to payment';if(focusFile)file.n.focus();
}}
}
async function checkout(id,g){
 head('Prepay your task','', '#post','Your posts');const panel=card();panel.classList.add('qr-card');root.append(panel);panel.append(el('p','Loading checkout…','busy'));
 const status=notice(),error=notice('',true),actions=el('div',undefined,'actions');root.append(status,error,actions);
 let task,expiry=0,invoice='',timer=null,working=false,finished=false;
 function schedule(){clearTimeout(timer);if(!finished&&active(g)&&!document.hidden)timer=setTimeout(()=>update(false),5000)}
 function wake(){clearTimeout(timer);if(active(g)&&!finished&&!document.hidden)update(false)}
 stopPolling=()=>{finished=true;clearTimeout(timer);document.removeEventListener('visibilitychange',wake)};
 async function copyBill(b,box){try{await navigator.clipboard.writeText(invoice);b.textContent='Copied'}catch{box.hidden=false;box.focus();box.select();status.textContent='Select and copy the invoice, then paste it into your Lightning wallet.'}}
 async function display(s){
  const mode=s.status;if(mode==='funded'||mode==='published'){finished=true;clearTimeout(timer);clear(panel);clear(actions);error.textContent='';panel.append(el('h2','Task published'),original('p',task.title,'detail'),el('p',sats(task.reward)+' reward','qty'));status.textContent='Payment confirmed. Workers can now open your task.';actions.append(actionLink('See published task',openTask(id)),actionLink('Browse Openwork tasks','#tasks',true),shareTask(id));return}
  if(mode==='expired'){finished=true;clearTimeout(timer);clear(panel);clear(actions);panel.append(el('h2','Invoice expired'));status.textContent='Do not pay this invoice. If you already paid, check its status.';actions.append(button('Check payment',()=>{finished=false;update(false)}),actionLink('Your posts','#post',true));return}
  if(mode==='confirming'){clear(panel);clear(actions);panel.append(el('h2','Confirming payment'));status.textContent='Keep this page or return through Your posts. Do not pay again.';actions.append(button('Check payment',()=>update(false),true));schedule();return}
  if(mode!=='unpaid')throw Error('Payment status is unavailable. Do not pay again until it is confirmed.');
  const next=s.invoice||invoice;if(!/^lnbc[0-9a-z]+$/i.test(next||'')||next.length>8192)throw Error('The wallet did not return a usable Lightning invoice.');
  const changed=next!==invoice||!panel.querySelector('canvas');invoice=next;expiry=Number(s.expiry||expiry)||0;
  if(expiry&&Date.now()>=expiry*1000){finished=true;clear(panel);clear(actions);panel.append(el('h2','Invoice expired'));status.textContent='Do not pay this invoice. Check its status if you already paid.';actions.append(button('Check payment',()=>{finished=false;update(false)}));return}
  if(changed){clear(panel);clear(actions);const amount=el('p',sats(task.reward),'qty'),canvas=el('canvas',undefined,'qr');canvas.setAttribute('aria-label','Lightning payment QR code');canvas.setAttribute('role','img');panel.append(original('h2',task.title),amount,canvas,el('p','Scan with a Lightning wallet, or open your wallet on this phone.','hint'));
   const box=el('textarea',undefined,'invoice-field');box.readOnly=true;box.value=invoice;box.hidden=true;box.setAttribute('aria-label','Lightning invoice');const copy=button('Copy invoice',()=>copyBill(copy,box),true);actions.append(actionLink('Open wallet','lightning:'+invoice),copy,button('Check payment',()=>update(false),true));panel.append(box);
   try{const {renderQR}=await import('/market-qr.js');if(active(g))await renderQR(canvas,invoice)}catch{canvas.hidden=true;error.textContent='QR code could not display. Use Open wallet or Copy invoice.'}
  }
  status.replaceChildren(el('span','Awaiting payment.'));if(expiry){const when=new Date(expiry*1000),time=el('time',when.toLocaleTimeString(document.documentElement.lang,{hour:'numeric',minute:'2-digit'}));time.dateTime=when.toISOString();status.append(' ',el('span','Invoice expires at'),' ',time)}schedule()
 }
 async function update(start){
  if(working||!active(g)||finished)return;working=true;clearTimeout(timer);error.textContent='';
  try{const s=await api('market/'+id+'/'+(start?'checkout':'sync'),{});if(active(g))await display(s)}catch(e){if(!active(g))return;error.textContent=errMsg(e);if(!invoice){clear(panel);panel.append(el('h2','Checkout unavailable'),el('p','Your task is saved. Come back to Your posts to continue.','hint'));clear(actions);actions.append(button('Try again',()=>update(start)),actionLink('Your posts','#post',true))}else schedule()}finally{working=false}
 }
 try{const d=await api('market/'+id);if(!active(g))return;task=d.task;if(!task)throw Error('Task unavailable.');if(task.state==='draft'&&task.media?.some(m=>m.type==='file'&&m.mime?.startsWith('video/'))){const media=mediaView(task);if(media)root.append(media)}if(task.removed){clear(panel);panel.append(el('h2','Removed from board'),actionLink('View task',openTask(id)));return}if(['published','claimed','submitted','completed'].includes(task.state)){clear(panel);panel.append(el('h2','Payment received'),original('p',task.title),actionLink('View task',openTask(id)),shareTask(id));return}document.addEventListener('visibilitychange',wake);await update(true)}catch(e){if(active(g))errorRetry(panel,e)}
}
async function taskDetail(id,g,fromBoard){head('Task','',fromBoard?'#home':'#tasks',fromBoard?'Jobs':'Openwork tasks');const panel=el('div',undefined,'stack');root.append(panel);panel.append(el('p','Loading task…','busy'));
 try{const [{task:t},w]=await Promise.all([api('market/'+id),api('market/'+id+'/work')]);if(!active(g))return;if(!t)throw Error('Task unavailable.');clear(panel);root.querySelector('h1').setAttribute('translate','no');root.querySelector('h1').textContent=t.title;document.title=t.title+' · OpenWork';const c=card();const r=el('div',undefined,'row');r.append(el('span',stateLabel(w.state||t.state),'state'),el('span',sats(t.reward)+' reward','reward'));c.append(r,original('p',t.details,'detail'));const media=mediaView(t);if(media&&!t.poster)c.append(media);panel.append(c);if(t.poster)panel.append(posterBrief(t));if(t.removed)c.append(el('p','Removed from board','state'));if(w.role==='requester'&&w.state!=='draft'&&!t.removed)panel.append(shareTask(t.id));if(t.poster&&(w.mine||w.role==='requester')&&(w.placements?.length||w.state==='claimed'||w.state==='submitted'))panel.append(proofList(t,w));
 const actionArea=card(),error=notice('',true);actionArea.classList.add('task-actions');panel.append(actionArea,error);let busy=false;
 if(w.mine||w.role==='requester'){api('planner/work/'+id+'/files').then(data=>{if(!active(g)||!data.files?.length)return;const section=card();section.append(el('h2',document.documentElement.lang==='es'?'Materiales de trabajo':'Work materials'));for(const file of data.files)section.append(a(file.name,file.url,'small-link'));actionArea.before(section)}).catch(()=>{})}
 function act(label,route,getBody,secondary=false){const b=button(label,async()=>{if(busy)return;error.textContent='';busy=true;b.disabled=true;try{const payload=getBody();if(payload===null)return;await session();await api('market/'+id+'/'+route,payload);if(active(g))await render()}catch(e){if(active(g))error.textContent=errMsg(e)}finally{busy=false;b.disabled=false}},secondary);return b}
 if(w.role==='requester'){
   if(w.state==='draft'){actionArea.append(el('h2','Awaiting prepayment'),el('p','Your task is private until payment is confirmed.','hint'),actionLink('Open checkout','#pay/'+id))}
   else if(w.state==='submitted'&&w.submission){actionArea.append(el('h2',t.poster?'Revisar la entrega':'Review submitted work'),original('p',w.submission.text,'detail'),el('p',t.poster?'Revisa cada foto y el afiche original antes de aceptar. Al aceptar se acredita el pago completo.':'Accepting credits the reward to the worker.','hint'));const row=el('div',undefined,'actions');row.append(act('Accept work','review',()=>({submission:w.submission.id,decision:'accept'})),act('Return task to list','review',()=>({submission:w.submission.id,decision:'reject'}),true));actionArea.append(row)}
   else{actionArea.append(el('h2',w.state==='completed'?'Work accepted':'Your task'),el('p',w.state==='removed'?'This task is no longer available to claim.':w.state==='published'?'Anyone can see this task and its reward.':w.state==='claimed'?'A worker has claimed the task.':w.state==='completed'?'The worker has been credited for this task.':'Check back here for updates.','hint'));if(w.submission?.text)actionArea.append(original('p',w.submission.text,'detail'))}
 }else if(w.state==='removed'){actionArea.append(el('p','This task is no longer available to claim.','hint'))}
 else if(w.state==='published'){actionArea.append(el('h2',t.poster?'Aceptar el encargo':'Work on this task'),el('p',t.poster?'Una persona completa todas las colocaciones para recibir la recompensa total. Revisa primero la zona y el afiche.':'Claim the task before starting so another worker cannot take the same spot.','hint'),act(t.poster?'Aceptar trabajo':'Claim task','claim',()=>({})))}
 else if(w.state==='claimed'&&w.mine&&t.poster){
  const done=w.placements?.length||0,count=t.poster.count;
  if(done<count){actionArea.append(el('h2','Completa las '+count+' colocaciones'),el('p','Registra cada afiche desde su ubicación. La entrega final se habilita al completar todas las fotos.','hint'));const dispose=placementCamera(panel,{task:t,work:w,api,session,alive:()=>active(g),reload:render});const previous=stopPolling;stopPolling=()=>{previous();dispose()}}
  const submit=act('Entregar trabajo','submit',()=>({text:'Se registraron '+count+' colocaciones para la revisión del solicitante.'}));submit.disabled=done<count;actionArea.append(submit);
 }
 else if(w.state==='claimed'&&w.mine&&!t.poster){actionArea.append(el('h2','Submit your work'));if(w.claimExpires)actionArea.append(el('p','Your spot is held until '+new Date(w.claimExpires).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})+'.','hint'));const form=el('form',undefined,'form');const note=field(form,'proof','What did you complete?','textarea',{required:true,maxLength:4000,placeholder:'Describe your result and include any supporting link.'}).n;const b=act('Submit work','submit',()=>{if(!form.reportValidity()||!note.value.trim())return null;return {text:note.value.trim()}});form.onsubmit=e=>{e.preventDefault();b.click()};form.append(b);actionArea.append(form)}
 else{const mine=w.mine===true;actionArea.append(el('h2',w.state==='completed'?'Task completed':w.state==='submitted'?'Work submitted':'Already claimed'),el('p',w.state==='completed'&&mine?'Your reward was credited.':w.state==='submitted'&&mine?'Your work is with the requester for review.':'This task is no longer available to claim.','hint'));if(mine&&w.submission?.text)actionArea.append(original('p',w.submission.text,'detail'));if(w.state==='completed'&&mine)actionArea.append(actionLink('Open Earnings','/league#earnings',true))}
 if(w.state==='claimed'||w.state==='submitted')panel.append(button('Refresh status',()=>render(),true))
 }catch(e){if(active(g))errorRetry(panel,e)}
}
let browsedJob;

// Market uploads are served as downloads. Preview only the verified image/video formats
// on the active card, using the MIME recorded at upload and the existing same-origin route.
function previewUpload(frame,job){
 const media=(job.media||[]).find(m=>m.type==='file'&&!(m.size>previewLimit)&&taskFileFormats.has(m.mime)&&/^(image|video)\//.test(m.mime)&&m.url==='/api/market/'+job.id+'/media');
 if(!media)return;
 const controller=new AbortController();
 let objectURL;
 (async()=>{
  const res=await fetch(media.url,{signal:controller.signal,credentials:'same-origin'});
  if(!res.ok||Number(res.headers.get('content-length'))>previewLimit){controller.abort();return}
  const bytes=await res.blob();
  if(controller.signal.aborted||!bytes.size||bytes.size>previewLimit)return;
  const isVideo=media.mime.startsWith('video/'),node=el(isVideo?'video':'img');
  if(isVideo){node.controls=true;node.playsInline=true;node.preload='metadata';node.setAttribute('aria-label',media.name)}
  else node.alt=media.name;
  node.onerror=()=>node.remove();
  objectURL=URL.createObjectURL(bytes.slice(0,bytes.size,media.mime));
  node.src=objectURL;frame.append(node);
 })().catch(()=>{/* The decorative cover remains when the preview is unavailable. */});
 return ()=>{controller.abort();if(objectURL)URL.revokeObjectURL(objectURL)};
}

function jobSlide(job,offset,titleSizer){
 const slide=el('article',undefined,'job-slide');
 const front=offset===0;
 if(!front){
  slide.setAttribute('aria-hidden','true');
  slide.classList.add('job-side');
 }
 const face=el('div',undefined,'job-face');
 const row=el('div',undefined,'row');
 row.append(el('span',job.im&&!job.funded?'AWAITING FUNDING':'PREPAID JOB','kicker'),el('span',job.im?'US$1 per response':job.campaign?'US$1 per placement':sats(job.reward),'reward'));
 const jobText=job.campaign||job.im?el:original;
 const body=el('div',undefined,'job-body'),copy=el('div',undefined,'job-copy'),media=el('div',undefined,'job-media');
 copy.append(jobText('p',job.details,'deck-detail'));
 let dispose;
 if(job.campaign&&Number.isInteger(job.placementsRemaining)){
  copy.append(el('p',posterAvailability(job.placementsRemaining),'state'));
 }
 body.append(copy,media);
 const heading=el('div',undefined,'job-heading');
 heading.append(jobText('h2',job.title));
 if(front&&titleSizer)heading.append(titleSizer);
 face.append(row,heading,body);
 if(front&&job.campaign){
  const group=campaignVideo();
  media.append(group.querySelector('video'));face.append(group.querySelector('poster-strip'));
 }else if(front&&job.im){
  const image=el('img'),caption=el('span','AI example','example-caption')
  image.className='testimonial-cover'
  image.alt='A woman holds up her phone to record a selfie video.'
  image.decoding='async'
  image.addEventListener('error',()=>{image.remove();caption.remove()},{once:true})
  image.src='/testimonial-selfie.webp'
  media.append(image,caption)
 }else if(front){dispose=previewUpload(media,job)}
 slide.append(face);
 return {slide,offset,dispose};
}

function jobCarousel(host,jobs){
 const carousel=el('section',undefined,'job-carousel');
 carousel.setAttribute('aria-label','Browse jobs');
 const stage=el('div',undefined,'job-stage');
 if(jobs.some(job=>job.campaign))stage.classList.add('has-posters');
 const frame=el('div',undefined,'job-window');
 frame.append(stage);
 const view=actionLink('View job','#home');
 view.classList.add('job-view');
 const browse=el('div',undefined,'job-browse');
 const position=el('span',undefined,'job-position');
 const announcement=el('p',undefined,'job-announcement');
 announcement.setAttribute('role','status');
 let index=Math.max(0,jobs.findIndex(job=>job.id===browsedJob));
 let turning=false;
 let slides=[];
 // Only the neighbouring cards are mounted. Size the active title row to every title
 // so the cards and controls stay put as jobs change, even after a language switch.
 const titleSizer=el('div',undefined,'job-title-sizer');
 titleSizer.setAttribute('aria-hidden','true');
 if(jobs.length>1)for(const job of jobs)titleSizer.append((job.campaign||job.im?el:original)('span',job.title));
 const wrap=value=>(value+jobs.length)%jobs.length;
 const reducedMotion=matchMedia('(prefers-reduced-motion: reduce)');
 const previous=button('Previous',()=>move(-1),true);
 const next=button('Next',()=>move(1),true);
 for(const [control,glyph,prepend] of [[previous,'‹',true],[next,'›',false]]){
  const chevron=el('span',glyph,'job-chevron');
  chevron.setAttribute('aria-hidden','true');
  if(prepend)control.prepend(chevron);
  else control.append(chevron);
 }
 browse.append(previous,position,next);
 browse.hidden=jobs.length<2;
 carousel.append(frame,view,browse,announcement);
 host.append(carousel);

 function paint(progress){
  for(const {slide,offset} of slides){
   const relative=offset-progress;
   const distance=Math.abs(relative);
   slide.style.setProperty('--relative',relative);
   slide.style.setProperty('--distance',distance);
   slide.style.zIndex=Math.round(100-distance*10);
  }
 }

 const releaseMedia=()=>{for(const item of slides)item.dispose?.()};
 function select(){
  releaseMedia();
  const job=jobs[index];
  const offsets=jobs.length===1?[0]:[-1,0,1];
  slides=offsets.map(offset=>jobSlide(jobs[wrap(index+offset)],offset,titleSizer));
  paint(0);
  stage.replaceChildren(...slides.map(({slide})=>slide));
  position.textContent=`${index+1} of ${jobs.length}`;
  view.href=job.im?'#first-impressions':job.campaign?'#caracas-posters':openTask(job.id)+'/jobs';
 }

 function move(direction){
  if(turning)return;
  function finish(){
   turning=false;
   view.removeAttribute('aria-disabled');
   index=wrap(index+direction);
   browsedJob=jobs[index].id;
   select();
   const job=jobs[index],jobText=job.campaign||job.im?el:original;
   announcement.replaceChildren(el('span',position.textContent),document.createTextNode('. '),jobText('span',job.title));
  }
  if(reducedMotion.matches){finish();return}
  turning=true;
  view.setAttribute('aria-disabled','true');
  const entering=jobSlide(jobs[wrap(index+direction*2)],direction*2);
  slides.push(entering);
  paint(0);
  stage.append(entering.slide);
  let start;
  function animate(timestamp){
   if(!stage.isConnected)return;
   start??=timestamp;
   const time=Math.min(1,(timestamp-start)/300);
   if(time===1||reducedMotion.matches){finish();return}
   paint(direction*time*time*(3-2*time));
   requestAnimationFrame(animate);
  }
  requestAnimationFrame(animate);
 }

 view.addEventListener('click',event=>{
  if(turning){event.preventDefault();return}
  browsedJob=jobs[index].id;
 });
 browse.addEventListener('keydown',event=>{
  if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight')return;
  event.preventDefault();
  move(event.key==='ArrowLeft'?-1:1);
 });
 select();
 return releaseMedia;
}

async function deck(g){
 document.title=homePageTitle;root.replaceChildren(homeHeading);
 const slot=el('div'),links=el('div',undefined,'deck-links');root.append(slot,links);
 let jobs=[],feed=null,loadError=false;
 function show(){
  if(!active(g))return;clear(slot);clear(links);
  if(jobs.length)stopPolling=jobCarousel(slot,jobs);
  else if(!loadError)slot.append(el('h2','No paid jobs available'));
  if(loadError)links.append(el('span','Live jobs couldn’t load.', 'hint'),button('Retry live jobs',()=>render(),true));
  if(feed?.assigned?.length)links.append(a('Your work','#tasks','small-link'));
 }
 {slot.append(el('p','Loading jobs…','hint'));try{const [market,campaign,im]=await Promise.all([api('market'),api('caracas').catch(()=>null),api('impressions').catch(()=>null)]);feed=market;if(!active(g))return;const own=new Set((feed.mine||[]).map(x=>x.id));jobs=[...(fundedCampaign(campaign,feed.paidOpen)?[{id:'caracas-posters',campaign:true,placementsRemaining:campaign.placementsRemaining,title:'Coloca un afiche por la libertad de los presos políticos',details:'La meta es pegar hasta 250 afiches en Venezuela antes de las 2:00 p. m., hora de Caracas. Máximo cinco por persona.'}]:[]),...(im?[{id:'first-impressions',im:true,funded:im.funded,title:impressionTitle,details:'Five paid video spots. After you put up the poster, send us a video about your experience using the app.'}]:[]),...(feed.tasks||[]).filter(t=>t.state==='published'&&idOK(t.id)&&!own.has(t.id)&&feed.paidOpen)]}catch{loadError=true}}
 show()
}
const impressionTitle='Task 2 · Record a video testimonial'
const impressionDirectLimit=96*1024*1024,impressionLimit=900_000_000
const impressionTypes='video/*,.mp4,.m4v,.mov,.webm,.3gp,.3gpp,.3g2,.3gp2,.3gpp2'
const impressionStates=new Set(['pending','accepted','declined'])

function newImpressionAttempt(){
 try{
  if(crypto.randomUUID)return crypto.randomUUID()
  const b=crypto.getRandomValues(new Uint8Array(16));b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128
  const hex=Array.from(b,v=>v.toString(16).padStart(2,'0')).join('')
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-')
 }catch{return null}
}
function impressionResult(panel,heading,d,focus=false){
 const state=impressionStates.has(d.mine)?d.mine:d.funded?'full':'unfunded'
 const [title,copy]={
  pending:['Video submitted','Leo will review your video. You can check its status here.'],
  accepted:['Video approved','Your US$1 reward is in Earnings.'],
  declined:['Video declined','Leo reviewed your video. No reward was issued.'],
  full:['All five spots are taken','Submissions are closed for now.'],
  unfunded:['Waiting for funding','You can submit a video once Leo funds this job.']
 }[state]
 heading.textContent=title;panel.classList.add('impression-result')
 panel.replaceChildren(el('p',copy,'impression-note'))
 if(state==='accepted')panel.append(actionLink('Open Earnings','/league#earnings',true))
 if(focus)heading.focus()
}

// The native camera and library keep private clips on the phone until the contributor submits.
function impressionUpload(panel,heading,g,d){
 const meta=el('div',undefined,'impression-meta')
 meta.append(el('strong','US$1 per approved video'),el('span',d.remaining+' of 5 spots available'))
 const prompt=el('p','After you put up the poster, send us a video about your experience using the app.','impression-prompt')
 panel.before(prompt,meta)
 const title=el('h2','Your video'),hint=el('p','MP4, MOV, WebM or 3GP · Up to 900 MB','impression-note');title.tabIndex=-1
 const choices=el('div',undefined,'impression-choices');choices.id='impression-choices'
 const record=button('Record a video',()=>{tell('If your library opens, record in your Camera app, then choose the saved video here.');openPicker(cam,'record_tapped')}),choose=button('Choose a video',()=>openPicker(pick,'choose_tapped'),true)
 record.classList.add('impression-record');choose.classList.add('impression-choose')
 const cam=el('input'),pick=el('input')
 for(const input of [cam,pick]){input.type='file';input.hidden=true;input.accept=impressionTypes}
 cam.accept='video/*';cam.setAttribute('capture','user')
 choices.append(record,choose,cam,pick)
 const clip=el('figure',undefined,'impression-clip'),preview=el('video'),filename=original('figcaption','')
 clip.hidden=true;preview.playsInline=true;preview.controls=true;preview.preload='metadata';preview.setAttribute('aria-label','Video preview')
 const fallback=el('p','This phone can’t play the preview. You can still submit this file.','impression-note');fallback.hidden=true
 clip.append(preview,fallback,filename)
 const actions=el('div',undefined,'impression-submit'),send=button('Submit video',submit)
 const change=button('Change video',()=>{choices.hidden=!choices.hidden;change.setAttribute('aria-expanded',String(!choices.hidden));if(!choices.hidden)record.focus()},true)
 change.setAttribute('aria-controls',choices.id);actions.hidden=true;actions.append(send,change)
 const status=el('p','','impression-status');status.setAttribute('role','status')
 const meter=el('div',undefined,'impression-meter'),bar=el('progress'),pct=el('span');bar.max=100;bar.setAttribute('aria-label','Video upload progress');pct.setAttribute('aria-hidden','true');meter.hidden=true;meter.append(bar,pct)
 const policy=el('div',undefined,'impression-policy')
 policy.append(el('p','One video per person. Honest feedback earns the same US$1.'),el('p','We’ll ask before publishing your video and label it as a paid testimonial.'))
 panel.append(title,hint,clip,actions,choices,status,meter,policy)
 let selected=null,selectedAttempt=null,uploadKey=null,url='',request=null,busy=false,disposed=false,parts=null
 const pickerAttempts=new Map()
 function openPicker(input,event){
  if(busy||disposed)return
  const attempt=newImpressionAttempt();pickerAttempts.set(input,attempt);impressionEvent(attempt,event)
  // Keep the native camera/library in the original user gesture.
  try{input.click()}catch(e){
   const denied=['SecurityError','NotAllowedError'].includes(e?.name);pickerAttempts.delete(input)
   impressionEvent(attempt,'validation_failed',denied?'picker_denied':'picker_error')
   tell(denied?'Your browser blocked the picker. Allow camera or photo access, or choose a saved video.':'The picker didn’t open. Try Choose a video or reopen the page.',true)
  }
 }
 function pickerCancelled(e){
  impressionEvent(pickerAttempts.get(e.target),'picker_cancelled');pickerAttempts.delete(e.target)
 }
 function release(){preview.onerror=null;preview.removeAttribute('src');preview.load();if(url)URL.revokeObjectURL(url);url=''}
 function abandonParts(){
  const previous=parts;parts=null
  if(!previous?.uploadId)return
  fetch('/api/impressions/upload-cancel',{method:'POST',credentials:'same-origin',mode:'same-origin',keepalive:true,headers:{'Content-Type':'application/json','X-OpenWork-Attempt':previous.attempt},body:JSON.stringify({uploadId:previous.uploadId})}).catch(()=>{})
 }
 function cleanup(){if(disposed)return;disposed=true;selected=null;window.removeEventListener('pagehide',leaving);if(request)request.abort();abandonParts();release()}
 function leaving(e){if(!e.persisted)cleanup();else if(request)request.abort()}
 window.addEventListener('pagehide',leaving)
 stopPolling=cleanup
 function tell(text,error=false){status.classList.toggle('is-error',error);status.textContent=text}
 function outcome(result){cleanup();prompt.remove();meta.remove();impressionResult(panel,heading,result,true)}
 function fileChosen(input,attempt){
  if(busy||disposed)return
  const file=input.files?.[0];input.value=''
  if(!file){impressionEvent(attempt,'picker_cancelled');return}
  impressionEvent(attempt,'video_selected')
  // Mobile pickers can omit the MIME type or give a generic type. Let the server check those bytes.
  const type=file.type.toLowerCase(),knownFormat=/\.(mp4|m4v|mov|webm|3gp|3gpp|3g2|3gp2|3gpp2)$/i.test(file.name)||/^video\/(mp4|x-m4v|quicktime|webm|3gpp2?)$/.test(type)
  const unsupported=!knownFormat&&/^(image|audio|video|text)\//.test(type)
  const issue=!file.size?['empty_file','This video is empty. Record or choose another one.']:file.size>impressionLimit?['too_large','This video is over 900 MB. Trim it on your phone or record a shorter clip.']:unsupported?['unsupported_format','Choose a video saved as MP4, MOV, WebM or 3GP.']:null
  if(issue){impressionEvent(attempt,'validation_failed',issue[0]);tell(issue[1],true);return}
  abandonParts();release();selected=file;selectedAttempt=attempt;uploadKey=file.size>impressionDirectLimit?newImpressionAttempt():null;clip.hidden=actions.hidden=false;choices.hidden=true;hint.hidden=true;fallback.hidden=true;preview.hidden=false
  heading.textContent='Review your video';title.hidden=prompt.hidden=true;filename.textContent=file.name;change.setAttribute('aria-expanded','false');send.textContent='Submit video';tell(file.size>impressionDirectLimit?'Keep this page open while your video uploads.':'')
  preview.onerror=()=>{preview.hidden=true;fallback.hidden=false}
  try{url=URL.createObjectURL(file);preview.src=url}catch{preview.hidden=true;fallback.hidden=false}
  heading.focus()
 }
 pick.onchange=cam.onchange=e=>{
  const input=e.target,attempt=pickerAttempts.get(input)||newImpressionAttempt();pickerAttempts.delete(input)
  try{fileChosen(input,attempt)}catch{
   impressionEvent(attempt,'validation_failed','unknown')
   tell('This video could not be opened. Choose it again or select a different video.',true)
  }
 }
 pick.oncancel=cam.oncancel=pickerCancelled
 function progress(bytes,total){if(disposed)return;const n=Math.min(100,Math.floor(100*bytes/total));bar.value=n;pct.textContent=n+'%'}
 const badResponse=()=>Object.assign(Error(),{reason:'invalid_response'})
 function sendBody(endpoint,body,attempt,{json=false,headers={},onProgress,onSent}={}){
  return new Promise((resolve,reject)=>{
   if(disposed||!active(g)){reject(Object.assign(Error(),{reason:'aborted'}));return}
   const x=request=new XMLHttpRequest()
   x.open('POST','/api/impressions/'+endpoint);x.responseType='json';x.timeout=json&&endpoint!=='upload-finish'?45000:15*60*1000
   if(attempt)x.setRequestHeader('X-OpenWork-Attempt',attempt)
   if(json)x.setRequestHeader('Content-Type','application/json')
   for(const [k,v] of Object.entries(headers))x.setRequestHeader(k,v)
   x.upload.onprogress=e=>{if(!disposed&&e.lengthComputable)onProgress?.(e.loaded,e.total)}
   x.upload.onload=()=>{if(!disposed)onSent?.()}
   x.onload=()=>{if(x.status>=200&&x.status<300){resolve(x.response);return}
    const reason=x.status===413?(x.response?.error?'file_size':'edge_limit'):x.status===415?'unsupported_format':x.status===429?(x.response?.error?'capacity':'rate_limited'):'rejected'
    reject(Object.assign(Error(),{status:x.status,reason}))
   }
   for(const [signal,reason] of [['ontimeout','timeout'],['onerror','network'],['onabort','aborted']])x[signal]=()=>reject(Object.assign(Error(),{reason}))
   x.send(json?JSON.stringify(body):body)
  })
 }
 const confirmCopy=()=>tell('Confirming your submission…')
 async function upload(file,attempt){
  impressionEvent(attempt,'upload_started')
  let result
  if(file.size<=impressionDirectLimit){
   result=await sendBody('submit',file,attempt,{headers:{'X-OpenWork-Video-Bytes':String(file.size)},onProgress:progress,onSent:()=>{progress(1,1);confirmCopy()}})
  }else{
   if(!parts){
    const start=await sendBody('upload-start',{bytes:file.size,uploadKey},attempt,{json:true})
    if(typeof start?.uploadId!=='string'||!start.uploadId||!Number.isSafeInteger(start.chunkBytes)||start.chunkBytes<=0||start.chunkBytes>impressionDirectLimit)throw badResponse()
    parts={uploadId:start.uploadId,chunkBytes:start.chunkBytes,next:1,attempt}
   }
   const u=parts,count=Math.ceil(file.size/u.chunkBytes)
   for(;u.next<=count;u.next++){
    const from=(u.next-1)*u.chunkBytes,to=Math.min(file.size,from+u.chunkBytes),endpoint='upload-part?uploadId='+encodeURIComponent(u.uploadId)+'&part='+u.next
    const message='Uploading part '+u.next+' of '+count+'. Keep this page open.'
    const sendPart=()=>{tell(message);progress(from,file.size);return sendBody(endpoint,file.slice(from,to),u.attempt,{onProgress:n=>progress(from+n,file.size)})}
    try{await sendPart()}catch(e){
     if(disposed||!active(g)||e.reason==='aborted'||!(e.reason==='network'||e.reason==='timeout'||e.status===408||e.status>=500))throw e
     tell('Connection interrupted. Retrying this part…')
     await new Promise(resolve=>setTimeout(resolve,1000));if(disposed||!active(g))throw Object.assign(Error(),{reason:'aborted'})
     await sendPart()
    }
    progress(to,file.size)
   }
   confirmCopy()
   result=await sendBody('upload-finish',{uploadId:u.uploadId},u.attempt,{json:true})
  }
  if(!impressionStates.has(result?.mine))throw badResponse()
  parts=null;return result
 }
 async function submit(){
  if(!selected||busy||disposed)return
  busy=true;choices.hidden=true;change.setAttribute('aria-expanded','false');send.disabled=change.disabled=pick.disabled=cam.disabled=record.disabled=choose.disabled=true
  meter.hidden=false;bar.removeAttribute('value');pct.textContent='';tell('Preparing upload…')
  const attempt=selectedAttempt
  let attempted=false,startingSession=false
  try{
   // A cloud-backed or deleted phone file may exist in the picker but no longer be readable.
   try{await selected.slice(0,1).arrayBuffer()}catch{throw Object.assign(Error(),{reason:'file_read'})}
   if(disposed||!active(g))return
   startingSession=true;await session();startingSession=false;if(disposed||!active(g))return
   attempted=true;tell('Uploading your video…');const result=await upload(selected,attempt)
   if(!disposed&&active(g))outcome(result)
  }catch(e){
   const expired=!!uploadKey&&(e?.status===404||e?.status===410)
   const failure=startingSession||e?.status===401?'session':expired?'expired':e?.reason==='network'&&navigator.onLine===false?'offline':e?.reason||(['NotReadableError','NotFoundError'].includes(e?.name)?'file_read':'unknown')
   if(disposed||!active(g)){if(attempted)impressionEvent(attempt,'upload_failed',failure);return}
   // If the reply was lost (or the spot was taken), check the contributor's own status before offering a retry.
   if(attempted&&![400,401,403,413,415].includes(e.status)){
    tell('Checking whether your video arrived…')
    const state=await api('impressions').catch(()=>null)
    if(impressionStates.has(state?.mine)){if(!disposed&&active(g))outcome(state);return}
    const closed=state?.funded===false||(state?.funded===true&&state.remaining===0)
    impressionEvent(attempt,'upload_failed',closed?'no_spot':failure)
    if(disposed||!active(g))return
    if(closed){outcome(state);return}
   }else impressionEvent(attempt,'upload_failed',failure)
   if(expired){parts=null;uploadKey=newImpressionAttempt()}
   tell(e.status===429?'Uploads are busy. Keep your video selected and retry in a few minutes.':failure==='file_read'?'Your phone couldn’t read this video. Save it to your phone and choose it again.':e.status===415?'Choose a video saved as MP4, MOV, WebM or 3GP.':e.status===413?'This video could not be accepted. Trim it on your phone or choose a smaller file.':expired?'Your upload expired. Tap Retry upload to restart with this video.':parts?'Your video is still selected. Tap Retry upload to continue where you left off.':attempted?'We couldn’t confirm your submission. Your video is still selected.':'Couldn’t start the upload. Your video is still selected.',true)
   if(e.status===413||e.status===415||failure==='file_read'){abandonParts();actions.hidden=true;choices.hidden=false;hint.hidden=false}
   else send.textContent='Retry upload'
  }finally{
   request=null
   if(!disposed&&active(g)){busy=false;meter.hidden=true;send.disabled=change.disabled=pick.disabled=cam.disabled=record.disabled=choose.disabled=false}
  }
 }
}

async function testimonialReviews(g){
 const current=()=>active(g),signIn='/league?from=testimonial-reviews#signin'
 document.title='Review testimonials · OpenWork'
 const page=el('div',null,'testimonial-reviews'),header=el('header',null,'tr-heading')
 const title=el('h1','Review testimonials'),message=el('p',null,'tr-message')
 message.setAttribute('role','status');message.tabIndex=-1
 const tabs=el('div',null,'tr-tabs'),panels={},tabButtons={},gate=el('section',null,'tr-body')
 tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','Testimonial status')
 tabs.hidden=gate.hidden=true
 let view='pending',request=0,saving=false
 for(const [key,label] of [['pending','Pending'],['approved','Approved']]){
  const panel=el('section',null,'tr-body'),tab=button(label,()=>select(key))
  tab.id='tr-tab-'+key;tab.dataset.copyKey='tr-'+key;panel.id='tr-panel-'+key
  tab.setAttribute('role','tab');tab.setAttribute('aria-controls',panel.id)
  tab.setAttribute('aria-selected',String(view===key));tab.tabIndex=view===key?0:-1
  panel.setAttribute('role','tabpanel');panel.setAttribute('aria-labelledby',tab.id);panel.hidden=view!==key
  tab.onkeydown=e=>{
   const other=key==='pending'?'approved':'pending'
   const next={ArrowLeft:other,ArrowRight:other,Home:'pending',End:'approved'}[e.key]
   if(next){e.preventDefault();tabButtons[next].focus()}
  }
  panels[key]=panel;tabButtons[key]=tab;tabs.append(tab)
 }
 header.append(el('p','Task 2 · Leo L.','impression-byline'),title)
 page.append(a('Back to profile','/league#you','back'),header,message,tabs,gate,...Object.values(panels));root.replaceChildren(page)
 function select(next){
  if(!current()||saving||view===next)return
  panels[view].replaceChildren();view=next
  for(const [key,tab] of Object.entries(tabButtons)){
   panels[key].hidden=key!==view;tab.setAttribute('aria-selected',String(key===view));tab.tabIndex=key===view?0:-1
  }
  load()
 }
 function gated(status){
  const denied=status===403,actions=el('div',null,'tr-actions')
  tabs.hidden=true
  for(const panel of Object.values(panels)){panel.replaceChildren();panel.hidden=true}
  actions.append(a(denied?'Sign in with another account':'Sign in with Nostr',signIn,'action'))
  gate.replaceChildren(el('h2','Reviewer access'),el('p','Use the Nostr account assigned to this campaign.'),actions);gate.hidden=false
 }
 function toolbar(heading){const top=el('div',null,'tr-toolbar');top.append(el('h2',heading),button('Refresh',()=>load(),true));return top}
 function videoRow(id,at,when,captions){
  const row=el('li',null,'tr-item'),label=el('div',null,'tr-label')
  label.append(el('h3','Video testimonial'))
  const date=new Date(at)
  if(Number.isFinite(at)&&Number.isFinite(date.getTime())){
   const t=el('time',date.toLocaleString());t.dateTime=date.toISOString();t.dataset.localMinute=''
   if(when){const stamp=el('span',null,'tr-stamp');stamp.append(el('span',when),document.createTextNode(' '),t);label.append(stamp)}else label.append(t)
  }
  const url='/api/impressions/video?id='+encodeURIComponent(id),v=el('video'),fallback=el('p',null,'tr-playback')
  v.controls=true;v.playsInline=true;v.preload='none';v.src=url;v.setAttribute('aria-label','Play testimonial')
  const original=a('Open original video',url,'small-link');original.target='_blank';original.rel='noreferrer'
  fallback.append(el('span','Can’t play this video here?'),document.createTextNode(' '),original);fallback.hidden=true
  // Saves the file under its own name and extension (src/impression-video.js), such as testimonial-2026-12-03-ab12cd34.mp4.
  const save=a('Download video',url+'&download=1','small-link');save.download=''
  const captionStatus=el('p',null,'tr-caption-status hint')
  const captionId='tr-caption-'+id;captionStatus.id=captionId;captionStatus.setAttribute('role','status');v.setAttribute('aria-describedby',captionId)
  if(captions?.state==='ready'&&/^[a-z]{2,3}$/.test(captions.language)){
   const track=el('track');track.kind='captions';track.srclang=captions.language;track.label='Automatic captions';track.default=true
   track.src='/api/impressions/captions.vtt?id='+encodeURIComponent(id)
   captionStatus.textContent='Automatic captions in the spoken language.'
   track.addEventListener('error',()=>{captionStatus.textContent='Captions are unavailable.'})
   v.append(track);track.track.mode='showing'
  }else captionStatus.textContent=captions?.state==='pending'?'Captions are not ready yet.':captions?.state==='no-speech'?'No speech was detected in this video.':'Captions are unavailable.'
  v.addEventListener('error',()=>{fallback.hidden=false});row.append(label,v,captionStatus,save,fallback)
  return row
 }
 function queue(data){
  if(data?.reviewer!==true||!Array.isArray(data.queue)||!data.queue.every(x=>x?.answer==='video:v1'&&idOK(x.id)&&typeof x.canReview==='boolean'))throw Error('Queue unavailable')
  const body=panels.pending
  body.replaceChildren(toolbar(data.queue.length===1?'1 submission to review':data.queue.length+' submissions to review'))
  if(!data.queue.length){body.append(el('p','You’re all caught up. New videos will appear here.','tr-empty'));return}
  const list=el('ol',null,'tr-list')
  for(const item of data.queue){
   const row=videoRow(item.id,item.at,null,item.captions)
   if(!item.canReview){row.append(el('p','You can’t review your own submission.','hint'));list.append(row);continue}
   const choices=el('div',null,'tr-actions'),confirmation=el('div',null,'tr-confirm')
   const approve=button('Approve and credit',()=>decide(item.id,'accepted'))
   const decline=button('Decline',()=>{choices.hidden=true;confirmation.hidden=false;cancel.focus()},true)
   const cancel=button('Cancel',()=>{choices.hidden=false;confirmation.hidden=true;decline.focus()},true)
   confirmation.hidden=true
   confirmation.append(el('p','Decline this submission without crediting the worker?'),cancel,button('Confirm decline',()=>decide(item.id,'declined'),true))
   choices.append(approve,decline)
   if(Number.isSafeInteger(data.reward)&&data.reward>0)row.append(el('p',data.reward.toLocaleString('en-US')+' sats on approval','tr-reward'))
   row.append(choices,confirmation);list.append(row)
  }
  body.append(list)
 }
 function approved(data){
  if(!Array.isArray(data?.approved)||!data.approved.every(x=>idOK(x?.id)))throw Error('History unavailable')
  const body=panels.approved,n=data.approved.length
  body.replaceChildren(toolbar(n===1?'1 approved video':n+' approved videos'))
  if(!n){body.append(el('p','No approved videos yet. Videos you approve will appear here with their reward details.','tr-empty'));return}
  const list=el('ol',null,'tr-list')
  for(const item of data.approved){
   const row=videoRow(item.id,item.creditedAt,'Reward credited',item.captions)
   if(Number.isSafeInteger(item.creditedSats)&&item.creditedSats>0&&(item.workerHandle||item.workerAlias)){
    const credit=el('dl',null,'tr-credit'),handle=item.workerHandle||'#'+item.workerAlias
    credit.append(el('dt','Credited worker'),original('dd',handle,'tr-credit-worker'),el('dt','Credited amount'),el('dd',sats(item.creditedSats),'tr-credit-amount'))
    row.append(credit)
   }else row.append(el('p','Credit details are unavailable for this video.','hint'))
   list.append(row)
  }
  body.append(list)
 }
 async function load(note=''){
  if(!current()||saving)return
  const seq=++request,body=panels[view],history=view==='approved',latest=()=>current()&&seq===request
  message.textContent=note;body.replaceChildren(el('p',history?'Loading approved videos…':'Loading testimonials…','hint'));body.setAttribute('aria-busy','true')
  try{
   const result=await api(history?'impressions/approved?captions=1':'impressions/review?captions=1');if(!latest())return
   if(history)approved(result);else queue(result)
   tabs.hidden=false
  }catch(e){
   if(!latest())return
   if(e.status===401||e.status===403)gated(e.status)
   else body.replaceChildren(el('p',history?'Could not load approved videos.':'Could not load the review queue.'),button('Try again',()=>load(note),true))
  }finally{if(latest())body.setAttribute('aria-busy','false')}
  return latest()
 }
 function lock(value){for(const b of page.querySelectorAll('button'))b.disabled=value;panels.pending.setAttribute('aria-busy',String(value))}
 async function decide(id,state){
  if(!current()||saving||view!=='pending')return;saving=true;lock(true);message.textContent='Saving decision…'
  let unknown=false
  try{
   const data=await api('impressions/review?captions=1',{id,state});if(!current())return
   if(!Array.isArray(data?.queue)||data.queue.some(x=>x.id===id))throw Error('Unconfirmed')
   queue(data);message.textContent=state==='accepted'?'Approved. The reward is in the worker’s Earnings.':'Submission declined.'
  }catch(e){
   if(!current())return
   if(e.status===401||e.status===403){gated(e.status);message.textContent='Unable to save this decision.'}
   else{unknown=true;message.textContent=e.status===409?'This submission has already been reviewed.':'Could not confirm your decision. Check the refreshed queue before trying again.'}
  }finally{
   saving=false
   if(current()){
    lock(false)
    if(!unknown||await load(message.textContent))message.focus({preventScroll:true})
   }
  }
 }
 await load()
}

async function impressionPage(g,funding){
 let box,title,participantView=!funding,departed=false
 const leavingForm=()=>{departed=true}
 window.addEventListener('pagehide',leavingForm,{once:true})
 if(funding){head('Fund five first impressions','Leo L. · US$1 per approved video · 5 spots');box=card();root.append(box)}
 else{
  const page=el('div',undefined,'impression-page'),heading=el('div',undefined,'impression-heading')
  title=el('h1','Share your video');title.tabIndex=-1;heading.append(el('p','Task 2 · Leo L.','impression-byline'),title)
  box=el('section',undefined,'impression-panel');box.append(el('p','Loading job…','impression-note'))
  page.append(a('← Jobs','#home','back'),heading,box);root.replaceChildren(page);document.title='Share your video · OpenWork'
 }
 try{
 if(funding){const d=await api('impressions/fund');if(!active(g))return
 if(d.funded){box.append(el('p','Payment confirmed. The five rewards are funded.'),actionLink('Open job','#first-impressions'));return}
 if(!d.funded){const poll=setInterval(async()=>{try{if((await api('impressions/fund')).funded&&active(g))render()}catch{}},12000);stopPolling=()=>clearInterval(poll)}
 if(!d.invoice){box.append(el('p','No payable invoice is available.'));return}
 const canvas=el('canvas',undefined,'qr');canvas.setAttribute('aria-label','Lightning invoice for five testimonials')
 box.append(el('h2',sats(d.total)),canvas,actionLink('Open Lightning wallet','lightning:'+d.invoice),button('Copy invoice',async()=>{await navigator.clipboard.writeText(d.invoice)}));await (await import('/market-qr.js')).renderQR(canvas,d.invoice);return}
 const d=await api('impressions');if(!active(g))return
 if(d?.reviewer)participantView=false
 if(typeof d?.funded!=='boolean'||!Number.isInteger(d.remaining)||d.remaining<0)throw Error('Could not load the video job. Try again.')
 clear(box)
 if(d.reviewer){title.textContent='Video testimonials';box.append(actionLink('Review testimonials','#testimonial-reviews'));return}
 if(impressionStates.has(d.mine)||!d.funded||!d.remaining){impressionResult(box,title,d);return}
 impressionUpload(box,title,g,d)
 }catch(e){
  if(active(g)&&!departed){errorRetry(box,e);if(participantView){
   // WebKit can report a cancelled navigation as a failed fetch just before pagehide.
   await new Promise(resolve=>setTimeout(resolve,100))
   if(active(g)&&!departed)impressionEvent(newImpressionAttempt(),'validation_failed','form_unavailable')
  }}
 }finally{window.removeEventListener('pagehide',leavingForm)}
}

function render(){if(location.hash==='#room-screen')history.replaceState(history.state,'',location.pathname+location.search);stopPolling();stopPolling=()=>{};const g=++generation;const [route,id,source]=location.hash.replace(/^#/,'').split('/');
 root.classList.toggle('job-detail',['task','first-impressions','caracas-posters','caracas-demo','leo-caracas','room'].includes(route));
 if(route==='venue-test'){const key=id;if(key)history.replaceState(null,'',location.pathname+location.search+'#venue-test');presentation(root,'venue-test',{api,session,active:()=>active(g),onLeave:fn=>stopPolling=fn,key})}else if(route==='testimonial-reviews')testimonialReviews(g);else if(route==='first-impressions'||route==='fund-first-impressions')impressionPage(g,route==='fund-first-impressions');else if(['room','poster-dashboard','poster-map'].includes(route))presentation(root,route,{api,session,active:()=>active(g),onLeave:fn=>stopPolling=fn});else if(route==='admin')showJobAdmin(root,id,{api,active:()=>active(g)});else if(route==='work')deck(g);else if(route==='tasks')tasks(g);else if(route==='post')post(g,id);else if(route==='caracas-demo'||route==='caracas-demo-fund'){if(id)history.replaceState(null,'',location.pathname+location.search+'#'+route);const options={api,session,active:()=>active(g),onLeave:f=>stopPolling=f,key:id};if(route==='caracas-demo'){history.replaceState(null,'',location.pathname+location.search+'#caracas-posters');showCampaign(root,false,{...options,key:null})}else showDemoFunding(root,options)}else if(route==='leo-caracas'||route==='caracas-posters'){if(route==='leo-caracas'&&id&&id!=='manage')history.replaceState(null,'',location.pathname+location.search+'#leo-caracas');showCampaign(root,route==='leo-caracas',{api,session,active:()=>active(g),onLeave:f=>stopPolling=f,key:route==='leo-caracas'?id:null})}else if(route==='pay'&&idOK(id))checkout(id,g);else if(route==='task'&&idOK(id))taskDetail(id,g,source==='jobs');else {if(['practice-job','demo'].includes(route))history.replaceState(null,'',location.pathname+location.search+'#home');deck(g)}root.focus({preventScroll:true});window.scrollTo(0,0)}
setupLanguage();refreshAccount().catch(()=>{});window.addEventListener('hashchange',()=>{for(const action of document.querySelectorAll('[data-home-sign-out],[data-earnings-setup]'))action.hidden=true;refreshAccount().catch(()=>{});render()});window.addEventListener('pageshow',e=>{if(e.persisted){refreshAccount().catch(()=>{});render()}});window.addEventListener('pagehide',()=>stopPolling());render();
