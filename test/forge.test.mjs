import {createHash} from 'node:crypto';
// Tests for src/forge.js: economic invariants, replay, races and recovery.
// D1 is emulated with node:sqlite running the real migrations; the mint is a fake built from cashu-ts's
// own mint-side primitives (real blind signatures and DLEQ proofs), injected through forge's deps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  Amount, MintOperationError, createBlindSignature, createDLEQProof, createNewMintKeys, hashToCurve, pointFromHex,
} from '@cashu/cashu-ts';
import { forge, parseInvoice, selectInputs, FUND_AMOUNTS, MAX_EXCESS } from '../src/forge.js';

const te = new TextEncoder(), td = new TextDecoder();
const hex = b => Array.from(b, v => v.toString(16).padStart(2, '0')).join('');
const rand = k => crypto.getRandomValues(new Uint8Array(k));
const n = x => Amount.from(x).toNumber();
const ORIGIN = 'https://ow.test';

// ---------- D1 shim
function d1() {
  const raw = new DatabaseSync(':memory:');
  for (const f of ['0001.sql', '0002.sql', '0003.sql','0004.sql','0005.sql']) raw.exec(readFileSync(new URL('../migrations/' + f, import.meta.url), 'utf8'));
  const stmt = (sql, args = []) => ({
    sql, args, bind: (...a) => stmt(sql, a),
    first: async col => { const r = raw.prepare(sql).get(...args); return r == null ? null : col ? (r[col] ?? null) : { ...r }; },
    all: async () => ({ results: raw.prepare(sql).all(...args).map(r => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(raw.prepare(sql).run(...args).changes) } }),
  });
  return {
    raw, prepare: sql => stmt(sql),
    batch: async list => {
      raw.exec('BEGIN');
      try { const out = list.map(s => ({ meta: { changes: Number(raw.prepare(s.sql).run(...s.args).changes) } })); raw.exec('COMMIT'); return out; }
      catch (e) { raw.exec('ROLLBACK'); throw e; }
    },
  };
}

// ---------- BOLT11 encoder (test-only; the signature field is random filler)
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l', GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) { let c = 1; for (const v of values) { const t = c >>> 25; c = (((c & 0x1ffffff) << 5) ^ v) >>> 0; for (let i = 0; i < 5; i++) if ((t >>> i) & 1) c = (c ^ GEN[i]) >>> 0; } return c; }
const hrpExpand = h => [...h].map(c => c.charCodeAt(0) >> 5).concat([0], [...h].map(c => c.charCodeAt(0) & 31));
function to5(bytes) { let acc = 0, bits = 0; const out = []; for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out.push((acc >> bits) & 31); } acc &= (1 << bits) - 1; } if (bits) out.push((acc << (5 - bits)) & 31); return out; }
function int5(v, len = 0) { const out = []; do { out.unshift(v % 32); v = Math.floor(v / 32); } while (v > 0); while (out.length < len) out.unshift(0); return out; }
function lnInvoice({ sats, nowMs, net = 'bc', expiry = 3600, hash = rand(32) }) {
  const hrp = 'ln' + net + (sats == null ? '' : sats * 10 + 'n');
  const x = int5(expiry);
  const data = [...int5(Math.floor(nowMs / 1000), 7), 1, ...int5(52, 2), ...to5(hash), 6, ...int5(x.length, 2), ...x, ...Array.from(rand(104), v => v % 32)];
  const chk = polymod(hrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0])) ^ 1;
  return hrp + '1' + data.concat([0, 1, 2, 3, 4, 5].map(i => (chk >>> (5 * (5 - i))) & 31)).map(v => CHARSET[v]).join('');
}

