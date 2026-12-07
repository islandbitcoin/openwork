import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {translate} from '../public/language.js'

test('Campaign titles and changing funding counts switch in either direction',()=>{
 const title='Coloca un afiche por la libertad de los presos políticos'
 const en='Put up a poster calling for the release of political prisoners'
 assert.equal(translate(title,'en'),en)
 assert.equal(translate(en,'es'),title)
 assert.equal(translate('51 de 150 afiches financiados.','en'),'51 of 150 posters funded.')
 assert.equal(translate('51 of 150 posters funded.','es'),'51 de 150 afiches financiados.')
 assert.equal(translate('Leo L.','en'),'Leo L.')
})

test('the landing headline matches the app and both task buttons translate back to the original text',()=>{
 for(const file of ['../public/market.html','../public/about/index.html']){
  const html=readFileSync(new URL(file,import.meta.url),'utf8')
  const heading=html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)?.[1].replace(/<[^>]+>/g,'').trim()
  assert.equal(heading,'Freedom to earn.')
  assert.equal(translate(heading,'es'),'Libertad para ganar')
  assert.equal(translate('Libertad para ganar','en'),heading)
  assert.equal(translate('OpenWork · '+heading,'es'),'OpenWork · Libertad para ganar')
 }
 for (const source of ['Source','Browse jobs','Post a task','Photograph the opening hours at a neighborhood shop.']) {
  const spanish=translate(source,'es')
  assert.notEqual(spanish,source)
  assert.equal(translate(spanish,'en'),source)
 }
 assert.equal(translate('Publicar tarea','en'),'Post a Task')
})

test('testimonial card and upload prompt describe putting up the poster in both languages',()=>{
 const source=readFileSync(new URL('../public/market.js',import.meta.url),'utf8')
 const en='After you put up the poster, send us a video about your experience using the app.'
 const es='Después de poner el afiche, pásanos un vídeo de cómo fue tu experiencia con la aplicación.'
 for(const [english,spanish] of [[en,es],['Five paid video spots. '+en,'Cinco cupos para videos pagados. '+es]]){
  assert.ok(source.includes("'"+english+"'"));assert.equal(translate(english,'es'),spanish);assert.equal(translate(spanish,'en'),english)
 }
 assert.equal(translate('US$1 per approved video','es'),'US$1 por video aprobado')
})

test('Uncertain poster guidance and retry instructions switch in both languages',()=>{
 for(const es of [
  'El mensaje cumple la consigna. Incluye los bordes del afiche y la pared que lo rodea.',
  'La revisión no terminó.',
  'Actualiza el estado en unos momentos para consultar la comprobación.',
  'Se agotaron las comprobaciones. El revisor debe liberar esta entrega antes de que puedas enviar otra foto del mismo lugar.',
  'Se agotaron las comprobaciones. Si pides otra foto, selecciona «Rechazar colocación» para liberar este lugar.'
 ]){
  const en=translate(es,'en');assert.notEqual(en,es);assert.equal(translate(en,'es'),es)
 }
})

test('the withdrawal key confirmation switches in both languages',()=>{
 for(const [en,es] of [
  ['Confirm your account to withdraw','Confirma tu cuenta para retirar'],
  ['Sign with the Nostr account linked to your earnings. The first account you confirm becomes the only one that can withdraw them.','Firma con la cuenta de Nostr vinculada a tus ganancias. La primera cuenta que confirmes será la única que podrá retirarlas.'],
  ['Confirm on this device','Confirmar en este dispositivo'],
  ['Use a Nostr signer','Usar una aplicación de Nostr'],
  ['Use the Nostr account linked to your earnings.','Usa la cuenta de Nostr vinculada a tus ganancias.'],
  ['Sign again with the Nostr account linked to your earnings.','Vuelve a firmar con la cuenta de Nostr vinculada a tus ganancias.'],
  ['Each withdrawal asks the Nostr account linked to your earnings to sign it.','Cada retiro le pide a la cuenta de Nostr vinculada a tus ganancias que lo firme.']
 ]){assert.equal(translate(en,'es'),es);assert.equal(translate(es,'en'),en)}
})

