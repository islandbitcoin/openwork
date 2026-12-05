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
