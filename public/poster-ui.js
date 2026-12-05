import {locationHint} from './location.js'
// Poster tasks use an explicit camera action. Coordinates stay on this device until a placement is sent.
const idOK=v=>typeof v==='string'&&/^[a-f\d-]{36}$/i.test(v);
function n(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e}
function button(text,fn,secondary=true){const b=n('button',text,'action'+(secondary?' secondary':''));b.type='button';b.onclick=fn;return b}
function link(text,href,cls='small-link'){const a=n('a',text,cls);a.href=href;return a}
function msg(){const e=n('p','','notice');e.setAttribute('role','status');return e}
function labeled(type,title,value){const label=n('label',undefined,'poster-field');const labeltext=n('span',title);const input=n('input');input.type=type;input.value=value??'';label.append(labeltext,input);return [label,input]}
export function mapInto(node,options){
 import('./poster-map.js').then(({mountPosterMap})=>{if(node.isConnected)mountPosterMap(node,options);else requestAnimationFrame(()=>{if(node.isConnected)mountPosterMap(node,options)})}).catch(()=>{node.textContent='El mapa no pudo cargarse. / Map unavailable. Reload to try again.'})
}
export function posterEditor(form,initial,lockedPreset,onChange){
 let value=initial?structuredClone(initial):null;
 const section=n('fieldset',undefined,'poster-config');section.append(n('legend','Poster placements'));
 const check=n('label',undefined,'consent-line'),enable=n('input');enable.type='checkbox';enable.checked=!!value;enable.disabled=lockedPreset;check.append(enable,n('span','Require a separate on-site photo for each poster'));section.append(check);
 const panel=n('div',undefined,'stack');section.append(panel);form.append(section);
 function notify(){onChange(value?structuredClone(value):null)}
 function draw(){panel.replaceChildren();if(!value)return;
  const [rl,req]=labeled('text','Requester display name',value.requester);req.required=true;req.maxLength=100;req.oninput=()=>{value.requester=req.value;notify()};
  const [cl,count]=labeled('number','Number of placements (1–50)',value.count);count.required=true;count.min=1;count.max=50;count.step=1;count.oninput=()=>{value.count=Number(count.value);notify()};
  const areas=n('fieldset',undefined,'poster-areas'),map=n('div',undefined,'poster-map-slot');areas.append(n('legend','Allowed area'));
  function showMap(){
   // Give each async map its own host so a quick switch cannot attach a stale map.
   const host=n('div');map.replaceChildren(host);
   mapInto(host,{areas:value.areas||[],city:value.city,editable:!value.city,onChange:zones=>{if(!value||value.city||!Array.isArray(zones))return;value.areas=zones.slice(0,10);notify()}})
  }
  for(const [key,text] of [['caracas','Throughout Caracas'],['venezuela','All of Venezuela'],['circles','Specific areas on the map']]){
   const label=n('label'),choice=n('input');choice.type='radio';choice.name='poster-area';choice.value=key;choice.checked=(value.city||'circles')===key;
   choice.onchange=()=>{if(!choice.checked)return;if(key==='circles')delete value.city;else value.city=key;value.areas=[];notify();showMap()};
   label.append(choice,n('span',text));areas.append(label)
  }
  panel.append(rl,cl,areas,n('small','One worker completes all placements for the total reward. Only the requester and assigned worker can review submitted photos.','hint'),map);showMap()
 }
 enable.onchange=()=>{value=enable.checked?{requester:'',count:1,city:'caracas',areas:[]}:null;draw();notify()};draw();
 return ()=>{if(!value)return null;if(!value.requester.trim())throw Error('Enter a requester display name.');if(!Number.isInteger(value.count)||value.count<1||value.count>50)throw Error('Choose between 1 and 50 placements.');if(!value.city&&!value.areas?.length)throw Error('Choose at least one allowed area on the map.');return {...structuredClone(value),requester:value.requester.trim()}}
}
export function shareTask(id){const g=n('div',undefined,'share-task');if(!idOK(id))return g;const url=new URL('/#task/'+id,location.origin).href;
 const status=msg(),manual=n('input');manual.readOnly=true;manual.type='url';manual.value=url;manual.hidden=true;manual.setAttribute('aria-label','Shareable worker link');
 const copy=button('Copy worker link',async()=>{try{await navigator.clipboard.writeText(url);status.textContent='Worker link copied.'}catch{manual.hidden=false;manual.focus();manual.select();status.textContent='Copy this worker link.'}});g.append(copy,manual,status);return g}