// ---------- Fake mint: implements the Mint methods forge.js calls, with normalized (Amount) fields.
class FakeMint {
  constructor(now, { ppk = 0, feeReserve = 2, lnFee = 1 } = {}) {
    Object.assign(this, { now, ppk, feeReserve, lnFee, seq: 0, meltMode: 'ok', dropMintResponse: false, failRestore: 0, calls: [] });
    this.ks = createNewMintKeys(12, undefined, { input_fee_ppk: ppk });
    this.id = this.ks.keysetId;
    this.keys = Object.fromEntries(Object.entries(this.ks.pubKeys).map(([a, b]) => [a, hex(b)]));
    this.mintQuotes = new Map(); this.meltQuotes = new Map(); this.signed = new Map(); this.spent = new Map(); this.invoices = new Map();
  }
  sign(B, a) {
    const priv = this.ks.privKeys[String(a)];
    if (!priv) throw new MintOperationError(11005, 'unknown amount');
    if (this.signed.has(B)) throw new MintOperationError(10002, 'already signed');
    const B_ = pointFromHex(B), s = createBlindSignature(B_, priv, this.id), d = createDLEQProof(B_, priv);
    const sig = { id: this.id, amount: Amount.from(a), C_: s.C_.toHex(true), dleq: { s: hex(d.s), e: hex(d.e) } };
    this.signed.set(B, sig);
    return sig;
  }
  invoice(sats, opts = {}) { const pre=rand(32);const i = lnInvoice({ sats, nowMs: this.now(), hash:createHash('sha256').update(pre).digest(), ...opts });(this.preimages??=new Map()).set(i,hex(pre)); this.invoices.set(i, sats); return i; }
  async getKeySets() { return { keysets: [{ id: this.id, unit: 'sat', active: true, input_fee_ppk: this.ppk }] }; }
  async getKeys() { return { keysets: [{ id: this.id, unit: 'sat', active: true, input_fee_ppk: this.ppk, keys: { ...this.keys } }] }; }
  mq(q) {
    const m = this.mintQuotes.get(q);
    return { quote: q, request: m.request, unit: 'sat', amount: Amount.from(m.amount), state: m.issued ? 'ISSUED' : m.paid ? 'PAID' : 'UNPAID', expiry: m.expiry, amount_paid: Amount.from(m.paid), amount_issued: Amount.from(m.issued) };
  }
  async createMintQuoteBolt11({ amount }) {
    this.calls.push('mintQuote');
    const q = 'mq' + ++this.seq;
    this.mintQuotes.set(q, { request: lnInvoice({ sats: n(amount), nowMs: this.now() }), amount: n(amount), paid: 0, issued: 0, expiry: Math.floor(this.now() / 1000) + 3600 });
    return this.mq(q);
  }
  payMintInvoice(invoice) { for (const m of this.mintQuotes.values()) if (m.request === invoice) m.paid = m.amount; }
  async checkMintQuoteBolt11(q) { if (!this.mintQuotes.has(q)) throw new MintOperationError(20007, 'unknown quote'); return this.mq(q); }
  async mintBolt11({ quote, outputs }) {
    this.calls.push('mint');
    const m = this.mintQuotes.get(quote);
    if (!m || m.paid !== m.amount || m.issued) throw new MintOperationError(20002, 'not mintable');
    if (outputs.reduce((s, o) => s + n(o.amount), 0) !== m.amount) throw new MintOperationError(11002, 'amount mismatch');
    const signatures = outputs.map(o => this.sign(o.B_, n(o.amount)));
    m.issued = m.amount;
    if (this.dropMintResponse) { this.dropMintResponse = false; throw new Error('network lost'); }
    return { signatures };
  }
  async restore({ outputs }) {
    this.calls.push('restore');
    if (this.failRestore) { this.failRestore--; throw new Error('network lost'); }
    const out = [], signatures = [];
    for (const o of outputs) { const s = this.signed.get(o.B_); if (s) { out.push(o); signatures.push(s); } }
    return { outputs: out, signatures };
  }
  lq(q) {
    const m = this.meltQuotes.get(q);
    const r = { quote: q, request: m.request, unit: 'sat', amount: Amount.from(m.amount), fee_reserve: Amount.from(m.fee_reserve), state: m.state, expiry: m.expiry, payment_preimage: m.preimage };
    if (m.change) r.change = m.change;
    return r;
  }
  async createMeltQuoteBolt11({ request }) {
    const amount = this.invoices.get(request);
    if (amount == null) throw new MintOperationError(20000, 'unknown invoice');
    const q = 'lq' + ++this.seq;
    this.meltQuotes.set(q, { request, amount, fee_reserve: this.feeReserve, state: 'UNPAID', expiry: Math.floor(this.now() / 1000) + 600, change: null, preimage: null });
    return this.lq(q);
  }
  async checkMeltQuoteBolt11(q) { return this.lq(q); }
  verify(p) {
    const a = n(p.amount), priv = this.ks.privKeys[String(a)], Y = hashToCurve(te.encode(p.secret));
    if (p.id !== this.id || !priv || Y.multiply(BigInt('0x' + hex(priv))).toHex(true) !== p.C) throw new MintOperationError(10003, 'invalid proof');
    return Y.toHex(true);
  }
  async meltBolt11({ quote, inputs, outputs = [] }) {
    this.calls.push('melt');
    const m = this.meltQuotes.get(quote);
    if (!m || m.state !== 'UNPAID') throw new MintOperationError(20005, 'quote not payable');
    const ys = inputs.map(p => this.verify(p));
    if (new Set(ys).size !== ys.length || ys.some(y => this.spent.has(y))) throw new MintOperationError(11001, 'spent');
    const total = inputs.reduce((s, p) => s + n(p.amount), 0), fee = Math.ceil(inputs.length * this.ppk / 1000);
    if (total < m.amount + m.fee_reserve + fee) throw new MintOperationError(11000, 'insufficient inputs');
    const mode = this.meltMode; this.meltMode = 'ok';
    if (mode === 'fail') throw new MintOperationError(20000, 'no route');
    ys.forEach(y => this.spent.set(y, 'SPENT'));
    if (mode === 'burn') throw new Error('network lost'); // inconsistent mint: inputs spent, quote unpaid
    m.state = 'PAID'; m.preimage = this.preimages.get(m.request);
    let change = total - m.amount - fee - this.lnFee; const parts = [];
    for (let a = 2 ** 20; a >= 1; a /= 2) if (change >= a) { parts.push(a); change -= a; }
    const sigs = parts.slice(0, outputs.length).map((a, i) => this.sign(outputs[i].B_, a));
    if (sigs.length) m.change = sigs;
    if (mode === 'throwAfter') throw new Error('network lost');
    const r = this.lq(quote);
    if (mode === 'noChange') delete r.change;
    return r;
  }
  async check({ Ys }) { return { states: Ys.map(Y => ({ Y, state: this.spent.get(Y) || 'UNSPENT', witness: null })) }; }
}

