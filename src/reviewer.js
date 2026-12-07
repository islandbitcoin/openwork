import {bech32} from '@scure/base'
import {schnorr} from '@noble/curves/secp256k1.js'
import {SIGN_IN_GRANT_MS} from './payout-access.js'
const hex=b=>Array.from(b,n=>n.toString(16).padStart(2,'0')).join('')
export function reviewerKey(npub){
 try{const {prefix,words}=bech32.decode(npub),bytes=bech32.fromWords(words);return prefix==='npub'&&bytes.length===32?hex(bytes):null}catch{return null}
}
export async function signedKey(env,id){
 if(!id)return null
 const now=Date.now(),person=await env.DB.prepare('SELECT pubkey FROM nostr_login WHERE worker=? AND until_ms>?').bind(id,now).first()
 if(person?.pubkey)return person.pubkey
 const reviewer=reviewerKey(env.WORLD_MAP_REVIEWER_NPUB)
 return reviewer&&await env.DB.prepare('SELECT pubkey FROM map_reviewer_login WHERE worker=? AND pubkey=? AND until_ms>?').bind(id,reviewer,now).first('pubkey')
}
// An active personal account takes precedence over a legacy campaign-only login.
export async function campaignReviewer(env,id,activeKey){
 const assigned=reviewerKey(env.CARACAS_REVIEWER_NPUB)
 if(!id||!assigned)return false
 if(activeKey)return activeKey===assigned
 return !!await env.DB.prepare('SELECT 1 FROM reviewer_login WHERE worker=? AND pubkey=? AND until_ms>?').bind(id,assigned,Date.now()).first()
}
// The second assignment is restricted to the poster campaign. Legacy map or
// campaign sign-ins do not grant this role; require the active personal login.
export async function additionalPosterReviewer(env,id,activeKey){
 if(!id||!activeKey||!env.CARACAS_ADDITIONAL_REVIEWER_NPUB||!reviewerKey(env.CARACAS_REVIEWER_NPUB))return false
 const key=reviewerKey(env.CARACAS_ADDITIONAL_REVIEWER_NPUB)
 if(!key||key!==activeKey)return false
 return !!await env.DB.prepare('SELECT 1 FROM nostr_login WHERE worker=? AND pubkey=? AND until_ms>?').bind(id,key,Date.now()).first()
}
export async function reviewerLogin({db,id,npub,scope,op,req,now,fail,body,json,hash}){
 const personal=scope==='personal';let key=reviewerKey(npub);if(!personal&&!key)fail(503,'Reviewer sign-in has not been configured.')
 const map=scope==='world',table=personal?'nostr_login':map?'map_reviewer_login':'reviewer_login'
 const url=new URL(personal?'/api/nostr/login':map?'/api/task-map/login':'/api/caracas/reviewer-login',req.url).href
 if(op==='reviewer-challenge'){
 const nonce=crypto.randomUUID()
 await db.prepare(`INSERT INTO ${table}(worker,nonce,deadline) VALUES(?,?,?) ON CONFLICT(worker) DO UPDATE SET nonce=excluded.nonce,deadline=excluded.deadline`).bind(id,nonce,now+120000).run()
 return json({kind:27235,created_at:Math.floor(now/1000),tags:[['u',url],['method','POST'],['challenge',nonce]],content:''})
 }
 const {event:e}=await body(req,4096)
 if(personal){key=e?.pubkey;if(typeof key!=='string'||!/^[0-9a-f]{64}$/.test(key))fail(403,'Invalid Nostr signature.')}
 const row=await db.prepare(`SELECT nonce,deadline FROM ${table} WHERE worker=?`).bind(id).first()
 if(!row?.nonce||row.deadline<=now||!nostrEventShape({e,url,challenge:row.nonce,now,key}))fail(403,'Invalid or expired reviewer sign-in.')
 if(!await nostrSignatureValid(e,hash))fail(403,'Signature does not match the reviewer.')
 const r=await db.prepare(`UPDATE ${table} SET nonce=NULL,pubkey=?,until_ms=? WHERE worker=? AND nonce=? AND deadline>?`).bind(key,now+SIGN_IN_GRANT_MS,id,row.nonce,Date.now()).run()
 if(!r.meta.changes)fail(403,'Sign-in expired. Try again.')
 return json(personal?{signedIn:true}:{reviewer:true})
}
// A NIP-98 style event (kind 27235) for one POST to `url`, signed within 120 s of
// the Worker clock, with exactly `content` (empty unless given: the payout key change
// and the withdrawal carry a plain sentence a signer app can show) and exactly the
// tags [u, method] plus, when a challenge is given, [challenge]. `key`, when given, is
// the only signer accepted. `extra` tags, when given, follow those in order (the payout
// key change's ['p', new key], the withdrawal's ['invoice', hash] and ['amount', sats]).
export function nostrEventShape({e,url,challenge,now,key,extra=[],content=''}){
 const tags=[['u',url],['method','POST'],...(challenge===undefined?[]:[['challenge',challenge]]),...extra]
 return e?.kind===27235&&Number.isSafeInteger(e.created_at)&&Math.abs(now/1000-e.created_at)<=120
  &&typeof e.pubkey==='string'&&/^[0-9a-f]{64}$/.test(e.pubkey)&&(key===undefined||e.pubkey===key)
  &&e.content===content&&JSON.stringify(e.tags)===JSON.stringify(tags)
}
// The event id is the hash of its serialization and the Schnorr signature is the signer's.
export async function nostrSignatureValid(e,hash){
 const digest=await hash(JSON.stringify([0,e.pubkey,e.created_at,e.kind,e.tags,typeof e.content==='string'?e.content:'']))
 try{return e.id===digest&&typeof e.sig==='string'&&/^[0-9a-f]{128}$/.test(e.sig)&&schnorr.verify(BufferFree(e.sig),BufferFree(digest),BufferFree(e.pubkey))}catch{return false}
}
export async function verifyNostrEvent({e,url,challenge,now,hash,key,extra,content}){return nostrEventShape({e,url,challenge,now,key,extra,content})&&await nostrSignatureValid(e,hash)}
function BufferFree(s){return Uint8Array.from(s.match(/../g),x=>parseInt(x,16))}