function posterSource(t){const file=t.media?.find(m=>m.type==='file'&&(m.mime==='application/pdf'||m.mime?.startsWith('image/')));if(file){try{const u=new URL(file.url,location.origin);if(u.origin===location.origin&&u.pathname.startsWith('/api/market/'))return {href:u.href,file:true,name:file.name}}catch{}}
 const endpoint=t.media?.find(m=>m.type==='link');try{const u=new URL(endpoint?.url);if(u.protocol==='https:'&&!u.username&&!u.password)return {href:u.href,file:false,name:'Afiche'}}catch{}return null}
export function posterBrief(t){
 const p=t.poster,c=n('section',undefined,'card poster-guide');c.lang='es';c.append(n('h2','Guía de colocación'),n('p','Solicitante: '+p.requester),n('p',p.city==='venezuela'?'Allowed area: all of Venezuela.':p.city==='caracas'?'Allowed area: Caracas.':'Use only the areas marked on the map.','hint'));
 const ol=n('ol');for(const text of ['Descarga el afiche e imprime '+p.count+(p.count===1?' copia.':' copias.'),'Pide permiso en cada lugar. Usa carteleras autorizadas y deja al menos 50 metros entre colocaciones, además del margen del GPS.','Fotografía cada afiche ya colocado. Evita rostros, nombres y pantallas personales.'])ol.append(n('li',text));c.append(ol);
 const source=posterSource(t);if(source){const a=link('Descargar afiche',source.href,'action secondary');if(source.file||new URL(source.href).origin===location.origin)a.download=source.name||'afiche';else{a.target='_blank';a.rel='noopener noreferrer'}c.append(a)}else c.append(n('p','Falta el archivo del afiche. Consulta al solicitante antes de empezar.','notice'));
 const map=n('div',undefined,'poster-map-slot');c.append(map);mapInto(map,{areas:p.areas||[],city:p.city,editable:false,onChange:()=>{}});return c
}
export function proofList(task,work){
 const box=n('section',undefined,'card poster-proofs');box.lang='es';const kept=(work.placements||[]).filter(p=>idOK(p.id)),ids=kept.map(p=>p.id);box.append(n('h2',ids.length+' de '+task.poster.count+' colocaciones registradas'));
 if(!ids.length)return box;
 box.append(n('p','Se verificaron la hora, el GPS y la separación entre colocaciones. Comprueba en las fotos que el afiche coincide y se instaló correctamente. El GPS del teléfono, por sí solo, no prueba la colocación ni la autorización.','hint'));
 const grid=n('div',undefined,'proof-grid');for(const [i,id] of ids.entries()){if(kept[i].purged===true){grid.append(n('p','Foto '+(i+1)+': eliminada al vencer el plazo de conservación.','hint'));continue}const group=n('details'),s=n('summary','Foto '+(i+1)),url='/api/market/'+encodeURIComponent(task.id)+'/proof/'+id;group.append(s);
 group.addEventListener('toggle',()=>{if(!group.open||group.querySelector('img'))return;const image=n('img');image.alt='Afiche instalado, colocación '+(i+1);image.src=url;image.loading='lazy';image.referrerPolicy='no-referrer';const fallback=link('Abrir foto en una pestaña nueva',url);fallback.target='_blank';fallback.rel='noopener noreferrer';group.append(image,fallback)});grid.append(group)}box.append(grid);return box
}
async function inArea(rule,p){
 if(rule.city==='caracas'){const {insideCaracas}=await import('./poster-geo.js');return insideCaracas(p.lat,p.lng,p.accuracy)}
 const rad=x=>x*Math.PI/180;return (rule.areas||[]).some(a=>{const h=Math.sin(rad(a.lat-p.lat)/2)**2+Math.cos(rad(a.lat))*Math.cos(rad(p.lat))*Math.sin(rad(a.lng-p.lng)/2)**2;return 12742000*Math.asin(Math.sqrt(Math.min(1,h)))+p.accuracy<=a.radius})
}
// Only a fully contained accuracy disk qualifies. A second, point-only check
// distinguishes a fix near the boundary for feedback; it never admits a photo.
export async function posterAreaIssue(rule,p){
 if(rule.city==='venezuela')return (await import('./poster-geo.js')).venezuelaPosterIssue(p.lat,p.lng,p.accuracy)
 if(await inArea(rule,p))return null
 if(await inArea(rule,{...p,accuracy:0}))return 'El margen de precisión del GPS cruza el límite de la zona. Activa Ubicación precisa y vuelve a intentarlo desde el lugar del afiche.'
 return 'El punto GPS del teléfono no aparece dentro de la zona del mapa. Si estás en la zona, activa Ubicación precisa y vuelve a intentarlo desde el lugar del afiche.'
}
function placementError(e){const msg=e?.message||'No se pudo guardar la colocación.';
 if(/accurate to 100 metres/i.test(msg))return 'El GPS no tiene suficiente precisión. Activa Ubicación precisa e inténtalo de nuevo.'
 if(/accuracy range|target area/i.test(msg))return 'Tu ubicación y su margen de precisión deben quedar dentro de la zona indicada.'
 if(/fresh photo at the placement/i.test(msg))return 'No se pudo verificar la hora. Comprueba la hora del teléfono y vuelve a tomar la foto.'
 if(/50 metres/.test(msg))return 'Deja al menos 50 metros entre afiches, además del margen de precisión del GPS.';
 if(/repeat photo/.test(msg))return 'Esta foto ya se utilizó. Toma una foto del siguiente afiche.';
 if(/claim is no longer open|claim changed/i.test(msg))return 'Este encargo ya no está activo. Actualiza el estado antes de continuar.';
 return msg
}
export function locate(geo=navigator.geolocation,waitMs=16000){return new Promise((resolve,reject)=>{
 const stale='No se pudo confirmar una ubicación reciente. Acércate a una ventana o sal al exterior e inténtalo de nuevo.'
 if(!geo){reject(Error('Este navegador no permite usar el GPS.'));return}
 let last=stale,done=false,watching=false,watch
 const options={maximumAge:0,enableHighAccuracy:true,timeout:waitMs}
 const finish=(value,error)=>{if(done)return;done=true;clearTimeout(timer);if(watch!=null)geo.clearWatch(watch);if(error)reject(Error(error));else resolve(value)}
 const timer=setTimeout(()=>finish(null,last),waitMs)
 const failed=e=>{
  if(done)return
  if(e?.code===1){finish(null,'Permite la ubicación para este sitio y el navegador en los ajustes del teléfono.');return}
  if(e?.code===2)last='El teléfono no pudo determinar tu ubicación. Comprueba que la ubicación esté activada y vuelve a intentarlo.'
  else if(e?.code===3)last='El GPS tardó demasiado. Inténtalo de nuevo.'
  if(!watching)follow()
 }
 function follow(){
  if(done||watching)return
  if(typeof geo.watchPosition!=='function'){finish(null,last);return}
  watching=true
  try{watch=geo.watchPosition(check,failed,options);if(done&&watch!=null)geo.clearWatch(watch)}catch{finish(null,last)}
 }
 function check(p){
  if(done)return
  const {latitude:lat,longitude:lng,accuracy}=p?.coords||{}
  // Some WebKit builds report epoch microseconds for a location fix.
  const raw=p?.timestamp,stamp=raw>=1e15?raw/1000:raw
  if(!Number.isFinite(raw)||Math.abs(Date.now()-stamp)>30000)last=stale
  else if(!Number.isFinite(lat)||Math.abs(lat)>90||!Number.isFinite(lng)||Math.abs(lng)>180||!Number.isFinite(accuracy)||accuracy<=0)last='El GPS no tiene suficiente precisión. Activa Ubicación precisa e inténtalo de nuevo.'
  else if(accuracy>100)last='El margen de precisión del GPS es de '+Math.ceil(accuracy)+' m. Se necesitan 100 m o menos. Activa Ubicación precisa y vuelve a intentarlo.'
  else {finish({lat,lng,accuracy});return}
  follow()
 }
 try{geo.getCurrentPosition(check,failed,options)}catch{finish(null,last)}
})}
const encode=c=>new Promise((resolve,reject)=>c.toBlob(b=>b?resolve(b):reject(Error('No se pudo preparar la foto.')),'image/jpeg',0.76));
// WebKit can insert EXIF when exporting even a newly drawn canvas. Remove
// optional JPEG headers from the locally encoded frame before it leaves the phone.
function stripCanvasHeaders(bytes){const chunks=[bytes.subarray(0,2)];let i=2;while(i<bytes.length){
 const begin=i;if(bytes[i++]!==255)throw Error('No se pudo preparar la foto.');while(bytes[i]===255)i++;const tag=bytes[i++];if(tag===218){chunks.push(bytes.subarray(begin));break}const len=bytes[i]*256+bytes[i+1];if(!Number.isInteger(len)||len<2||i+len>bytes.length)throw Error('No se pudo preparar la foto.');i+=len;if(!(tag>=224&&tag<=239||tag===254))chunks.push(bytes.subarray(begin,i))}
 const out=new Uint8Array(chunks.reduce((t,v)=>t+v.length,0));let offset=0;for(const chunk of chunks){out.set(chunk,offset);offset+=chunk.length}return out}