// ---------- Harness
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
async function body(req, limit) {
  const t = await req.text();
  if (t.length > limit) fail(413, 'Too large.');
  try { const v = JSON.parse(t); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch {}
  fail(400, 'Invalid request.');
}
function harness(opts) {
  const h = { t: Date.UTC(2026, 11, 3, 12) };
  h.now = () => h.t;
  h.db = d1();
  h.mint = new FakeMint(h.now, opts);
  h.env = { DB: h.db, WALLET_KEY: hex(rand(32)), REVIEW_TOKEN: 'review-' + hex(rand(16)) };
  return h;
}
async function call(h, method, path, { admin = false, token, worker = null, body: b, origin = ORIGIN } = {}) {
  const headers = { origin };
  if (admin) headers.authorization = 'Bearer ' + (token ?? h.env.REVIEW_TOKEN);
  if (b !== undefined) headers['content-type'] = 'application/json';
  const req = new Request(ORIGIN + path, { method, headers, body: b === undefined ? undefined : JSON.stringify(b) });
  try { const res = await forge(req, h.env, { id: worker, body, fail, json }, { mint: h.mint, now: h.now }); return { status: res.status, data: await res.json() }; }
  catch (e) { return { status: e.status || 500, data: { error: e.message } }; }
}
const g = (h, sql, ...a) => { const r = h.db.raw.prepare(sql).get(...a); return r ? Object.values(r)[0] ?? 0 : 0; };
function workerWith(h, earned) {
  const id = crypto.randomUUID();
  h.db.raw.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,?)').run(id, hex(rand(32)), 1);
  for (let i = 0; i < earned / 10; i++) {
    const sid = crypto.randomUUID();
    h.db.raw.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES(?,?,'place',10,1,'{}',?)").run(sid, id, hex(rand(32)));
    h.db.raw.prepare("UPDATE submissions SET state='accepted',reviewed=1 WHERE id=?").run(sid);
  }
  return id;
}
async function fundIt(h){
 const db=h.db.raw,m=h.mint;
 db.prepare('INSERT INTO wallet_keysets VALUES(?,?,?,?,?)').run(m.id,'sat',m.ppk,JSON.stringify(m.keys),1)
 db.exec("INSERT INTO wallet_funding VALUES('f',1,'open',1000,'test','test','t',1,NULL,1,1);UPDATE wallet_funding SET status='minting',outputs_enc='fixture'")
 const key=await crypto.subtle.importKey('raw',Buffer.from(h.env.WALLET_KEY,'hex'),'AES-GCM',false,['encrypt'])
 for(const amount of FUND_AMOUNTS){const secret=hex(rand(32)),Y=hashToCurve(te.encode(secret)),y=Y.toHex(true),C=Y.multiply(BigInt('0x'+hex(m.ks.privKeys[String(amount)]))).toHex(true),iv=rand(12);
 const ct=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:te.encode('proof:'+y+':'+amount+':'+m.id)},key,te.encode(JSON.stringify({s:secret,C})));
 const enc='v1.'+Buffer.concat([iv,Buffer.from(ct)]).toString('base64');db.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,?,?,?,'f')").run(y,m.id,amount,enc)}
 db.exec("UPDATE wallet_funding SET status='funded'")
}
/** Proof value held = mission budgets + pending rewards + owed earnings + fee pool + fee holds in flight. */
function invariant(h) {
  const held = g(h, "SELECT COALESCE(SUM(amount),0) FROM wallet_proofs WHERE state IN ('unspent','reserved')");
  const budgets = g(h, 'SELECT COALESCE(SUM(budget),0) FROM missions');
  const pending = g(h, "SELECT COALESCE(SUM(amount),0) FROM submissions WHERE state='pending'");
  const owed = g(h, "SELECT COALESCE(SUM(amount),0) FROM submissions WHERE state='accepted'") - g(h, "SELECT COALESCE(SUM(amount),0) FROM wallet_payouts WHERE state='paid'");
  const pool = g(h, 'SELECT COALESCE(SUM(fees),0) FROM wallet_pool');
  const holds = g(h, "SELECT COALESCE(SUM(fee_hold),0) FROM wallet_payouts WHERE state IN ('reserved','pending','frozen')");
  assert.equal(held, budgets + pending + owed + pool + holds, 'wallet value matches liabilities');
  for (const { y } of h.db.raw.prepare("SELECT y FROM wallet_proofs WHERE state='unspent'").all()) assert.ok(!h.mint.spent.has(y), 'unspent proof is unspent at the mint');
  assert.ok(g(h, 'SELECT sats FROM lifetime_committed') <= 10000);
}
async function unseal(keyHex, aad, blob) {
  const raw = Buffer.from(blob.slice(3), 'base64');
  const k = await crypto.subtle.importKey('raw', Buffer.from(keyHex, 'hex'), 'AES-GCM', false, ['decrypt']);
  return JSON.parse(td.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: te.encode(aad) }, k, raw.subarray(12))));
}

