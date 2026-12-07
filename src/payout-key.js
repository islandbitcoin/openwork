// Changing the withdrawal key (migration 0055). The database holds every rule;
// this module repeats the checks so each refusal gets a clear message.
//  change: the cookie holder signs `event` with the new key over a one-time
//          challenge (content SIGNING_TEXT.change, as `old`). With a valid `old` event on the same challenge, signed by
//          the enrolled key and naming the new key in a 'p' tag, the key changes
//          now (the DB also still requires a fresh personal sign-in of the
//          enrolled key). Without `old` the request waits 14 days by the DB
//          clock, whatever sign-in grants the cookie holds: a grant belongs to the
//          cookie, not to the person sending this request.
//  keep:   the enrolled key signs a cookieless event and cancels any waiting
//          request that names it, for every worker it is enrolled on.
//  stop:   an admin stops one waiting request.
// The server alone decides 'now' or 'wait'; the client never says which.
import {bech32} from '@scure/base'
import {verifyNostrEvent} from './reviewer.js'
import {settleKeyChanges,PAYOUT_KEY_REQUIRED} from './payout-access.js'

export const KEY_CHANGE_WAIT_MS = 14 * 86400000
export const KEY_CHANGE_SHOWN_MS = 30 * 86400000
const CHALLENGE_MS = 120000

export const KEY_CHANGE_ERRORS = {
 unlinked: 'No Nostr account is linked to your earnings yet. Sign in to link one.',
 signature: 'Invalid or expired signature.',
 same: 'This account is already linked to your earnings.',
 waiting: 'A change is already waiting.',
 paused: 'A change was stopped recently. You can ask again from {date}.',
 adminGrant: 'Sign in with the admin Nostr account to stop a change.',
 notWaiting: 'This change is no longer waiting.',
}

const day = ms => new Date(ms).toISOString().slice(0, 10)
const toBytes = h => Uint8Array.from(h.match(/../g), x => parseInt(x, 16))
export function shortNpub(hex) {
 const npub = bech32.encode('npub', bech32.toWords(toBytes(hex)))
 return npub.slice(0, 12) + '…' + npub.slice(-6)
}
const isAbort = (e, text) => (String(e?.message) + ' ' + String(e?.cause?.message ?? e?.cause ?? '')).includes(text)

// The latest ended cancel or stop of the worker still inside its 14-day pause.
async function pausedUntil(db, worker) {
 const at = await db.prepare(`SELECT max(ended_ms) AS at FROM payout_key_changes
  WHERE worker=? AND state IN('cancelled','stopped') AND ended_ms>unixepoch()*1000-?`).bind(worker, KEY_CHANGE_WAIT_MS).first('at')
 return at ? at + KEY_CHANGE_WAIT_MS : null
}

// The paths each challenge is made for: the event must name this URL and POST.
const CHALLENGE_PATHS = {change: '/api/payout-key/change', save: '/api/recovery/save', withdraw: '/api/wallet/pay'}
// What a signer app shows for the request (review note C5), checked exactly by the
// server. English only: our own screens never show it, a signer app does.
// The recovery save keeps an empty content.
export const SIGNING_TEXT = {
 change: 'OpenWork: change the Nostr account linked to your earnings.',
 withdraw: 'OpenWork: withdraw from your earnings to the Lightning invoice in this request.',
}

export async function keyChangeChallenge({db, id, req, now, json, action = 'change'}) {
 const nonce = crypto.randomUUID()
 await db.prepare('INSERT INTO payout_key_nonce(worker,action,nonce,deadline) VALUES(?,?,?,?) ON CONFLICT(worker,action) DO UPDATE SET nonce=excluded.nonce,deadline=excluded.deadline').bind(id, action, nonce, now + CHALLENGE_MS).run()
 const url = new URL(CHALLENGE_PATHS[action], req.url).href
 return json({kind: 27235, created_at: Math.floor(now / 1000), tags: [['u', url], ['method', 'POST'], ['challenge', nonce]], content: SIGNING_TEXT[action] ?? ''})
}

const liveChallenge = (db, id, action, now) =>
 db.prepare('SELECT nonce,deadline FROM payout_key_nonce WHERE worker=? AND action=? AND deadline>?').bind(id, action, now).first()
// One use: the challenge is spent by a conditional UPDATE before anything else is written.
async function spendChallenge(db, id, action, nonce, now) {
 const r = await db.prepare('UPDATE payout_key_nonce SET nonce=NULL,deadline=0 WHERE worker=? AND action=? AND nonce=? AND deadline>?').bind(id, action, nonce, now).run()
 return r.meta.changes === 1
}

// A recovery code on an enrolled account: the enrolled key signs, now, the
// challenge made for the save. A sign-in grant alone never counts.
export async function proveEnrolledKey({db, id, key, req, now, fail, event, hash}) {
 const row = await liveChallenge(db, id, 'save', now)
 const url = new URL(CHALLENGE_PATHS.save, req.url).href
 if (!row?.nonce || !await verifyNostrEvent({e: event, url, challenge: row.nonce, now, hash, key})) fail(403, PAYOUT_KEY_REQUIRED)
 if (!await spendChallenge(db, id, 'save', row.nonce, now)) fail(403, PAYOUT_KEY_REQUIRED)
}

