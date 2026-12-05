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
  ['Sign again with the Nostr account linked to your earnings.','Vuelve a firmar con la cuenta de Nostr vinculada a tus ganancias.']
 ]){assert.equal(translate(en,'es'),es);assert.equal(translate(es,'en'),en)}
})