// ---------- Pure helpers
test('parseInvoice accepts only mainnet invoices with a whole-sat amount and time left', () => {
  const now = Date.UTC(2026, 11, 3);
  const ok = parseInvoice(lnInvoice({ sats: 21, nowMs: now }), now);
  assert.equal(ok.sats, 21);
  assert.match(ok.paymentHash, /^[0-9a-f]{64}$/);
  const bad = inv => assert.throws(() => parseInvoice(inv, now), e => e.status === 400);
  bad(lnInvoice({ sats: 21, nowMs: now, net: 'tb' }));
  bad(lnInvoice({ sats: 21, nowMs: now, net: 'bcrt' }));
  bad(lnInvoice({ sats: null, nowMs: now }));
  bad(lnInvoice({ sats: 21, nowMs: now - 3_600_000 }));
  bad(lnInvoice({ sats: 21, nowMs: now, expiry: 60 }));
  const good = lnInvoice({ sats: 21, nowMs: now });
  bad(good.slice(0, -1) + (good.at(-1) === 'q' ? 'p' : 'q'));
  bad(12345);
});

test('selectInputs covers amount, fee reserve and input fees with bounded excess', () => {
  const coins = FUND_AMOUNTS.map((amount, i) => ({ y: 'y' + i, amount, keyset: 'k' }));
  for (const amount of [10, 13, 20, 27, 30, 64, 100]) {
    for (const ppk of [0, 100, 1000]) {
      const s = selectInputs(coins, amount, 2, () => ppk, MAX_EXCESS);
      assert.ok(s, `select ${amount} @${ppk}`);
      assert.equal(s.sum, s.coins.reduce((a, c) => a + c.amount, 0));
      assert.equal(s.count, s.coins.length);
      assert.equal(new Set(s.coins.map(c => c.y)).size, s.count);
      assert.equal(s.inputFee, Math.ceil(s.count * ppk / 1000));
      assert.ok(s.sum >= amount + 2 + s.inputFee);
      assert.ok(s.sum - amount <= MAX_EXCESS);
    }
  }
  assert.equal(selectInputs(coins, 20, 2, () => 0, MAX_EXCESS).sum, 22);
  assert.equal(selectInputs([], 10, 2, () => 0, MAX_EXCESS), null);
  assert.equal(selectInputs(coins, 10, 5, () => 0, 4), null, 'fee reserve above the excess bound');
  assert.equal(selectInputs([{ y: 'a', amount: 128, keyset: 'k' }], 10, 2, () => 0, MAX_EXCESS), null, 'oversized input refused');
});

