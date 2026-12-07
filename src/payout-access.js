// Payout key binding (audit H1). hasRecentPayoutSignIn: a personal sign-in with
// exactly the worker's enrolled payout key (workers.payout_pubkey, migration
// 0054) inside the last five minutes. It no longer authorizes a withdrawal (see
// enrolledKeySignedIn); the balance reports it so the screen offers an immediate
// key change, whose database check (0055 'old key must sign') asks the same. A personal sign-in grant lasts eight hours
// (SIGN_IN_GRANT_MS, which src/reviewer.js sets), so a grant that ends more than
// 7h55m from now is fresh.
// Sign-out and recovery set until_ms=0, so they also end this check.
export const PAYOUT_SIGN_IN_MS = 5 * 60000
export const SIGN_IN_GRANT_MS = 8 * 3600000

// A key change request (migration 0055) that has waited its 14 days completes
// here, by the database clock, so the key checked below is the current one.
// Without `worker` it settles every matured request (the cron, the admin view).
// If that one statement fails, each matured row is tried on its own, so one row
// the database refuses never holds back another worker's change; the failures
// are then thrown together, with their text, for the caller to report.
export async function settleKeyChanges(db, worker) {
  const matured = "state='waiting' AND due_ms<=unixepoch()*1000"
  const settle = `UPDATE payout_key_changes SET state='done',ended_ms=unixepoch()*1000 WHERE ${matured}`
  if (worker) return (await db.prepare(settle + ' AND worker=?').bind(worker).run()).meta.changes
  try { return (await db.prepare(settle).run()).meta.changes } catch {}
  const {results} = await db.prepare(`SELECT id FROM payout_key_changes WHERE ${matured} ORDER BY id`).all()
  let done = 0
  const failed = []
  for (const {id} of results) {
    try { done += (await db.prepare(settle + ' AND id=?').bind(id).run()).meta.changes }
    catch (e) { failed.push('request ' + id + ': ' + String(e?.message ?? e)) }
  }
  if (failed.length) throw Error('Key change settlement failed for ' + failed.join('; ') + ' (' + done + ' settled)')
  return done
}

// Settles the worker's matured key change first (documented above), so every
// balance and pay check sees the key the database says is current.
export async function hasRecentPayoutSignIn(db, worker, now = Date.now()) {
  if (!worker) return false
  await settleKeyChanges(db, worker)
  return !!await db.prepare(`
    SELECT 1 FROM workers w JOIN nostr_login n ON n.worker=w.id
    WHERE w.id=? AND w.payout_pubkey IS NOT NULL AND n.pubkey=w.payout_pubkey AND n.until_ms>?
  `).bind(worker, now + SIGN_IN_GRANT_MS - PAYOUT_SIGN_IN_MS).first()
}

// A withdrawal (src/payout-key.js proveWithdrawal) needs this browser's personal
// sign-in to be the enrolled key's, not expired, and on top of it that key's own
// signature over a one-time challenge naming the invoice. The sign-in grant
// belongs to the cookie, so it is never enough alone; the signature is the proof.
export async function enrolledKeySignedIn(db, worker, now = Date.now()) {
  if (!worker) return false
  await settleKeyChanges(db, worker)
  return !!await db.prepare(`
    SELECT 1 FROM workers w JOIN nostr_login n ON n.worker=w.id
    WHERE w.id=? AND w.payout_pubkey IS NOT NULL AND n.pubkey=w.payout_pubkey AND n.until_ms>?
  `).bind(worker, now).first()
}

export const PAYOUT_KEY_REQUIRED = 'Sign again with the Nostr account linked to your earnings.'

// Payout readiness (audit H3). New paid work may start only while a worker
// could actually withdraw what it earns. Money and work already in the system
// keep their way out: syncing an existing invoice, submitting, reviewing and
// withdrawing are never gated here.

export const PAYOUTS_UNAVAILABLE = 'Withdrawals are temporarily unavailable. Try again later.'

// The largest fee hold one withdrawal may take from the fee pool. It equals the
// CHECK on wallet_payouts.fee_hold (migrations/0003.sql) and forge.js MAX_EXCESS.
// A checkout needs the pool to cover at least one such worst-case withdrawal.
export const MIN_FEE_POOL_AT_CHECKOUT = 64

// Claims and campaign funding need only a non-empty fee pool, as before.
export const MIN_FEE_POOL = 1

// The payments switch alone, failing closed on a missing value. Campaign bundle
// checkout and room funding check only this, not full readiness: their funding is
// what refills the fee pool, so requiring a full pool first would lock it empty.
export function paymentsOn(env) {
  return ['pilot', 'on'].includes(env?.LIVE_PAYMENTS)
}

export const PAYMENTS_OFF = 'Payments are switched off. Try again later.'

// Readiness: payments live, a funded launch wallet, at least one unspent proof,
// a fee pool of at least `minFees`, and remaining lifetime capacity
// (lifetime_limit - lifetime_committed) of at least `capacity` sats.
// With {reward} (checkout), capacity must cover the job's reward and the pool
// must cover one maximum fee hold. Without it, capacity must be above zero.
export async function payoutsReady(env, {reward} = {}) {
  if (!paymentsOn(env)) return false
  const checkout = reward !== undefined
  if (checkout && (!Number.isSafeInteger(reward) || reward < 1)) return false
  const capacity = checkout ? reward : 1
  const minFees = checkout ? MIN_FEE_POOL_AT_CHECKOUT : MIN_FEE_POOL
  return !!await env.DB.prepare(`
    SELECT 1 FROM wallet_pool p
    WHERE p.id=1 AND p.fees>=?
      AND EXISTS (SELECT 1 FROM wallet_funding WHERE status='funded')
      AND EXISTS (SELECT 1 FROM wallet_proofs WHERE state='unspent')
      AND (SELECT sats FROM lifetime_limit)-(SELECT sats FROM lifetime_committed)>=?
  `).bind(minFees, capacity).first()
}

// Fail closed: a missing check, a check that throws, or any answer other than
// true means "not ready".
export async function isReady(check, opts) {
  if (typeof check !== 'function') return false
  try { return await check(opts) === true } catch { return false }
}

export async function requirePayouts(check, fail, opts) {
  if (!await isReady(check, opts)) fail(503, PAYOUTS_UNAVAILABLE)
}