// Design test 26: every string of the payout key change screens switches both ways.
const keyChangePairs=[
 ['Lost access to this Nostr account?','¿Perdiste el acceso a esta cuenta de Nostr?'],
 ['You can link a new Nostr account. It can withdraw after 14 days. Until then, the account linked now can stop the change.','Puedes vincular una cuenta de Nostr nueva. Podrá retirar después de 14 días. Mientras tanto, la cuenta vinculada ahora puede detener el cambio.'],
 ['Create a new account on this device','Crear una cuenta nueva en este dispositivo'],
 ['Use the account on this device','Usar la cuenta de este dispositivo'],
 ['A new Nostr account is waiting to be linked to your earnings. It can withdraw from','Una cuenta de Nostr nueva está esperando para vincularse a tus ganancias. Podrá retirar desde el'],
 ['Until then, only the account linked now can withdraw. If you did not ask for this, use Stop a change and sign with that account.','Hasta entonces, solo la cuenta vinculada ahora puede retirar. Si no pediste este cambio, usa Detener un cambio y firma con esa cuenta.'],
 ['New account:','Cuenta nueva:'],
 ['Your earnings are linked to a new Nostr account since','Tus ganancias están vinculadas a una cuenta de Nostr nueva desde el'],
 ['The change was stopped on','El cambio se detuvo el'],
 ['because the account linked to your earnings signed in.','porque la cuenta vinculada a tus ganancias inició sesión.'],
 ['OpenWork stopped this change on','OpenWork detuvo este cambio el'],
 ['You can ask again from','Puedes pedirlo de nuevo desde el'],
 ['Link a different Nostr account','Vincular otra cuenta de Nostr'],
 ['Sign with the account linked now and with the new one. The new one replaces it for withdrawals right away.','Firma con la cuenta vinculada ahora y con la nueva. La nueva la reemplazará para los retiros de inmediato.'],
 ['Done. Withdrawals now use the new account.','Listo. Los retiros ahora usan la cuenta nueva.'],
 ['Next, sign with the account linked to your earnings to confirm.','Luego, firma con la cuenta vinculada a tus ganancias para confirmarlo.'],
 ['To stop it, sign with this account:','Para detenerlo, firma con esta cuenta:'],
 ['Cancel','Cancelar'],
 ['No Nostr account is linked to your earnings yet. Sign in to link one.','Todavía no hay una cuenta de Nostr vinculada a tus ganancias. Inicia sesión para vincular una.'],
 ['Invalid or expired signature.','La firma no es válida o expiró.'],
 ['This account is already linked to your earnings.','Esta cuenta ya está vinculada a tus ganancias.'],
 ['A change is already waiting.','Ya hay un cambio en espera.'],
 ['A change was stopped recently.','Un cambio se detuvo hace poco.'],
 ['This browser was signed out on','Este navegador se desconectó el'],
 ['because a recovery code was used. If that was not you, sign with the Nostr account linked to your earnings to stop any change.','porque se usó un código de recuperación. Si no fuiste tú, firma con la cuenta de Nostr vinculada a tus ganancias para detener cualquier cambio.'],
 ['Stop a change','Detener un cambio'],
 ['Stopped. The account linked to your earnings stays the same.','Detenido. La cuenta vinculada a tus ganancias no cambia.'],
 ['No change was waiting for this account.','No había ningún cambio en espera para esta cuenta.'],
 ['Withdrawal account changes','Cambios de cuenta para retiros'],
 ['No changes waiting.','No hay cambios en espera.'],
 ['Asked','Pedido el'],
 ['Takes effect','Se aplica el'],
 ['Recovery code used','Código de recuperación usado el'],
 ['1 earlier request','1 solicitud anterior'],
 ['Ended in the last 30 days','Terminados en los últimos 30 días'],
 ['Changed right away','Cambiado de inmediato'],
 ['Took effect','Se aplicó'],
 ['Stopped by the linked account','Detenido por la cuenta vinculada'],
 ['Stopped by OpenWork','Detenido por OpenWork'],
 ['Stop','Detener'],
 ['Stopped','Detenido'],
 ['Sign in with the admin Nostr account to stop a change.','Inicia sesión con la cuenta de Nostr de administración para detener un cambio.'],
 ['This change is no longer waiting.','Este cambio ya no está en espera.']
]

test('every payout key change string switches in both languages and is the one the screens use',async()=>{
 const screens=['app.js','account.js','job-admin.js'].map(f=>readFileSync(new URL('../public/'+f,import.meta.url),'utf8')).join('\n')
 const {KEY_CHANGE_ERRORS}=await import('../src/payout-key.js')
 const server=Object.values(KEY_CHANGE_ERRORS)
 for(const [en,es] of keyChangePairs){
  assert.equal(translate(en,'es'),es,en);assert.equal(translate(es,'en'),en,es)
  // A fragment around a date keeps its spaces in the page; the language switch trims them.
  assert.equal(translate(' '+en+' ','es'),' '+es+' ')
  assert.ok(screens.includes(en)||server.includes(en),'not used by any screen: '+en)
  assert.doesNotMatch(en+es,/crypto|—/i)
 }
 assert.equal(translate('3 earlier requests','es'),'3 solicitudes anteriores')
 assert.equal(translate('3 solicitudes anteriores','en'),'3 earlier requests')
 // Every server error but the dated one is shown as sent; the dated one is rebuilt from its parts.
 for(const message of server){
  if(message.includes('{date}')){assert.ok(message.startsWith('A change was stopped recently. You can ask again from '));continue}
  assert.notEqual(translate(message,'es'),message,message)
 }
})