// ---------- Funding
test('payout pays exactly, scopes balance to the worker and charges only the fee pool', async () => {
  const h = harness();
  const early = workerWith(h, 0);
  await fundIt(h);
  const A = workerWith(h, 20), B = workerWith(h, 0);
  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: early, body: { invoice: h.mint.invoice(10) } })).status, 403);
  assert.deepEqual((await call(h, 'GET', '/api/wallet/balance', { worker: A })).data, { available: 20, payouts: [] });
  assert.equal((await call(h, 'GET', '/api/wallet/balance')).status, 401);
  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: B, body: { invoice: h.mint.invoice(10) } })).status, 403);

  const inv = h.mint.invoice(20);
  const r = await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: inv } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { state: 'paid', amount: 20, fee: 1 });
  assert.deepEqual((await call(h, 'GET', '/api/wallet/balance', { worker: A })).data, { available: 0, payouts: [{ amount: 20, fee: 1, state: 'paid' }] });
  assert.deepEqual((await call(h, 'GET', '/api/wallet/balance', { worker: B })).data, { available: 0, payouts: [] });
  assert.equal(g(h, 'SELECT fees FROM wallet_pool'), 179);
  assert.equal(g(h, "SELECT sats FROM network_fee_reserves WHERE payment LIKE 'wallet:%'"), 2);
  assert.equal(g(h, 'SELECT SUM(budget) FROM missions'), 820 - 20, 'mission budgets untouched by fees');
  invariant(h);

  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: inv } })).status, 409, 'replay');
  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(11) } })).status, 409, 'over balance');
  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: lnInvoice({ sats: 10, nowMs: h.t, net: 'tb' }) } })).status, 400);
  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: lnInvoice({ sats: null, nowMs: h.t }) } })).status, 400);
  assert.equal(h.mint.calls.filter(x => x === 'melt').length, 1);
  invariant(h);

  // The database refuses what the endpoint refuses, even when called directly.
  assert.throws(() => h.db.raw.prepare("INSERT INTO wallet_payouts(id,worker,amount,input_sum,input_count,fee_hold,payment_hash,invoice_hash,quote_hash,quote_enc,blanks_enc,expiry,state,created,updated) VALUES('p',?,10,12,2,2,'a','b','c','e','f',1,'new',1,1)").run(B), /payout not covered/);
});

