import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {recoveryFixture} from './helpers/worker-fixture.mjs'
import {SIGNING_TEXT,shortNpub} from '../src/payout-key.js'

// A signature on each withdrawal (src/payout-key.js proveWithdrawal). "Withdraws" = the
// signed /api/wallet/pay passes every gate and stops at invoice validation (400); a refusal
// is 403 with PAYOUT_KEY_REQUIRED. No mint is reached in this file: the end-to-end melt is
// in worker.test.mjs.
const REFUSED='Sign again with the Nostr account linked to your earnings.'
const sha=s=>createHash('sha256').update(s).digest('hex')
const dump=db=>JSON.stringify({available:db.prepare('SELECT worker,sats FROM wallet_available ORDER BY worker').all(),
 payouts:db.prepare('SELECT * FROM wallet_payouts ORDER BY 1').all(),proofs:db.prepare('SELECT * FROM wallet_proofs ORDER BY 1').all()},(k,v)=>v instanceof Uint8Array?Buffer.from(v).toString('hex'):v)
const frozen=f=>{const before=dump(f.db);return()=>assert.equal(dump(f.db),before)}
let n=0
async function enrolled(f){
 const owner=f.key(),cookie=await f.session(),id=f.workerOf();f.earn(id,'w'+(++n))
 assert.equal(await f.login(cookie,owner),200)
 return {owner,cookie,id}
}
const refused=async r=>{assert.equal(r.status,403);assert.equal((await r.json()).error,REFUSED)}
const payChallenge=async(f,cookie)=>(await f.call('wallet/pay-challenge',cookie,{})).json()
const live=(f,id)=>f.db.prepare("SELECT nonce FROM payout_key_nonce WHERE worker=? AND action='withdraw'").get(id)?.nonce??null

test('a second holder of the same cookie, right after the owner signed in, is refused; the owner\'s signature withdraws',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),intruder=f.key(),check=frozen(f)
 // The cookie holds the owner's fresh sign-in: before this job that alone withdrew.
 const w=await(await f.call('wallet/balance',cookie)).json()
 assert.deepEqual([w.payoutKeySignedIn,w.payoutKeyFresh,w.linkedKey],[true,true,shortNpub(f.hex(owner))])
 assert.equal(w.withdrawalVerified,undefined)
 // The second holder: no signature, then its own key over a challenge it asked for.
 await refused(await f.withdraw(cookie,{secret:null}))
 await refused(await f.withdraw(cookie,{secret:intruder}))
 assert.equal(f.hex(owner),f.db.prepare('SELECT payout_pubkey FROM workers WHERE id=?').get(id).payout_pubkey)
 check()
 assert.equal((await f.withdraw(cookie,{secret:owner})).status,400)
 check()
})