// A withdrawal: the enrolled key signs, now, the challenge made for the pay route
// (/api/wallet/pay-challenge), with SIGNING_TEXT.withdraw as content and, after the
// challenge, ['invoice', SHA-256 hex of the exact invoice string sent] and, when the
// body carries an amount, ['amount', that amount as a string]. The challenge is spent
// here, before any payment step; any refusal answers 403 and spends nothing.
export async function proveWithdrawal({db, id, req, now, fail, x, hash}) {
 const refuse = () => fail(403, PAYOUT_KEY_REQUIRED)
 if (typeof x?.invoice !== 'string' || !x.invoice) refuse()
 const key = await db.prepare('SELECT payout_pubkey FROM workers WHERE id=?').bind(id).first('payout_pubkey')
 const row = await liveChallenge(db, id, 'withdraw', now)
 if (!key || !row?.nonce) refuse()
 const url = new URL(CHALLENGE_PATHS.withdraw, req.url).href
 const extra = [['invoice', await hash(x.invoice)], ...(x.amount === undefined ? [] : [['amount', String(x.amount)]])]
 if (!await verifyNostrEvent({e: x.event, url, challenge: row.nonce, now, hash, key, extra, content: SIGNING_TEXT.withdraw})) refuse()
 if (!await spendChallenge(db, id, 'withdraw', row.nonce, now)) refuse()
}

export async function changeKey({db, id, req, now, fail, body, json, hash}) {
 await settleKeyChanges(db, id)
 const current = await db.prepare('SELECT payout_pubkey FROM workers WHERE id=?').bind(id).first('payout_pubkey')
 if (!current) fail(409, KEY_CHANGE_ERRORS.unlinked)
 const {event: e, old} = await body(req, 4096)
 const row = await liveChallenge(db, id, 'change', now)
 const url = new URL(CHALLENGE_PATHS.change, req.url).href
 if (!row?.nonce || !await verifyNostrEvent({e, url, challenge: row.nonce, now, hash, content: SIGNING_TEXT.change})) fail(403, KEY_CHANGE_ERRORS.signature)
 // An `old` that is present must be valid: the enrolled key, this challenge, this
 // route, and the new key named. Anything else is refused and records nothing.
 const both = old !== undefined && old !== null
 if (both && !await verifyNostrEvent({e: old, url, challenge: row.nonce, now, hash, key: current, extra: [['p', e.pubkey]], content: SIGNING_TEXT.change})) fail(403, KEY_CHANGE_ERRORS.signature)
 if (!await spendChallenge(db, id, 'change', row.nonce, now)) fail(403, KEY_CHANGE_ERRORS.signature)
 if (e.pubkey === current) fail(409, KEY_CHANGE_ERRORS.same)
 if (await db.prepare("SELECT 1 FROM payout_key_changes WHERE worker=? AND state='waiting'").bind(id).first()) fail(409, KEY_CHANGE_ERRORS.waiting)
 if (!both) {
  const until = await pausedUntil(db, id)
  if (until) return json({error: KEY_CHANGE_ERRORS.paused.replace('{date}', day(until)), askAgain: until}, 429)
 }
 // The old key and every time come from the database, in the INSERT itself.
 const insert = both
  ? "SELECT id,'now',payout_pubkey,?2,unixepoch()*1000,unixepoch()*1000,'done',unixepoch()*1000"
  : "SELECT id,'wait',payout_pubkey,?2,unixepoch()*1000,unixepoch()*1000+1209600000,'waiting',NULL"
 try {
  const r = await db.prepare(`INSERT INTO payout_key_changes(worker,kind,old_pubkey,new_pubkey,requested_ms,due_ms,state,ended_ms)
   ${insert} FROM workers WHERE id=?1 AND payout_pubkey IS NOT NULL`).bind(id, e.pubkey).run()
  if (r.meta.changes !== 1) fail(409, KEY_CHANGE_ERRORS.unlinked)
 } catch (err) {
  // The DB backstop: a valid `old` still needs the enrolled key's fresh personal sign-in.
  if (isAbort(err, 'old key must sign')) fail(403, PAYOUT_KEY_REQUIRED)
  if (isAbort(err, 'key change already waiting') || /UNIQUE/i.test(String(err) + ' ' + String(err?.cause ?? ''))) fail(409, KEY_CHANGE_ERRORS.waiting)
  if (isAbort(err, 'key change paused')) {
   const until = await pausedUntil(db, id)
   return json({error: KEY_CHANGE_ERRORS.paused.replace('{date}', day(until ?? Date.now())), askAgain: until}, 429)
  }
  if (isAbort(err, 'key change to the same key')) fail(409, KEY_CHANGE_ERRORS.same)
  throw err
 }
 const last = await db.prepare('SELECT state,due_ms FROM payout_key_changes WHERE worker=? ORDER BY id DESC LIMIT 1').bind(id).first()
 return last.state === 'done' ? json({state: 'done'}) : json({state: 'waiting', due: last.due_ms}, 202)
}