test('partial and amountless withdrawals enforce the worker balance, mint capabilities and quoted amount',async()=>{
  const h=harness();await fundIt(h);const worker=workerWith(h,20)
  const pay=body=>call(h,'POST','/api/wallet/pay',{worker,body})
  const bal=async()=>(await call(h,'GET','/api/wallet/balance',{worker})).data.available
  const fixed=h.mint.invoice(7)
  assert.equal((await pay({invoice:fixed,amount:6})).status,400)
  assert.equal((await pay({invoice:fixed})).data.amount,7)
  assert.equal(await bal(),13)
  assert.equal((await pay({invoice:h.mint.invoice(14)})).status,409)
  const invoice=lnInvoice({sats:null,nowMs:h.t})
  for(const amount of [null,0,1.5,-2,'2'])assert.equal((await pay({invoice,amount})).status,400)
  assert.equal((await pay({invoice,amount:14})).status,409)
  h.mint.getInfo=async()=>({nuts:{5:{methods:[]}}})
  assert.equal((await pay({invoice,amount:4})).status,422)
  h.mint.getInfo=async()=>({nuts:{5:{methods:[{method:'bolt11',unit:'sat',options:{amountless:true}}]}}})
  const quote=h.mint.createMeltQuoteBolt11.bind(h.mint);let observed
  h.mint.createMeltQuoteBolt11=arg=>{observed=arg.options?.amountless?.amount_msat;return quote(arg)}
  h.mint.invoices.set(invoice,5)
  assert.equal((await pay({invoice,amount:4})).status,502)
  assert.equal(await bal(),13)
  h.mint.invoices.set(invoice,4)
  assert.equal((await pay({invoice,amount:4})).data.amount,4)
  assert.equal(observed,4000);assert.equal(await bal(),9)
  assert.equal((await pay({invoice,amount:4})).status,409)
  assert.equal((await pay({invoice:h.mint.invoice(9)})).data.amount,9)
  assert.equal(await bal(),0);invariant(h)
})

test('input fees are paid from the fee pool and accounted exactly', async () => {
  const h = harness({ ppk: 100 });
  await fundIt(h);
  const A = workerWith(h, 20);
  const r = await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(20) } });
  assert.equal(r.data.state, 'paid');
  const p = h.db.raw.prepare('SELECT * FROM wallet_payouts').get();
  assert.equal(p.fee_hold, p.input_sum - 20);
  assert.equal(r.data.fee, p.fee_hold - p.change);
  assert.equal(g(h, 'SELECT fees FROM wallet_pool'), 180 - r.data.fee);
  invariant(h);
});

test('concurrent payouts for one worker never overspend', async () => {
  const h = harness();
  await fundIt(h);
  const A = workerWith(h, 20);
  const rs = await Promise.all([20, 20].map(s => call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(s) } })));
  assert.deepEqual(rs.map(r => r.status).sort(), [200, 409]);
  assert.equal((await call(h, 'GET', '/api/wallet/balance', { worker: A })).data.available, 0);
  invariant(h);
});

test('an ambiguous melt is frozen, never resent, and reconcile settles it with change', async () => {
  const h = harness();
  await fundIt(h);
  const A = workerWith(h, 20);
  h.mint.meltMode = 'throwAfter';
  const r = await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(20) } });
  assert.equal(r.status, 202); assert.equal(r.data.state, 'pending');
  assert.equal((await call(h, 'GET', '/api/wallet/balance', { worker: A })).data.available, 0);
  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(10) } })).status, 409, 'one payout in flight');
  invariant(h);
  const c = await call(h, 'POST', '/api/wallet/reconcile', { worker: A });
  assert.deepEqual(c.data, { state: 'paid', amount: 20, fee: 1 });
  assert.equal(h.mint.calls.filter(x => x === 'melt').length, 1, 'never sent again');
  assert.equal(g(h, 'SELECT fees FROM wallet_pool'), 179);
  invariant(h);
  assert.equal((await call(h, 'POST', '/api/wallet/reconcile', { worker: workerWith(h, 0) })).data.state, 'none');
});

test('change missing from the melt answer is recovered by restore', async () => {
  const h = harness();
  await fundIt(h);
  const A = workerWith(h, 20);
  h.mint.meltMode = 'noChange';
  const r = await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(20) } });
  assert.deepEqual(r.data, { state: 'paid', amount: 20, fee: 1 });
  assert.ok(h.mint.calls.includes('restore'));
  invariant(h);
});

test('a failed melt is released only after its quote expires', async () => {
  const h = harness();
  await fundIt(h);
  const A = workerWith(h, 20);
  h.mint.meltMode = 'fail';
  const r = await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(20) } });
  assert.equal(r.status, 202);
  assert.equal((await call(h, 'POST', '/api/wallet/reconcile', { worker: A })).data.state, 'pending');
  assert.equal(g(h, 'SELECT fees FROM wallet_pool'), 178);
  invariant(h);
  h.t += 12 * 60_000;
  const c = await call(h, 'POST', '/api/wallet/reconcile', { worker: A });
  assert.deepEqual(c.data, { state: 'failed', amount: 20, fee: 0 });
  assert.equal((await call(h, 'GET', '/api/wallet/balance', { worker: A })).data.available, 20);
  assert.equal(g(h, 'SELECT fees FROM wallet_pool'), 180);
  assert.equal(g(h, "SELECT count(*) FROM wallet_proofs WHERE state!='unspent'"), 0);
  assert.equal(g(h, "SELECT sats FROM network_fee_reserves WHERE payment LIKE 'wallet:%'"), 2, 'lifetime charge stays');
  assert.equal(h.mint.calls.filter(x => x === 'melt').length, 1);
  invariant(h);
  const again = await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(20) } });
  assert.equal(again.data.state, 'paid');
  invariant(h);
});