test('each refusal spends nothing and leaves the challenge for the owner\'s own signature',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),b=await enrolled(f),check=frozen(f)
 const t=await payChallenge(f,cookie)
 assert.equal(t.content,SIGNING_TEXT.withdraw)
 assert.deepEqual(t.tags.slice(0,2),[['u','https://test.invalid/api/wallet/pay'],['method','POST']])
 const nonce=t.tags[2][1];assert.equal(live(f,id),nonce)
 const as=(o)=>f.withdraw(cookie,{secret:owner,template:t,...o})
 const change=await(await f.call('payout-key/challenge',cookie,{})).json()
 const save=await(await f.call('recovery/challenge',cookie,{})).json()
 const other=await payChallenge(f,b.cookie)
 const cases={
  'no signature':()=>f.call('wallet/pay',cookie,{invoice:'not-an-invoice'}),
  'another key':()=>as({secret:f.key()}),
  'another invoice in the body':async()=>{const signed=f.sign({...t,tags:[...t.tags,['invoice',sha('invoice-a')]]},owner).event;return f.call('wallet/pay',cookie,{invoice:'invoice-b',event:signed})},
  'another amount':async()=>{const signed=f.sign({...t,tags:[...t.tags,['invoice',sha('x')],['amount','5']]},owner).event;return f.call('wallet/pay',cookie,{invoice:'x',amount:6,event:signed})},
  'no invoice tag':()=>as({edit:e=>({...e,tags:e.tags.slice(0,3)})}),
  'no plain-language text':()=>as({edit:e=>({...e,content:''})}),
  'another text':()=>as({edit:e=>({...e,content:SIGNING_TEXT.change})}),
  'the key change challenge':()=>as({template:change}),
  'the recovery save challenge':()=>as({template:save}),
  'the change route on this challenge':()=>as({edit:e=>({...e,tags:[['u','https://test.invalid/api/payout-key/change'],...e.tags.slice(1)]})}),
  'GET for POST':()=>as({edit:e=>({...e,tags:[e.tags[0],['method','GET'],...e.tags.slice(2)]})}),
  'another worker\'s challenge':()=>as({template:other}),
  'a stale signature':()=>as({edit:e=>({...e,created_at:e.created_at-121})}),
  'no invoice':()=>f.call('wallet/pay',cookie,{event:f.sign({...t,tags:[...t.tags,['invoice',sha('')]]},owner).event}),
 }
 for(const [name,run] of Object.entries(cases)){
  const r=await run();assert.equal(r.status,403,name);assert.equal((await r.json()).error,REFUSED,name)
  assert.equal(live(f,id),nonce,name+': the challenge is still live')
 }
 // b's challenge was not spent by a's attempt either.
 assert.equal(live(f,b.id),other.tags[2][1])
 check()
 // The owner signs the same challenge: through every gate, once.
 const ok=await f.withdraw(cookie,{template:t});assert.equal(ok.status,400)
 assert.equal(live(f,id),null)
 await refused(await f.call('wallet/pay',cookie,ok.sent))
 // A challenge past its deadline.
 const late=await payChallenge(f,cookie)
 f.db.prepare("UPDATE payout_key_nonce SET deadline=? WHERE worker=? AND action='withdraw'").run(Date.now()-1,id)
 await refused(await f.withdraw(cookie,{template:late}))
 // Sign-out and a recovery restore drop the challenge.
 const before=await payChallenge(f,cookie);await f.call('nostr/logout',cookie,{})
 assert.equal(live(f,id),null)
 assert.equal(await f.login(cookie,owner),200);await refused(await f.withdraw(cookie,{template:before}))
 check()
})

test('the withdrawal challenge needs the cookie and the enrolled key\'s sign-in, and the key change and save challenges never serve it',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),stranger=f.key()
 assert.equal((await f.call('wallet/pay-challenge','',{})).status,401)
 await f.call('nostr/logout',cookie,{})
 assert.equal((await f.call('wallet/pay-challenge',cookie,{})).status,401)
 assert.equal(await f.login(cookie,stranger),200)
 assert.equal((await f.call('wallet/pay-challenge',cookie,{})).status,403)
 // Signed in as another key, even the owner's own signature is refused: no path is looser than before.
 const t=await(async()=>{assert.equal(await f.login(cookie,owner),200);const t=await payChallenge(f,cookie);assert.equal(await f.login(cookie,stranger),200);return t})()
 await refused(await f.withdraw(cookie,{secret:owner,template:t}))
 // A key change or save signature cannot be presented as a withdrawal challenge either (one row per action).
 assert.equal(await f.login(cookie,owner),200)
 const change=await(await f.call('payout-key/challenge',cookie,{})).json()
 assert.deepEqual(f.db.prepare('SELECT action FROM payout_key_nonce WHERE worker=? AND nonce IS NOT NULL ORDER BY action').all(id).map(r=>r.action),['change','withdraw'])
 await refused(await f.withdraw(cookie,{template:{...change,content:SIGNING_TEXT.withdraw,tags:[['u','https://test.invalid/api/wallet/pay'],...change.tags.slice(1)]}}))
 // The withdrawal route answers only POST from this origin.
 assert.equal((await f.call('wallet/pay',cookie)).status,404)
})