async function base64Photo(c){const blob=await encode(c);if(blob.size>1048576)throw Error('La foto es demasiado grande. Inténtalo de nuevo.');const raw=stripCanvasHeaders(new Uint8Array(await blob.arrayBuffer()));let s='';for(let i=0;i<raw.length;i+=4096)s+=String.fromCharCode(...raw.subarray(i,i+4096));return btoa(s)}
export function placementCamera(parent,{task,work,api,session,alive,reload,endpoint,ai=false,atOtherVenue}){
 const done=work.placements?.length||0,target=Number(task.poster.count),venue=endpoint==='caracas/demo'||endpoint==='caracas/room-photo';if(done>=target)return ()=>{};
 const box=n('section',undefined,'card poster-camera');box.lang='es';box.append(n('h2',ai?'Registrar un afiche':'Registrar colocación '+(done+1)),n('p',ai?'Fotografía el afiche en la pared. El GPS comprueba la ubicación.':'Coloca el afiche con permiso. Al tomar la foto, el teléfono comprobará tu ubicación. Al enviarla, el servicio recibirá la imagen, la hora y el GPS para verificar la zona.','hint'));
 box.append(n('p',locationHint,'hint'));
 let sitePermission=null
 const share=n('input');share.type='checkbox';const shareLabel=n('label',undefined,'consent-line');shareLabel.append(share,n('span','Mostrar una miniatura en la página pública del trabajo (opcional). Tu pago no cambia.'))
 const reviewLabel='Enviar foto para revisión'
 const reviewNote=ai?n('p','Al enviar la foto, la IA de Cloudflare la revisará.','hint'):null
 if(!ai){const label=n('label',undefined,'consent-line');sitePermission=n('input');sitePermission.type='checkbox';label.append(sitePermission,n('span','Tengo permiso para colocar y fotografiar este afiche aquí.'));box.append(label)}
 const camera=n('div',undefined,'on-site-camera'),v=n('video'),preview=n('canvas'),controls=n('div',undefined,'actions'),status=msg();v.muted=true;v.defaultMuted=true;v.playsInline=true;v.autoplay=true;v.hidden=true;preview.hidden=true;camera.append(v,preview,controls,status);box.append(camera);parent.append(box);
 let stream=null,disposed=false,step=0,image=null,fix=null,time=0,venueMatch=false,venueClaimed=false;
 const active=()=>!disposed&&alive()&&box.isConnected;
 function stop(){if(stream)for(const t of stream.getTracks())t.stop();stream=null;v.srcObject=null;v.hidden=true}
 function cleanup(){step++;disposed=true;delete box.dataset.venueBusy;stop();document.removeEventListener('visibilitychange',hidden);window.removeEventListener('pagehide',cleanup)}
 function hidden(){if(document.hidden&&stream){step++;stop();if(active()){startUI();status.textContent='Cámara en pausa. Ábrela cuando estés listo.'}}}
 document.addEventListener('visibilitychange',hidden);window.addEventListener('pagehide',cleanup);
 const start=button('Abrir cámara',async()=>{
  if(sitePermission&&!sitePermission.checked){status.textContent='Confirma el permiso del lugar antes de abrir la cámara.';sitePermission.focus();return}if(!navigator.mediaDevices?.getUserMedia){status.textContent='Abre esta página en un navegador con acceso a la cámara.';return}
  const s=++step;box.dataset.venueBusy='';start.disabled=true;status.textContent='Abriendo cámara…';
  try{const incoming=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:1280}},audio:false});if(s!==step||!active()){incoming.getTracks().forEach(t=>t.stop());return}stream=incoming;v.hidden=false;v.srcObject=stream;controls.replaceChildren(take,cancel);take.disabled=true;
   try{await v.play()}catch(e){if(e.name!=='NotAllowedError')throw e;controls.replaceChildren(button('Iniciar vista previa',async()=>{try{await v.play();if(active()){controls.replaceChildren(take,cancel);take.disabled=false;status.textContent='Encuadra el afiche en el lugar.'}}catch{status.textContent='La vista previa no pudo iniciarse.'}}),cancel);status.textContent='Toca Iniciar vista previa para ver la cámara.';return}
   if(active()&&s===step){take.disabled=false;status.textContent='Encuadra el afiche en el lugar.'}
  }catch{if(active()&&s===step){stop();startUI();status.textContent='No se pudo abrir la cámara. Revisa el permiso de cámara del sitio.'}}finally{start.disabled=false}
 },false);
 function startUI(){delete box.dataset.venueBusy;share.checked=false;image=fix=null;time=0;venueMatch=venueClaimed=false;preview.hidden=true;preview.width=preview.height=0;controls.replaceChildren(start);start.disabled=false}
 const cancel=button('Cerrar cámara',()=>{step++;stop();startUI();status.textContent=''}),redo=button('Volver a tomar',()=>{step++;stop();startUI();start.click()});
 const take=button('Tomar foto',async()=>{
  if(!stream||!v.videoWidth){status.textContent='La cámara todavía se está preparando.';return}
  const s=++step;time=Date.now();const scale=Math.min(1,1280/Math.max(v.videoWidth,v.videoHeight));preview.width=Math.round(v.videoWidth*scale);preview.height=Math.round(v.videoHeight*scale);preview.getContext('2d',{alpha:false}).drawImage(v,0,0,preview.width,preview.height);preview.hidden=false;stop();controls.replaceChildren(redo);status.textContent='Comprobando ubicación…';
  try{const [p,jpeg]=await Promise.all([locate(),base64Photo(preview)]);if(!active()||s!==step)return;if(!venue){
    const issue=await posterAreaIssue(task.poster,p);if(!active()||s!==step)return
    if(issue){
     const match=atOtherVenue&&await atOtherVenue(p,time);if(!active()||s!==step)return
     if(!match){status.textContent=issue;return}
     venueMatch=true
    }
   }
   fix=p;image=jpeg;send.textContent=venueMatch?'Enviar foto de la sede para revisión':ai?reviewLabel:'Enviar colocación'
   controls.replaceChildren(...(reviewNote?[reviewNote]:[]),...(endpoint==='caracas/placement'&&!venueMatch?[shareLabel]:[]),send,redo)
   status.textContent=venueMatch?'Tu GPS coincide con la sede del hackatón. Esta foto cuenta solo para la prueba de la sede.':venue?'Ubicación lista. La sede se comprueba en el servidor cuando envíes la foto.':'Ubicación lista. Revisa la foto antes de enviarla.';}catch(e){if(active()&&s===step)status.textContent=e.message}
 },false);
 const send=button('Enviar colocación',async()=>{
  if(!fix||!image)return
  if(sitePermission&&!sitePermission.checked){status.textContent='Confirma el permiso del lugar antes de enviar.';return}send.disabled=redo.disabled=true;
  try{if(Date.now()-time>600000)throw Error('Han pasado más de 10 minutos. Vuelve a tomar la foto.');status.textContent='Enviando…';await session();if(!active())return
   if(venueMatch&&!venueClaimed){
    const reserved=await api('caracas/claim',{venuePosition:fix,takenAt:time});if(!active())return
    if(reserved.venue!==true||reserved.paid!==true)throw Error('No hay una recompensa financiada en esta sede.')
    venueClaimed=true
   }
   const result=await api(venueMatch?'caracas/demo':(endpoint||'market/'+task.id+'/placement'),{...fix,takenAt:time,jpeg:image,...(endpoint==='caracas/placement'&&!venueMatch&&share.checked?{shareThumbnail:true}:{}),...(ai?{aiConsent:true}:{permitted:true})});if(active()&&result?.demo&&result.status==='review'&&result.reason==='The review service did not return a usable result.'){status.textContent='La revisión no terminó. Puedes volver a enviar esta misma foto.';return}if(active())await reload(result)}catch(e){if(active())status.textContent=e.name==='AbortError'?'No se pudo confirmar el envío. Actualiza el estado antes de reintentar.':placementError(e)}finally{if(active())send.disabled=redo.disabled=false}
 },false);
 startUI();return cleanup
}
