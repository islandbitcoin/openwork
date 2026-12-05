import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import worker from '../src/worker.js'
import {marketWork} from '../src/market-work.js'
import {tierOf,weekOf,nickname,POSTER_WEEKLY_CAP,MARKET_WEEKLY_CAP} from '../src/league.js'

const DAY=86400000,WEEK=7*DAY,origin='https://test.invalid'
function fixture({beforeMigration}={}){
 const d=new DatabaseSync(':memory:')
 const pending=fs.readdirSync(new URL('../migrations',import.meta.url)).filter(x=>x.endsWith('.sql')).sort()
 const migrate=before=>{while(pending.length&&(!before||pending[0]<before))d.exec(fs.readFileSync(new URL('../migrations/'+pending.shift(),import.meta.url),'utf8'))}
 migrate(beforeMigration)
 const db={async batch(q){d.exec('BEGIN');try{const out=[];for(const s of q)out.push(await s.run());d.exec('COMMIT');return out}catch(e){d.exec('ROLLBACK');throw e}},prepare(sql){const s=d.prepare(sql);const b=(...v)=>({bind:b,first:async k=>{const row=s.get(...v);return k?(row?.[k]??null):row||null},all:async()=>({results:s.all(...v)}),run:async()=>({meta:{changes:s.run(...v.map(x=>x instanceof ArrayBuffer?new Uint8Array(x):x)).changes}})});return b()}}
 const env={DB:db,REVIEW_TOKEN:'test-only'}
 // A worker with a known session cookie.
 const person=()=>{const id=randomUUID(),token=randomUUID().replaceAll('-','')+randomUUID().replaceAll('-','');d.prepare('INSERT INTO workers(id,token_hash,created) VALUES(?,?,?)').run(id,createHash('sha256').update(token).digest('hex'),Date.now());d.prepare('INSERT INTO nostr_login(worker,deadline,pubkey,until_ms) VALUES(?,0,?,?)').run(id,'a'.repeat(64),Date.now()+3600000);return {id,cookie:'ow_session='+token}}
 const spectator=person()
 const call=async(path,{who,body,foreign}={})=>{const r=await worker.fetch(new Request(origin+'/api/'+path,{method:body?'POST':'GET',headers:{cookie:who?.cookie||(/^league|^ranks/.test(path)?spectator.cookie:''),origin:foreign?'https://other.invalid':origin,'content-type':'application/json'},body:body?JSON.stringify(body):undefined}),env);const text=await r.text();return {status:r.status,o:JSON.parse(text),text}}
 // One of OpenWork's own missions, accepted at a given time.
 d.exec("UPDATE missions SET budget=5000")
 const accept=(w,mission,at)=>{const id=randomUUID();d.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES(?,?,?,(SELECT reward FROM missions WHERE id=?),?,'{}',?)").run(id,w.id,mission,mission,at,id);d.prepare("UPDATE submissions SET state='accepted',reviewed=? WHERE id=?").run(at,id);return id}
 // A prepaid task on the board, funded the way market-work.test.mjs funds one.
 d.exec("INSERT INTO wallet_keysets(id,unit,input_fee_ppk,keys,added) VALUES('fake-keys','sat',0,'{}',0)")
 const post=(owner,{reward=1,poster=null}={})=>{const id=randomUUID()
  d.prepare("INSERT INTO market_tasks(id,owner,title,details,reward,state,created,request_key,poster) VALUES(?,?,'Task','Details',?,'draft',0,?,?)").run(id,owner.id,reward,id,poster?JSON.stringify(poster):null)
  d.prepare("INSERT INTO market_deposits(task,amount,state,quote_enc,invoice,payment_hash,expiry,created) VALUES(?,?,'open','sealed',?,?,1,0)").run(id,reward,id,id)
  d.prepare("UPDATE market_deposits SET state='minting',outputs_enc='test' WHERE task=?").run(id)
  for(let n=1;n<=reward;n*=2)if(n&reward)d.prepare("INSERT INTO wallet_proofs(y,keyset,amount,enc,origin) VALUES(?,'fake-keys',?,'test',?)").run(randomUUID().replaceAll('-','').padEnd(66,'0'),n,'market:'+id)
  d.prepare("UPDATE market_deposits SET state='funded' WHERE task=?").run(id)
  return id}
 const work=async(task,action,who,data)=>{const req=new Request(origin+'/api/market/'+task+'/'+action,{method:action==='work'?'GET':'POST',headers:{origin}})
  try{return await marketWork(req,env,{id:who.id,payoutsReady:async()=>true,body:async()=>data??{},json:o=>({status:200,o}),fail:(status,msg)=>{throw Object.assign(Error(msg),{status})}},task,action)}catch(e){if(!e.status)throw e;return {status:e.status,o:{error:e.message}}}}
 const done=async(task,owner,w)=>{await work(task,'claim',w);const v=await work(task,'submit',w,{text:'Done.'});return (await work(task,'review',owner,{submission:v.o.submission.id,decision:'accept'})).o}
 return {d,env,person,call,accept,post,work,done,migrate}
}

test('Tiers keep the plan badges at 50, 250 and 1,000 book pages (20 XP each)',()=>{
 assert.deepEqual([0,999,1000,4999,5000,20000,99999].map(x=>tierOf(x).name),['Novice','Novice','Archivist','Archivist','Curator','Luminary','Luminary'])
 assert.deepEqual(tierOf(750),{name:'Novice',icon:'✳',at:0,next:{name:'Archivist',at:1000},toGo:250,progress:0.75})
 assert.equal(tierOf(25000).next,null);assert.equal(tierOf(25000).progress,1)
 // Weeks start on Monday 00:00 UTC.
 assert.equal(weekOf(Date.parse('2026-11-30T00:00:00Z')),weekOf(Date.parse('2026-12-06T23:59:59Z')))
 assert.equal(weekOf(Date.parse('2026-11-30T00:00:00Z')),weekOf(Date.parse('2026-11-29T23:59:59Z'))+1)
})

test('League and You count only accepted work, hide names by default and cap XP per poster per week',async()=>{
 const {d,call,person,accept,post,done,work}=fixture(),now=Date.now(),week=weekOf(now)
 const owner=person(),a=person(),b=person(),c=person()
 // Nothing accepted yet.
 assert.deepEqual((await call('league')).o.rows,[]);assert.deepEqual((await call('ranks')).o,[])
 const guest=(await call('me')).o;assert.equal(guest.signedIn,false);assert.equal(guest.tier.name,'Novice');assert.equal(guest.skills.length,8)

 // a: three accepted place photos on three days in a row; b: one last week; a declined or pending one never counts.
 const aTimes=[now,now-DAY,now-2*DAY];for(const t of aTimes)accept(a,'place',t)
 accept(b,'place',now-WEEK)
 d.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES(?,?,'place',10,?,'{}',?)").run(randomUUID(),b.id,now,randomUUID())
 // c: 20 tasks from one poster at 20 XP each (20 sats each). Only POSTER_WEEKLY_CAP of the 400 counts this week.
 for(let i=0;i<20;i++)await done(post(owner,{reward:20}),owner,c)
 assert.equal(d.prepare("SELECT sum(xp) AS n FROM xp_events WHERE worker=?").get(c.id).n,400)
 // A poster cannot work their own task, so it never adds XP.
 assert.equal((await work(post(owner),'claim',owner)).status,403)

 const aWeek=aTimes.filter(t=>weekOf(t)===week).length*10
 const league=await call('league',{who:a})
 assert.equal(league.status,200);assert.equal(league.o.posterWeeklyCap,POSTER_WEEKLY_CAP)
 assert.deepEqual(league.o.rows,[
  {rank:1,name:'A Novice',tier:'Novice',icon:'✳',xp:POSTER_WEEKLY_CAP},
  {rank:2,name:'You',tier:'Novice',icon:'✳',xp:aWeek,me:true}])
 assert.deepEqual(league.o.me,{rank:2,xp:aWeek,of:2,toNext:POSTER_WEEKLY_CAP-aWeek+1,nextRank:1,tied:false,toTop3:0})
 assert.deepEqual((await call('league',{who:c})).o.me,{rank:1,xp:POSTER_WEEKLY_CAP,of:2,toNext:0,nextRank:null,tied:false,toTop3:0})
 // Last week's board has b, and never shows worker ids.
 const last=await call('league?week=1')
 assert.ok(last.o.rows.some(r=>r.xp>=10&&r.name==='A Novice'))
 for(const w of [owner,a,b,c])for(const x of [league.text,last.text,(await call('ranks')).text])assert.ok(!x.includes(w.id.slice(0,8)))
 assert.equal((await call('league?week=53')).status,400);assert.equal((await call('league?week=-1')).status,400)
 // All time: c 300 (capped), a 30, b 10.
 assert.deepEqual((await call('ranks')).o.map(r=>r.xp),[POSTER_WEEKLY_CAP,30,10])

 // You page.
 const you=(await call('me',{who:a})).o
 assert.equal(you.signedIn,true);assert.equal(you.xp.total,30);assert.equal(you.xp.week,aWeek)
 assert.deepEqual(you.streak,{days:3,today:true});assert.equal(you.shownAs,'A Novice')
 assert.deepEqual(you.rank.allTime,{rank:2,xp:30,of:3,toNext:POSTER_WEEKLY_CAP-30+1,nextRank:1,tied:false,toTop3:0})
 assert.equal(you.work.places,3);assert.equal(you.tier.toGo,970)
 assert.deepEqual(you.skills.filter(s=>s.count).map(s=>[s.name,s.count,s.earned]),[['Photography',3,false],['Local knowledge',3,false]])
 const cYou=(await call('me',{who:c})).o
 assert.equal(cYou.work.tasks,20);assert.ok(cYou.skills.find(s=>s.name==='General field work').earned)
 assert.equal((await call('me',{who:b})).o.streak.days,0)
 // The poster's side of You: 20 completed, and the one they tried to claim themselves is still live.
 assert.deepEqual((await call('me',{who:owner})).o.posted,{drafts:0,live:1,completed:20})

 // Names: hidden until the worker turns theirs on. Handles are unique without regard to case.
 assert.equal((await call('me',{body:{handle:'maya_scans'}})).status,401)
 assert.equal((await call('me',{who:c,body:{handle:'maya_scans'},foreign:true})).status,403)
 assert.equal((await call('me',{who:c,body:{showName:true}})).status,400)
 assert.equal((await call('me',{who:c,body:{handle:'no spaces'}})).status,400)
 assert.equal((await call('me',{who:c,body:{handle:'Archivist'}})).status,409)
 const set=await call('me',{who:c,body:{handle:'maya_scans'}})
 assert.equal(set.status,200);assert.equal(set.o.handle,'maya_scans');assert.equal(set.o.shownAs,'A Novice');assert.equal(set.o.alias,null);assert.equal(set.o.showNickname,false)
 assert.equal((await call('league',{who:a})).o.rows[0].name,'A Novice')
 assert.equal((await call('league',{who:c})).o.rows[0].name,'You')
 assert.equal((await call('me',{who:a,body:{handle:'MAYA_SCANS'}})).status,409)
 assert.equal((await call('me',{who:c,body:{showName:true}})).o.shownAs,'maya_scans')
 const named=(await call('league',{who:a})).o.rows[0];assert.equal(named.name,'maya_scans');assert.equal(named.alias,undefined)
 assert.equal((await call('me',{who:c})).o.alias,null)
 // Clearing the handle hides the name again.
 const cleared=await call('me',{who:c,body:{handle:null,showName:false}})
 assert.equal(cleared.o.handle,null);assert.equal((await call('ranks')).o[0].name,'A Novice');assert.equal((await call('ranks')).o[0].alias,undefined)
})

test('Migrating keeps saved handles and requires explicit nickname consent on every leaderboard',async()=>{
 const {d,person,accept,call,migrate}=fixture({beforeMigration:'0048.sql'})
 const hidden=person(),named=person(),now=Date.now()
 // Two real profiles and two weeks of accepted work already exist before the new preference.
 const save=d.prepare('INSERT INTO worker_profiles(worker,handle,show_name,updated) VALUES(?,?,?,?)')
 save.run(hidden.id,'PrivateHandle',0,now);save.run(named.id,'PublicHandle',1,now)
 for(const at of [now,now-WEEK]){accept(hidden,'place',at);accept(named,'place',at);accept(named,'place',at)}
 migrate()
 const newWorker=person()
 const fresh=(await call('me',{who:newWorker})).o
 assert.equal(fresh.showNickname,false);assert.equal(fresh.alias,null)
 const firstChoice=await call('me',{who:newWorker,body:{showNickname:true}})
 assert.equal(firstChoice.status,200);assert.equal(firstChoice.o.handle,null);assert.deepEqual(firstChoice.o.alias,await nickname(newWorker.id))
 const anon={name:'A Novice',tier:'Novice',icon:'✳'},alias=await nickname(hidden.id)
 const checkBoards=async(expected,who)=>{
  for(const [path,unit] of [['league',10],['league?week=1',10],['ranks',20]]){
   const {o,status}=await call(path,{who});assert.equal(status,200)
   const rows=path==='ranks'?o:o.rows
   assert.deepEqual(rows,[{...anon,name:'PublicHandle',rank:1,xp:2*unit},{...anon,...expected,rank:2,xp:unit}])
  }
 }
 const privateMe=async(showName,showNickname)=>{
  const {o}=await call('me',{who:hidden})
  assert.equal(o.handle,'PrivateHandle');assert.equal(o.showName,showName);assert.equal(o.showNickname,showNickname)
  assert.deepEqual(o.alias,showNickname?alias:null);assert.deepEqual(o.xp,{total:20,week:10})
 }
 const set=async body=>assert.equal((await call('me',{who:hidden,body})).status,200)
 await privateMe(false,false);await checkBoards({});await checkBoards({name:'You',me:true},hidden)
 assert.equal((await call('me',{who:named})).o.showNickname,false)
 assert.equal((await call('me',{body:{showNickname:true}})).status,401)
 assert.equal((await call('me',{who:hidden,body:{showNickname:true},foreign:true})).status,403)
 for(const invalid of [null,0,'false',{}])assert.equal((await call('me',{who:hidden,body:{showNickname:invalid}})).status,400)
 assert.equal((await call('me',{who:hidden,body:{showName:true,showNickname:true}})).status,400)
 await checkBoards({})
 await set({showNickname:true});await privateMe(false,true);await checkBoards({alias});await checkBoards({name:'You',alias,me:true},hidden)
 await set({showNickname:false});await privateMe(false,false);await checkBoards({})
 // Editing other fields cannot opt the worker back in. Showing a handle or nickname replaces the other choice.
 await set({handle:'PrivateHandle'});await checkBoards({})
 await set({showNickname:true});await set({showName:true});await privateMe(true,false);await checkBoards({name:'PrivateHandle'})
 await set({showNickname:true});await privateMe(false,true);await checkBoards({alias})
 await set({showName:false,showNickname:false});await privateMe(false,false);await checkBoards({})
 // Database constraints cover future writers as well as this API.
 assert.throws(()=>d.prepare('UPDATE worker_profiles SET show_nickname=1 WHERE worker=?').run(named.id),/CHECK/)
 assert.throws(()=>d.prepare('UPDATE worker_profiles SET show_nickname=2 WHERE worker=?').run(hidden.id),/CHECK/)
})

test('Nicknames are stable, bilingual and different for different workers',async()=>{
 const ids=Array.from({length:200},(_,i)=>'nickname-fixture-'+i),names=await Promise.all(ids.map(nickname))
 assert.deepEqual(await nickname(ids[0]),names[0])
 for(const n of names){assert.match(n.en,/^[A-Z][a-z]+ [A-Z][a-z]+ [1-9][0-9]$/);assert.match(n.es,/^\S+ \S+ [1-9][0-9]$/);assert.equal(n.en.slice(-2),n.es.slice(-2));assert.ok(n.emoji)}
 assert.ok(new Set(names.map(n=>n.en)).size>=198,'almost no repeats among 200 workers')
})

async function approveTwoPosters({d,post,work},owner,w,reward){
 const task=post(owner,{reward,poster:{count:2}})
 await work(task,'claim',w)
 const attempt=d.prepare("SELECT id,created FROM market_attempts WHERE task=?").get(task),t=Date.now()
 for(let i=0;i<2;i++)d.prepare("INSERT INTO market_placements(id,attempt,digest,lat,lng,accuracy,taken,uploaded,permitted,jpeg) VALUES(?,?,?,10,?,5,?,?,1,?)").run(randomUUID(),attempt.id,createHash('sha256').update(String(i)).digest('hex'),10+i/100,t,t,new Uint8Array(32))
 const v=await work(task,'submit',w,{text:'Both posters are up.'})
 assert.equal(v.status,200);assert.equal((await work(task,'review',owner,{submission:v.o.submission.id,decision:'accept'})).status,200)
}

test('The bilingual guide example awards 5 XP total for a two-poster job paying 5 sats',async()=>{
 const f=fixture(),owner=f.person(),w=f.person()
 await approveTwoPosters(f,owner,w,5)
 const me=(await f.call('me',{who:w})).o
 assert.equal(me.work.posters,2);assert.equal(me.xp.total,5)
})

test('Poster placements and campaign credits count once per photo and stay under the poster cap',async()=>{
 const f=fixture(),{d,person,call}=f,owner=person(),w=person()
 await approveTwoPosters(f,owner,w,20)
 assert.deepEqual({...d.prepare("SELECT source,xp,pieces FROM xp_events WHERE worker=?").get(w.id)},{source:'poster',xp:20,pieces:2})
 // The campaign's own funding is tested elsewhere; here only how a credit reads as XP.
 d.exec('DROP TRIGGER campaign_credit_guard;DROP TRIGGER campaign_apply_credit')
 d.prepare('INSERT INTO caracas_members(worker,joined) VALUES(?,1)').run(w.id)
 d.prepare("INSERT INTO caracas_captures(id,worker,state,taken,uploaded,digest,ai_consent) VALUES('cap1',?,'approved',1,1,'digest1',1)").run(w.id)
 d.prepare('INSERT INTO campaign_credit(capture,worker,at) VALUES(?,?,?)').run('cap1',w.id,Date.now())
 const me=(await call('me',{who:w})).o
 assert.equal(me.xp.total,30);assert.equal(me.work.posters,3)
 assert.deepEqual(me.skills.filter(s=>s.count).map(s=>s.name),['Photography','Public notices and records'])
 // A requester earns nothing from their own campaign's credits (Venezuela, venue or room).
 d.prepare('UPDATE caracas_job SET owner=? WHERE id=1').run(w.id)
 assert.equal((await call('me',{who:w})).o.xp.total,20)
 assert.equal(d.prepare("SELECT count(*) AS n FROM xp_events WHERE worker=? AND source='campaign'").get(w.id).n,0)
})

test('Market XP is bounded by the sats paid, and by one weekly cap across all posters',async()=>{
 const {d,person,post,done,call}=fixture(),w=person(),cheap=person()
 // 15 one-sat tasks are worth 15 XP, not 300.
 const owner=person();for(let i=0;i<15;i++)await done(post(owner,{reward:1}),owner,cheap)
 assert.equal((await call('me',{who:cheap})).o.xp.week,15)
 // Four poster accounts each give w their full POSTER_WEEKLY_CAP in one week: only MARKET_WEEKLY_CAP counts.
 const posters=[person(),person(),person(),person()]
 for(const p of posters)for(let i=0;i<POSTER_WEEKLY_CAP/20;i++)await done(post(p,{reward:20}),p,w)
 assert.equal(d.prepare('SELECT sum(xp) AS n FROM xp_events WHERE worker=?').get(w.id).n,4*POSTER_WEEKLY_CAP)
 assert.ok(MARKET_WEEKLY_CAP<4*POSTER_WEEKLY_CAP)
 const me=(await call('me',{who:w})).o
 assert.equal(me.xp.week,MARKET_WEEKLY_CAP);assert.equal(me.xp.total,MARKET_WEEKLY_CAP)
 const lg=(await call('league',{who:w})).o
 assert.equal(lg.marketWeeklyCap,MARKET_WEEKLY_CAP);assert.equal(lg.me.xp,MARKET_WEEKLY_CAP)
 // OpenWork's own missions are not poster XP, so they still count on top of the cap.
 d.exec("UPDATE missions SET budget=5000")
 const id=randomUUID(),now=Date.now();d.prepare("INSERT INTO submissions(id,worker,mission,amount,stamp,body,hash) VALUES(?,?,'place',(SELECT reward FROM missions WHERE id='place'),?,'{}',?)").run(id,w.id,now,id);d.prepare("UPDATE submissions SET state='accepted',reviewed=? WHERE id=?").run(now,id)
 assert.equal((await call('me',{who:w})).o.xp.week,MARKET_WEEKLY_CAP+10)
})

test('Standing names the rank to pass beyond the top 50, and a shared #1 is a tie',async()=>{
 const {d,person,accept,call}=fixture(),now=Date.now()
 // Only how the board reads is tested here: lift the mission budget and the pilot's lifetime reward limit.
 d.exec('UPDATE missions SET budget=1000000;DROP TRIGGER reward_cap')
 // Worker k has k accepted place photos (10 XP each), so 55 distinct ranks.
 const ws=[];for(let k=1;k<=55;k++){const w=person();ws.push(w);for(let i=0;i<k;i++)accept(w,'place',now)}
 const low=(await call('league',{who:ws[0]})).o
 assert.equal(low.rows.length,50);assert.equal(low.rows.at(-1).rank,50)
 assert.deepEqual(low.me,{rank:55,xp:10,of:55,toNext:11,nextRank:54,tied:false,toTop3:521})
 // Two workers tie at the top: both are #1, and neither is told they lead.
 // ws[53] has 540 XP and ws[54] 550: both reach 560.
 accept(ws[53],'place',now);accept(ws[53],'place',now);accept(ws[54],'place',now)
 const [x,y]=[(await call('league',{who:ws[53]})).o.me,(await call('league',{who:ws[54]})).o.me]
 assert.deepEqual([x.rank,x.xp,x.tied,x.nextRank],[1,560,true,null]);assert.deepEqual([y.rank,y.xp,y.tied,y.nextRank],[1,560,true,null])
 assert.equal((await call('league',{who:ws[52]})).o.me.tied,false)
})


test('personal wallet balance, withdrawal and reconciliation require an active Nostr sign-in on the same worker session',async()=>{
 const {d,env,person,call}=fixture(),worker=person(),elsewhere=person();
 d.prepare('DELETE FROM nostr_login WHERE worker=?').run(worker.id);
 env.LIVE_PAYMENTS='on';
 for(const who of [undefined,worker]){
  for(const [route,body] of [['balance',undefined],['pay',{}],['reconcile',{}]]){
   assert.equal((await call('wallet/'+route,{who,body})).status,401)
  }
 }
 const result=await call('wallet/balance',{who:elsewhere});
 assert.equal(result.status,200);assert.equal(result.o.available,0);
 d.prepare('UPDATE nostr_login SET until_ms=0 WHERE worker=?').run(elsewhere.id);
 assert.equal((await call('wallet/balance',{who:elsewhere})).status,401)
});