test('this device\'s key and a signer app, as the server sees them: one challenge, one signature, no second sign-in',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),check=frozen(f)
 const age=ms=>f.db.prepare('UPDATE nostr_login SET until_ms=? WHERE worker=?').run(Date.now()+8*3600000-ms,id)
 // This device holds the linked key: the balance names it, so the screen signs inside the tap.
 assert.equal((await(await f.call('wallet/balance',cookie)).json()).linkedKey,shortNpub(f.hex(owner)))
 // Hours after the sign-in, the Withdraw tap is the challenge and one signature: no confirm step.
 age(3*3600000)
 const w=await(await f.call('wallet/balance',cookie)).json()
 assert.deepEqual([w.payoutKeySignedIn,w.payoutKeyFresh],[true,false])
 assert.equal((await f.withdraw(cookie,{amount:7})).status,400)
 // A signer app approves after a while: still inside the challenge's 120 s, one approval.
 const t=await payChallenge(f,cookie)
 assert.equal((await f.withdraw(cookie,{template:{...t,created_at:t.created_at+100}})).status,400)
 // Past 120 s the approval is stale: refused, and the screen asks again.
 const slow=await payChallenge(f,cookie)
 await refused(await f.withdraw(cookie,{template:{...slow,created_at:slow.created_at-121}}))
 // An expired sign-in: the screen asks to sign in again first.
 f.db.prepare('UPDATE nostr_login SET until_ms=? WHERE worker=?').run(Date.now()-1,id)
 assert.equal((await f.withdraw(cookie,{secret:owner})).status,401)
 check()
})

test('an immediate key change signs the plain-language text: an event without it is refused and records nothing',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),next=f.key()
 const t=await(await f.call('payout-key/challenge',cookie,{})).json()
 assert.equal(t.content,SIGNING_TEXT.change)
 const send=(eventContent,oldContent)=>f.call('payout-key/change',cookie,{event:f.sign({...t,content:eventContent},next).event,
  old:f.sign({...t,content:oldContent,tags:[...t.tags,['p',f.hex(next)]]},owner).event})
 assert.equal((await send('',SIGNING_TEXT.change)).status,403)
 assert.equal((await send(SIGNING_TEXT.change,'')).status,403)
 assert.equal((await send(SIGNING_TEXT.change,SIGNING_TEXT.withdraw)).status,403)
 assert.equal(f.db.prepare('SELECT count(*) n FROM payout_key_changes WHERE worker=?').get(id).n,0)
 const r=await send(SIGNING_TEXT.change,SIGNING_TEXT.change)
 assert.equal(r.status,200);assert.deepEqual(await r.json(),{state:'done'})
 // The texts are plain words: no dash punctuation, never "crypto".
 for(const s of Object.values(SIGNING_TEXT))assert.ok(!/[–—]|crypto/i.test(s),s)
})

test('the balance names the linked account only to a browser signed in with it',async()=>{
 const f=await recoveryFixture(),{owner,cookie}=await enrolled(f)
 assert.equal((await(await f.call('wallet/balance',cookie)).json()).linkedKey,shortNpub(f.hex(owner)))
 // Another key signs in on the same cookie: still signed in, Withdraw not offered, no linked account named.
 assert.equal(await f.login(cookie,f.key()),200)
 const w=await(await f.call('wallet/balance',cookie)).json()
 assert.deepEqual([w.payoutKeyLinked,w.payoutKeySignedIn,w.linkedKey],[true,false,null])
 assert.equal(await f.login(cookie,owner),200)
 assert.equal((await(await f.call('wallet/balance',cookie)).json()).linkedKey,shortNpub(f.hex(owner)))
})

test('two withdrawals sent together with one signed event: exactly one passes the gate',async()=>{
 const f=await recoveryFixture(),{owner,cookie,id}=await enrolled(f),check=frozen(f)
 const t=await payChallenge(f,cookie)
 const data={invoice:'not-an-invoice',event:f.sign({...t,tags:[...t.tags,['invoice',sha('not-an-invoice')]]},owner).event}
 // Both requests read the live challenge before either spends it; the conditional spend lets one through.
 const rs=await Promise.all([f.call('wallet/pay',cookie,data),f.call('wallet/pay',cookie,data)])
 const got=await Promise.all(rs.map(async r=>[r.status,(await r.json()).error]))
 assert.deepEqual(got.map(g=>g[0]).sort(),[400,403])
 assert.equal(got.find(g=>g[0]===403)[1],REFUSED)
 assert.equal(live(f,id),null)
 check()
})

test('migration 0055: a challenge row is for change, save or withdraw, and nothing else',async()=>{
 const f=await recoveryFixture(),{id}=await enrolled(f)
 const put=a=>f.db.prepare('INSERT INTO payout_key_nonce(worker,action,nonce,deadline) VALUES(?,?,?,1)').run(id,a,'n-'+a)
 for(const a of ['change','save','withdraw'])put(a)
 assert.throws(()=>put('pay'),/CHECK/)
})