// No cookie: the signed event alone proves the enrolled key. It cancels only
// requests that are still waiting, not yet due, and name the signer as the key
// enrolled now. A replay inside the 120 s window finds nothing more to cancel.
export async function keepKey({db, req, now, fail, body, json, hash}) {
 const {event: e} = await body(req, 4096)
 const url = new URL('/api/payout-key/keep', req.url).href
 if (!await verifyNostrEvent({e, url, now, hash})) fail(403, KEY_CHANGE_ERRORS.signature)
 const r = await db.prepare(`UPDATE payout_key_changes SET state='cancelled',ended_ms=unixepoch()*1000,ended_by='old_key'
  WHERE state='waiting' AND due_ms>unixepoch()*1000 AND old_pubkey=?1
   AND old_pubkey=(SELECT payout_pubkey FROM workers WHERE id=payout_key_changes.worker)`).bind(e.pubkey).run()
 return json({stopped: r.meta.changes})
}

// What the worker's own browser shows: the latest request while it waits, or
// for 30 days after it ended.
// While it waits, `linkedKey` names the account that can stop it, short form.
export async function keyChangeStatus(db, id) {
 const r = await db.prepare(`SELECT kind,state,old_pubkey,new_pubkey,requested_ms,due_ms,ended_ms,ended_by FROM payout_key_changes
  WHERE worker=? AND id=(SELECT max(id) FROM payout_key_changes WHERE worker=?)
   AND (state='waiting' OR ended_ms>unixepoch()*1000-?)`).bind(id, id, KEY_CHANGE_SHOWN_MS).first()
 if (!r) return null
 return {state: r.state, kind: r.kind, requestedAt: r.requested_ms, due: r.due_ms, endedAt: r.ended_ms ?? null, endedBy: r.ended_by ?? null,
  newKey: shortNpub(r.new_pubkey), linkedKey: r.state === 'waiting' ? shortNpub(r.old_pubkey) : null, askAgain: ['cancelled', 'stopped'].includes(r.state) ? r.ended_ms + KEY_CHANGE_WAIT_MS : null}
}

// A cookie that a recovery restore replaced: only the time, nothing about the account.
export async function sessionReplaced(db, tokenHash) {
 const at = await db.prepare('SELECT at FROM retired_sessions WHERE token_hash=?').bind(tokenHash).first('at')
 return at ? {at} : null
}

// Admin dashboard: every waiting request and the ended ones of the last 30 days.
// Worker id prefixes, balances and recent recovery use; no keys.
// The admin view and stop carry on past a row the database refuses (the settle has already
// done every other row); the error text is logged, as the cron does.
const settleForAdmin = db => settleKeyChanges(db).catch(e => console.warn('Key change settlement deferred.', String(e?.message ?? e)))

export async function keyChangesAdmin(db) {
 await settleForAdmin(db)
 const [waiting, ended] = await Promise.all([
  db.prepare(`SELECT c.id,substr(c.worker,1,8) AS worker,c.requested_ms AS requestedAt,c.due_ms AS due,
    coalesce((SELECT sats FROM wallet_available WHERE worker=c.worker),0) AS sats,
    (SELECT max(at) FROM retired_sessions WHERE worker=c.worker AND at>unixepoch()*1000-?1) AS recoveryUsedAt,
    (SELECT count(*) FROM payout_key_changes e WHERE e.worker=c.worker AND e.id<c.id) AS earlier
   FROM payout_key_changes c WHERE c.state='waiting' ORDER BY c.due_ms,c.id`).bind(KEY_CHANGE_SHOWN_MS).all(),
  db.prepare(`SELECT id,substr(worker,1,8) AS worker,kind,state,requested_ms AS requestedAt,ended_ms AS endedAt,ended_by AS endedBy
   FROM payout_key_changes WHERE state!='waiting' AND ended_ms>unixepoch()*1000-? ORDER BY ended_ms DESC,id DESC LIMIT 100`).bind(KEY_CHANGE_SHOWN_MS).all(),
 ])
 return {waiting: waiting.results, ended: ended.results}
}

export async function stopKeyChange({db, id, admin, fail}) {
 if (!Number.isSafeInteger(id) || id < 1) fail(400, 'Invalid request.')
 await settleForAdmin(db)
 const r = await db.prepare(`UPDATE payout_key_changes SET state='stopped',ended_ms=unixepoch()*1000,ended_by='admin',stopped_by=?
  WHERE id=? AND state='waiting' AND due_ms>unixepoch()*1000`).bind(admin, id).run()
 if (r.meta.changes !== 1) fail(409, KEY_CHANGE_ERRORS.notWaiting)
 return {stopped: true}
}