test('an unpaid quote with spent inputs freezes for review', async () => {
  const h = harness();
  await fundIt(h);
  const A = workerWith(h, 20);
  h.mint.meltMode = 'burn';
  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(20) } })).status, 202);
  const c = await call(h, 'POST', '/api/wallet/reconcile', { worker: A });
  assert.equal(c.data.state, 'review');
  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(10) } })).status, 409);
  assert.equal((await call(h, 'GET', '/api/wallet/balance', { worker: A })).data.available, 0);
  invariant(h);
});

test('an empty fee pool refuses payouts instead of using mission budgets', async () => {
  const h = harness();
  await fundIt(h);
  const A = workerWith(h, 20);
  h.db.raw.prepare('UPDATE wallet_pool SET fees=1').run();
  assert.equal((await call(h, 'POST', '/api/wallet/pay', { worker: A, body: { invoice: h.mint.invoice(20) } })).status, 409);
  assert.equal(h.mint.calls.filter(x => x === 'melt').length, 0);
  assert.equal(g(h, "SELECT count(*) FROM wallet_proofs WHERE state!='unspent'"), 0);
});

test('larger requester-prepaid earnings can be withdrawn in full in three existing Lightning withdrawals',async()=>{
 const {Fake}=await import('./helpers/cashu.mjs'),{dbFixture}=await import('./helpers/campaign-ledger.mjs'),{market}=await import('../src/market.js');
 const issuing=new Fake(),{d,db}=await dbFixture(issuing),h=harness({feeReserve:2,lnFee:1});
 h.db={...db,raw:d};h.env={...h.env,DB:h.db,WALLET_KEY:'f3'.repeat(32)};
 Object.assign(h.mint,{ks:issuing.ks,id:issuing.k.id,keys:issuing.k.keys});issuing.now=h.now();
 const service={walletFactory:()=>issuing,now:h.now},api=(worker,path,x)=>{
  const req=new Request(ORIGIN+'/api/market'+path,{method:x?'POST':'GET',headers:{origin:ORIGIN,'x-ow-work-enabled':'yes'}});
  return market(req,h.env,{id:worker,payoutsReady:async()=>true,json:o=>o,fail,body:async()=>x},service);
 };
 const task=await api('a','',{title:'Test job',details:'Test brief',reward:24567,requestKey:crypto.randomUUID()});
 const path='/'+task.id;
 assert.equal((await api('a',path+'/checkout',{})).status,'unpaid');issuing.quotes.get('q1').state='PAID';
 assert.deepEqual(await api('a',path+'/sync',{}),{status:'funded'});await api('b',path+'/claim',{});
 const work=await api('b',path+'/submit',{text:'Complete'});await api('a',path+'/review',{decision:'accept',submission:work.submission.id});
 const cap=g(h,'SELECT sats FROM lifetime_committed');let remaining=24567;
 for(const ns of [10000,10000,4567]){
  assert.equal(g(h,"SELECT sats FROM wallet_available WHERE worker='b'"),remaining);
  const invoice=h.mint.invoice(ns),r=await call(h,'POST','/api/wallet/pay',{worker:'b',body:{invoice}});
  assert.equal(r.data.state,'paid',JSON.stringify(r));remaining-=ns;
  assert.equal(g(h,"SELECT sats FROM wallet_available WHERE worker='b'"),remaining);
 }
 assert.equal(g(h,"SELECT sum(amount) FROM wallet_payouts WHERE state='paid'"),24567);
 assert.equal(g(h,"SELECT sum(fee_hold-change) FROM wallet_payouts WHERE state='paid'"),3);
 assert.equal(g(h,'SELECT sats FROM lifetime_committed')-cap,g(h,'SELECT sum(fee_hold) FROM wallet_payouts'));
});
