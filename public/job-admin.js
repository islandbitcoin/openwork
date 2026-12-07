import {account,localDay,signIn} from './account.js';

const states = {
 open:'Open', in_progress:'In progress', in_review:'Awaiting review',
 completed:'Completed', removed:'Removed from board', awaiting_funding:'Awaiting funding'
};
const kinds = {
 marketplace:'Marketplace job', poster_job:'Poster job',
 campaign:'Poster campaign', testimonials:'Video testimonials'
};
const format = new Intl.NumberFormat('en-US');
const sats = amount => format.format(amount)+' sats';

function el(tag, text, className) {
 const node = document.createElement(tag);
 if (text !== undefined) node.textContent = text;
 if (className) node.className = className;
 return node;
}

function link(label, href, style = 'action secondary') {
 return Object.assign(el('a',label,style),{href});
}

function button(label, onClick, style = 'action secondary') {
 return Object.assign(el('button',label,style),{type:'button',onclick:onClick});
}

const glyphs = {
 lock:'M6 10V7a6 6 0 0 1 12 0v3 M5 10h14v11H5z M12 14v3',
 refresh:'M20 10a8 8 0 1 0-.9 6.5 M20 4v6h-6',
 queue:'M4 7h13v13H4z M8 3h13v13 M8 12h5 M8 16h3',
 arrow:'M4 12h15 M13 6l6 6-6 6',
 wallet:'M3 7h16v13H3z M3 7l12-4v4 M14 11h7v5h-7z',
 list:'M8 6h12 M8 12h12 M8 18h12 M3 6h1 M3 12h1 M3 18h1',
 grid:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
 video:'M3 6h13v12H3z M16 10l5-3v10l-5-3z',
 poster:'M5 3h14v18H5z M8 7h8 M8 11h8 M8 15h4',
 briefcase:'M3 8h18v12H3z M8 8V5h8v3 M3 12l9 3 9-3',
 check:'M5 12l4 4L19 6',
 shield:'M12 2l8 3v6c0 5-3 8-8 11-5-3-8-6-8-11V5z M8 12l3 3 5-6'
};
function icon(name) {
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
 for(const [k,v] of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.7','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true',focusable:'false',class:'rv-icon'}))svg.setAttribute(k,v);
 path.setAttribute('d',glyphs[name]);svg.append(path);return svg;
}
function withIcon(control,name,trailing=false) { trailing?control.append(icon(name)):control.prepend(icon(name));return control; }
function blockTitle(tag,text) {return el(tag,text,'rv-section-title');}
function title(job, tag) {
 const heading = el(tag,job.title);
 if (job.kind === 'marketplace' || job.kind === 'poster_job') heading.setAttribute('translate','no');
 return heading;
}
function jobLink(job) {
 if (job.id === 'caracas-posters' || job.id === 'first-impressions') return '#'+job.id;
 return '#task/'+encodeURIComponent(job.id);
}
function metric(label,value,style='') {
 const pair=el('div',undefined,'rv-metric '+style); pair.append(el('dt',label),el('dd',value));return pair;
}
function ledger(data) {
 const card=el('section',undefined,'rv-ledger'),head=el('div',undefined,'rv-ledger-head');
 head.append(icon('wallet'),blockTitle('h2','Reward payments'));
 const rows=el('dl',undefined,'rv-ledger-values');
 for(const [label,value] of [['Prepaid rewards',data.fundedSats],['Credited to Earnings',data.creditedSats],['Withdrawn over Lightning',data.withdrawnSats]])rows.append(metric(label,sats(value)));
 card.append(head,rows);return card;
}
function accountSetupProgress(data) {
 const section=el('section',undefined,'rv-lifecycle rv-earnings-setup');
 const heading=blockTitle('h2','Worker account setup');
 heading.id='jobs-earnings-setup-title';
 section.setAttribute('aria-labelledby',heading.id);
 section.append(heading);
 if(!data){
  section.append(el('p','Account setup tracking has not started.'));
  return section;
 }
 const total=el('p',undefined,'rv-directory-count');
 total.append(el('strong',format.format(data.total)),el('span','Workers in this group'));
 const numbers=el('dl',undefined,'rv-detail-values');
 for(const [label,value] of [
  ['Signed in with Nostr',data.signedIn],
  ['Still need to set up',data.needsSetup],
  ['Made a withdrawal',data.withdrew]
 ])numbers.append(metric(label,format.format(value)));
 section.append(total,numbers,el('p','Withdrawals count once per worker and include partial withdrawals since tracking began.','rv-directory-count'));
 return section;
}
// Payout key changes: worker id prefixes, dates, balance and recent recovery use. Never a key.
function keyChangeRow(change,api){
 const li=el('li',undefined,'rv-key-change'),when=el('p');
 when.append('Asked ',localDay(change.requestedAt),' · ','Takes effect ',localDay(change.due),' · ',sats(change.sats));
 li.append(el('code',change.worker),when);
 if(change.recoveryUsedAt){const used=el('p',undefined,'rv-pending');used.append('Recovery code used ',localDay(change.recoveryUsedAt));li.append(used)}
 if(change.earlier)li.append(el('p',change.earlier===1?'1 earlier request':format.format(change.earlier)+' earlier requests','hint'));
 const error=el('p',undefined,'rv-notice');error.setAttribute('role','alert');
 const stop=button('Stop',async()=>{
  if(stop.disabled)return;stop.disabled=true;error.textContent='';
  try{await api('admin/key-changes/stop',{id:change.id});stop.textContent='Stopped'}
  catch(e){error.textContent=e.message||'Could not connect.';stop.disabled=false}
 },'rv-quiet rv-delete');
 li.append(stop,error);return li;
}
function endedLabel(change){
 if(change.state==='done')return change.kind==='now'?'Changed right away':'Took effect';
 return change.state==='cancelled'?'Stopped by the linked account':'Stopped by OpenWork';
}
function keyChangesPanel(data,api){
 const section=el('section',undefined,'rv-lifecycle rv-key-changes'),heading=blockTitle('h2','Withdrawal account changes');
 heading.id='jobs-key-changes-title';section.setAttribute('aria-labelledby',heading.id);section.append(heading);
 if(!data.waiting.length)section.append(el('p','No changes waiting.'));
 else{const rows=el('ol',undefined,'rv-key-change-list');for(const change of data.waiting)rows.append(keyChangeRow(change,api));section.append(rows)}
 if(data.ended.length){
  const rows=el('ol',undefined,'rv-key-change-list');
  for(const change of data.ended){const li=el('li',undefined,'rv-key-change'),line=el('p');line.append(endedLabel(change),' · ',localDay(change.endedAt));li.append(el('code',change.worker),line);rows.append(li)}
  section.append(el('h3','Ended in the last 30 days'),rows);
 }
 return section;
}

function badge(state){return el('span',states[state]||state,'rv-state rv-state-'+state);}
function typeIcon(kind){return icon(kind==='testimonials'?'video':kind==='campaign'||kind==='poster_job'?'poster':'briefcase');}
// Browser activity and saved submissions have different sources. A picker tap cannot prove a recording.
const trackingStages = [
 ['record_tapped','Tapped “Record a video”'],['choose_tapped','Tapped “Choose a video”'],
 ['picker_cancelled','Picker closed without a video'],['video_selected','Video selected'],
 ['validation_failed','File check failed'],['upload_started','Upload started'],
 ['upload_failed','Upload failed'],['received','Video received for review']
];
const failureReasons = {
 empty_file:'The selected file was empty.',too_large:'The video exceeded the upload limit at the time.',
 unsupported_format:'Unsupported video format.',session:'The upload session could not start.',
 network:'The browser reported a connection error.',timeout:'The upload timed out.',
 aborted:'The upload was interrupted.',invalid_response:'The browser could not confirm receipt.',
 rejected:'The server did not accept the request.',reviewer:'The reviewer account cannot submit a video.',
 availability:'The server could not check spot availability.',
 no_spot:'No spot was available for this account.',file_size:'The server could not accept the file size.',
 incomplete:'The upload was incomplete or its size changed.',storage:'The server could not store the video.',
 save:'The server could not save the review entry.',
 picker_denied:'The phone denied access to the picker.',picker_error:'The camera or file picker could not open.',
 file_read:'The phone could not read the chosen file.',form_unavailable:'The submission form could not load.',
 edge_limit:'An upload request was too large for the network gateway.',expired:'The upload session expired.',
 capacity:'The upload service was busy.',rate_limited:'Too many requests. The upload was paused.',
 offline:'The phone reported that it was offline.',part_size:'A video part had an unexpected size.',
 unknown:'An unexpected error stopped the attempt.'
};
function attention(data){
 const issues=data?.diagnostics;if(!issues)return null;
 const n=(data.counts?.upload_failed||0)+(data.counts?.validation_failed||0),m=Object.values(issues.unconfirmed).reduce((a,b)=>a+b,0);
 const strip=el('section',undefined,'rv-upload-attention');
 const heading=el('h2','Video upload health'),link=withIcon(button('See upload activity',()=>{
  const panel=document.getElementById('testimonial-tracking-title');panel?.scrollIntoView({block:'start',behavior:'instant'});panel?.focus({preventScroll:true});
 },'rv-quiet'),'arrow',true);
 const numbers=el('dl',undefined,'rv-detail-values');numbers.append(metric('Reported failures',format.format(n)),metric('Unconfirmed attempts',format.format(m)),metric('Awaiting review',format.format(data.pending)));
 const head=el('div',undefined,'rv-directory-head');head.append(heading,link);strip.append(head,numbers);return strip;
}
function diagnosticDetails(panel,data){
 const issues=data.diagnostics;if(!issues)return;
 const section=el('section',undefined,'rv-upload-diagnostics');
 section.append(el('h3','Recent upload problems'),el('p','The time shown is when OpenWork learned about the problem. No filenames or worker identities are shown.','hint'));
 if(!issues.recent.length)section.append(el('p','No recent problems reported.','hint'));
 else {
  const rows=el('ol',undefined,'rv-upload-incidents');
  for(const entry of issues.recent){
   const li=el('li'),body=el('div'),when=el('time');when.dateTime=new Date(entry.at).toISOString();when.setAttribute('data-local-minute','');
   body.append(el('strong',failureReasons[entry.reason]||'Reason unavailable.'),el('small',entry.recovered?'Video later received':entry.stage==='validation_failed'?'File check':'Upload'));
   li.append(body,when);if(entry.n>1)li.append(el('b','×'+format.format(entry.n)));rows.append(li);
  }
  section.append(rows);
 }
 section.append(el('h3','Unconfirmed attempts'),el('p','No result reported for at least 30 minutes. Someone may have left, lost their connection or chosen to stop.','hint'));
 const bands=el('dl',undefined,'tracking-reasons');
 for(const [k,label] of [['picker','Last seen opening the picker'],['selected','Last seen selecting a video'],['transfer','Last seen uploading']]){
  const row=el('div');row.append(el('dt',label),el('dd',format.format(issues.unconfirmed[k]||0)));bands.append(row);
 }
 section.append(bands,el('p','If the page never loaded or the phone never connected, OpenWork may have no record of the attempt.','hint'));panel.append(section);
}
function trackingPanel(data) {
 const panel = el('section',undefined,'card testimonial-tracking');
 panel.setAttribute('aria-labelledby','testimonial-tracking-title');
 const heading = el('h2','Testimonial activity');
 heading.id = 'testimonial-tracking-title';heading.tabIndex=-1;
 panel.append(heading);
 if (!data) {
  panel.append(el('p','Tracking is temporarily unavailable. Refresh the page to try again.','hint'));
  return panel;
 }
 const {windowDays,counts,lastSeen,failures,pending} = data;
 diagnosticDetails(panel,data);
 const queue = el('dl',undefined,'tracking-queue');
 queue.append(el('dt','Videos awaiting review now'),el('dd',format.format(pending)));
 panel.append(queue,el('p','Includes pending videos from any date.','hint'),
  el('h3','Last '+windowDays+' days'),el('p','Each attempt counts once per step. The same attempt can appear in several steps.','hint'));
 const list = el('dl',undefined,'tracking-stages');
 for (const [key,label] of trackingStages) {
  const row = el('div');
  row.append(el('dt',label),el('dd',format.format(counts[key])));
  if (counts[key]>0 && Number.isFinite(lastSeen?.[key])) {
   const when = el('time');
   when.dateTime = new Date(lastSeen[key]).toISOString();
   when.setAttribute('data-local-minute','');
   const latest = el('dd',undefined,'tracking-latest');latest.append(when);row.append(latest);
  }
  list.append(row);
 }
 panel.append(el('p','Times show the latest activity at each step in your time zone.','hint'),list,
  el('p','Tapping Record requests the camera. OpenWork cannot tell whether the phone started recording.','hint'),
  el('p','Attempt counts include only activity reported since tracking began. Videos received are counted from saved submissions.','hint'),
  el('h3','Reported failures'));
 if (failures.length) {
  const reasons = el('dl',undefined,'tracking-reasons');
  for (const {stage,reason,count} of failures) {
   const row = el('div'), label = el('dt');
   label.append(el('span',stage==='validation_failed'?'File check':'Upload','tracking-stage'),
    el('span',Object.hasOwn(failureReasons,reason)?failureReasons[reason]:'Reason unavailable.'));
   row.append(label,el('dd',format.format(count)));reasons.append(row);
  }
  panel.append(reasons);
 } else {
  panel.append(el('p','No failures were reported in this period.','hint'));
 }
 return panel;
}

function cardForJob(job) {
 const row=el('article',undefined,'rv-job'), info=el('div',undefined,'rv-job-meta'), type=el('span',kinds[job.kind],'rv-job-kind');
 type.prepend(typeIcon(job.kind));info.append(type,badge(job.state));if(job.removed&&job.state!=='removed')info.append(badge('removed'));
 const heading=title(job,'h3'),open=link(job.title,'#admin/'+encodeURIComponent(job.id),'rv-job-title');
 if(heading.hasAttribute('translate'))open.setAttribute('translate','no');
 heading.replaceChildren(open);const edge=el('span',undefined,'rv-job-arrow');edge.append(icon('arrow'));open.append(edge);
 const stats=el('dl',undefined,'rv-job-counts');
 for(const [label,value] of [['Participants',job.participants],['Submitted',job.submitted],['To review',job.review],['Approved',job.approved]])stats.append(metric(label,format.format(value),label==='To review'&&value>0?'rv-pending':''));
 row.append(info,heading,stats);return row;
}

export async function showJobAdmin(root,id,{api,active}) {
 const surface=el('div',undefined,'ow-review-admin'),top=el('div',undefined,'rv-top'),mast=el('div');
 const kicker=el('p','Reviewer workspace','rv-kicker');kicker.prepend(icon('shield'));
 const heading=el('h1','Jobs admin');mast.append(kicker,heading);top.append(mast);
 const notice=el('p',undefined,'rv-notice'),body=el('div',undefined,'rv-body');
 notice.setAttribute('role','status');
 surface.append(top,notice,body);root.replaceChildren(surface);
 document.title='Jobs admin · OpenWork';
 let page=1,filter='all',loading=false,sync;
 const back=()=>link('← All jobs','#admin','back rv-back');
 function tools(){
  if(sync)sync.remove();
  sync=el('div',undefined,'rv-sync');
  const label=el('div',undefined,'rv-sync-at'),when=el('time');
  when.dateTime=new Date().toISOString();when.setAttribute('data-local-minute','');
  label.append(el('span','Last updated'),when);
  const refresh=withIcon(button('Refresh',()=>load('.rv-refresh'),'rv-quiet rv-refresh'),'refresh');
  sync.append(label,refresh);top.append(sync);
 }
 async function load(focus) {
  if(loading||!active())return;
  loading=true;notice.textContent='Loading jobs…';body.setAttribute('aria-busy','true');
  try{
   const query=new URLSearchParams(id?{job:id}:{filter,page}),data=await api('admin/jobs?'+query);
   if(!active())return;
   notice.textContent='';body.replaceChildren();tools();
   if(id)describe(data.job,data.testimonialTracking);else overview(data);
   if(focus){const target=surface.querySelector(focus);target?.focus({preventScroll:true});if(focus==='#job-admin-filter'||focus.startsWith('.rv-pagination'))surface.querySelector('#review-job-directory')?.scrollIntoView({block:'start',behavior:'instant'});}
  }catch(error){
   if(!active())return;
   sync?.remove();body.replaceChildren();notice.textContent='';
   const panel=el('section',undefined,'rv-gate'),signer=el('div',undefined,'rv-signer'),status=el('p',undefined,'hint');
   status.setAttribute('role','status');
   const denied=error.status===401||error.status===403;
   panel.append(icon(denied?'lock':'refresh'),blockTitle('h2',denied?'Reviewer access':'Jobs could not load'),el('p',error.message,'rv-muted'));
   if(denied){
    const actions=el('div',undefined,'rv-signer-apps');
    const login=button('Sign in with Nostr',()=>chooseSigner(true),'rv-primary');
    actions.append(login);
    if(window.nostr?.signEvent)actions.append(button('Use browser signer',()=>chooseSigner(false)));
    async function chooseSigner(remoteOnly){
     for(const control of actions.children)control.disabled=true;
     try{
      await signIn(signer,status,async()=>{
       if(!active())return;
       await load();
       await account().catch(()=>{});
      },{remoteOnly});
     }finally{
      for(const control of actions.children)control.disabled=false;
     }
    }
    panel.append(actions,signer,status);
   }else{panel.append(button('Try again',()=>load(),'rv-primary'));if(id)panel.append(back());}
   body.append(panel);
  }finally{loading=false;body.removeAttribute('aria-busy');}
 }
 function overview({summary,jobs,pageSize,testimonialTracking,earningsSetup,keyChanges}) {
  const grid=el('div',undefined,'rv-hero-grid'),hero=el('section',undefined,'rv-queue');
  const eyebrow=el('p','Review queue','rv-eyebrow');eyebrow.prepend(icon('queue'));
  const count=el('strong',format.format(summary.toReview),'rv-big-number');
  const hr=el('div',undefined,'rv-queue-read');hr.append(count,blockTitle('h2','Submissions to review'));
  const short=el('p',summary.toReview?'Includes submissions still being checked automatically.':'No submissions are waiting for review.','rv-queue-note');
  hero.append(eyebrow,hr,short);
  if(summary.toReview>0){
   const action=withIcon(button('View review queue',()=>{filter='needs_review';page=1;void load('#job-admin-filter');},'rv-primary rv-queue-action'),'arrow',true);action.id='review-open-queue';hero.append(action);
  }
  grid.append(hero,ledger(summary));body.append(grid,accountSetupProgress(earningsSetup));if(keyChanges)body.append(keyChangesPanel(keyChanges,api));const health=attention(testimonialTracking);if(health)body.append(health);
  const totals=el('section',undefined,'rv-lifecycle');
  totals.append(blockTitle('h2','Job status'));
  const numbers=el('dl',undefined,'rv-summary');
  for(const [label,value] of [['Open jobs',summary.open],['Jobs in progress',summary.inProgress],['Completed jobs',summary.completed],['Awaiting funding',summary.awaitingFunding],['Private drafts',summary.drafts]])numbers.append(metric(label,format.format(value)));
  totals.append(numbers);body.append(totals);
  const directory=el('section',undefined,'rv-directory');directory.id='review-job-directory';
  const line=el('div',undefined,'rv-directory-head'),titleGroup=el('div');
  titleGroup.append(blockTitle('h2','Job directory'));
  const tally=el('p',undefined,'rv-directory-count');tally.append(el('strong',format.format(summary.filteredCount)),el('span','Matching jobs'));
  titleGroup.append(tally);
  const filters=el('div',undefined,'rv-filters'),label=el('label','Filter jobs'),select=Object.assign(el('select'),{id:'job-admin-filter'});
  label.htmlFor=select.id;for(const [value,text] of Object.entries({all:'All jobs',needs_review:'With pending submissions',...states}))select.append(Object.assign(el('option',text),{value}));
  select.value=filter;select.onchange=()=>{filter=select.value;page=1;select.disabled=true;void load('#job-admin-filter');};
  filters.append(label,select);line.append(titleGroup,filters);directory.append(line);
  const listing=el('div',undefined,'rv-job-list');
  if(jobs.length)listing.append(...jobs.map(cardForJob));
  else listing.append(el('p','No jobs in this view.','rv-empty'));
  directory.append(listing);
  const pages=Math.ceil(summary.filteredCount/pageSize);
  if(pages>1){
   const nav=el('nav',undefined,'rv-pagination campaign-pagination');
   const before=button('Previous',()=>{page--;void load('.rv-pagination .rv-page-label');},'rv-quiet'),after=button('Next',()=>{page++;void load('.rv-pagination .rv-page-label');},'rv-quiet');
   before.disabled=page===1;after.disabled=page>=pages;
   const meter=el('span',page+' of '+pages,'rv-page-label');meter.tabIndex=-1;
   nav.append(before,meter,after);directory.append(nav);
  }
  body.append(directory,trackingPanel(testimonialTracking));
 }
 function describe(job,tracking){
  const header=el('section',undefined,'rv-detail-card'),type=el('span',kinds[job.kind],'rv-job-kind');type.prepend(typeIcon(job.kind));
  const tags=el('div',undefined,'rv-job-meta');tags.append(type,badge(job.state));if(job.removed&&job.state!=='removed')tags.append(badge('removed'));
  const actions=el('div',undefined,'rv-actions');if(!job.removed)actions.append(withIcon(link('View job',jobLink(job),'rv-primary'),'arrow',true));
  if(job.id==='first-impressions')actions.append(link('Review testimonials','#testimonial-reviews','rv-quiet'));
  if(job.kind==='campaign')actions.append(link('Campaign reviewer dashboard','#poster-dashboard','rv-quiet'));
  if(job.canRemove===true&&!job.removed&&(job.kind==='marketplace'||job.kind==='poster_job')){
   const initiate=button('Delete task',()=>{
    const dialog=el('dialog',undefined,'rv-delete-dialog'),titleEl=blockTitle('h2','Delete this task?');
    titleEl.id='rv-delete-heading';dialog.setAttribute('aria-labelledby',titleEl.id);
    const taskTitle=title(job,'strong');
    const info=el('p','This removes the listing and stops new claims. Anyone who already claimed it can finish. Prepaid funds stay reserved and payment records are kept.');
    const error=el('p',undefined,'rv-notice');error.setAttribute('role','alert');
    const controls=el('div',undefined,'rv-actions');
    const cancel=button('Keep task',()=>dialog.close(),'rv-quiet');cancel.autofocus=true;
    const confirm=button('Delete task',async()=>{
     if(confirm.disabled)return;confirm.disabled=true;cancel.disabled=true;error.textContent='';
     try{
      await api('admin/jobs/remove',{job:job.id});
      dialog.close();
      if(active()){
       await load('.rv-back');
       if(active())notice.textContent='Task removed from the board.';
      }
     }catch(e){
      if(!active())return;
      error.textContent=e.status===401||e.status===403?e.message:'Could not delete the task. Try again.';
      confirm.disabled=false;cancel.disabled=false;
     }
    },'rv-quiet rv-delete');
    dialog.addEventListener('cancel',e=>{if(confirm.disabled)e.preventDefault();});
    dialog.addEventListener('close',()=>{dialog.remove();if(initiate.isConnected)initiate.focus();},{once:true});
    controls.append(cancel,confirm);dialog.append(titleEl,taskTitle,info,controls,error);
    header.append(dialog);dialog.showModal();cancel.focus();
   },'rv-quiet rv-delete');
   actions.append(initiate);
  }
  header.append(tags,title(job,'h2'),actions);
  const counts=el('section',undefined,'rv-detail-stats'),metrics=el('dl',undefined,'rv-detail-values');
  counts.append(blockTitle('h2','Submissions and rewards'));
  for(const [label,value] of [['To review',job.review],['Approved',job.approved],['Rejected',job.rejected],['Submitted',job.submitted],['Participants',job.participants],['Funded rewards',job.fundedSlots]])metrics.append(metric(label,format.format(value),label==='To review'&&value>0?'rv-pending':''));
  counts.append(metrics);
  const grid=el('div',undefined,'rv-detail-grid');grid.append(counts,ledger(job));
  body.append(back(),header,grid);
  if(job.kind==='testimonials')body.append(trackingPanel(tracking));
 }
 await load();
}
