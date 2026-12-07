import {testimonialTracking} from './impression-tracking.js';
import {fundingState} from './campaign-pay.js';
import {rewardSettlements} from './reward-settlements.js';
import {keyChangesAdmin} from './payout-key.js';

const jobId = /^(?:caracas-posters|first-impressions|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const statuses = ['all','open','in_progress','in_review','completed','awaiting_funding','needs_review','removed'];
const pageSize = 20;
// Pending submissions span job states, including open campaigns and partially filled video jobs.
const matches = "(?='all' OR state=? OR (?='needs_review' AND review>0) OR (?='removed' AND removed=1))";

// Only published marketplace task titles enter the catalog. Drafts are counted separately.
const catalog = `WITH
 settings AS (SELECT ? AS campaign,? AS slots,? AS unit),
 marketplace AS (
  SELECT task,COUNT(DISTINCT worker) AS participants,
   COUNT(submitted) AS submitted,
   SUM(state='submitted') AS review,
   SUM(state='accepted') AS approved,
   SUM(state='rejected') AS rejected
  FROM market_attempts GROUP BY task
 ),
 poster AS (
  SELECT COUNT(*) AS submitted,
   SUM(state IN ('checking','review','pass')) AS review,
   SUM(state='approved') AS approved,
   SUM(state='rejected') AS rejected,
   MAX(uploaded) AS last_activity
  FROM caracas_captures
 ),
 testimonials AS (
  SELECT COUNT(*) AS submitted,
   SUM(state='pending') AS review,
   SUM(state='accepted') AS approved,
   SUM(state='declined') AS rejected,
   MAX(at) AS last_activity
  FROM impression_answers
 ),
 jobs AS (
  SELECT t.id,t.title,'posted:'||t.id AS mission,
   CASE WHEN t.poster IS NULL THEN 'marketplace' ELSE 'poster_job' END AS kind,
   CASE t.state WHEN 'claimed' THEN 'in_progress' WHEN 'submitted' THEN 'in_review'
    WHEN 'completed' THEN 'completed' ELSE CASE WHEN rm.task IS NULL THEN 'open' ELSE 'removed' END END AS state,
   (rm.task IS NOT NULL) AS removed,
   t.published AS date,d.amount AS fundedSats,1 AS fundedSlots,
   COALESCE(m.participants,0) AS participants,COALESCE(m.submitted,0) AS submitted,
   COALESCE(m.review,0) AS review,COALESCE(m.approved,0) AS approved,COALESCE(m.rejected,0) AS rejected
  FROM market_tasks t JOIN market_deposits d ON d.task=t.id AND d.state='funded'
  LEFT JOIN market_removals rm ON rm.task=t.id LEFT JOIN marketplace m ON m.task=t.id WHERE t.state!='draft'
  UNION ALL
  SELECT 'caracas-posters','Coloca un afiche por la libertad de los presos políticos','campaign:caracas-50-v1','campaign',
   CASE WHEN COALESCE(p.approved,0)>=j.poster_goal THEN 'completed'
    WHEN COALESCE(p.approved,0)>=MIN(j.poster_goal,f.slots) THEN 'awaiting_funding'
    WHEN p.submitted-COALESCE(p.rejected,0)>=MIN(j.poster_goal,f.slots) THEN 'in_review' ELSE 'open' END,0,
   COALESCE(p.last_activity,(SELECT created FROM bundle_deposits LIMIT 1)),
   MIN(j.poster_goal,f.slots)*f.unit,MIN(j.poster_goal,f.slots),(SELECT COUNT(*) FROM caracas_members),
   p.submitted,COALESCE(p.review,0),COALESCE(p.approved,0),COALESCE(p.rejected,0)
  FROM poster p CROSS JOIN caracas_job j CROSS JOIN settings f WHERE j.id=1 AND f.campaign=1
  UNION ALL
  SELECT 'first-impressions','Task 2 · Record a video testimonial','leo:impressions','testimonials',
   CASE WHEN COALESCE(i.approved,0)>=5 THEN 'completed'
    WHEN d.state IS NOT 'funded' THEN 'awaiting_funding'
    WHEN i.submitted-COALESCE(i.rejected,0)>=5 THEN 'in_review' ELSE 'open' END,0,
   COALESCE(i.last_activity,p.quoted),CASE WHEN d.state='funded' THEN d.amount ELSE 0 END,
   CASE WHEN d.state='funded' THEN 5 ELSE 0 END,i.submitted,
   i.submitted,COALESCE(i.review,0),COALESCE(i.approved,0),COALESCE(i.rejected,0)
  FROM testimonials i CROSS JOIN impression_price p LEFT JOIN impression_deposit d
   ON d.task='leo-impressions-v1' WHERE p.id=1
 ),
 ${rewardSettlements},
 reward_totals AS (
  SELECT mission,SUM(amount) AS creditedSats,SUM(withdrawn) AS withdrawnSats
  FROM resolved_rewards WHERE mission IN (SELECT mission FROM jobs) GROUP BY mission
 ),
 report AS (
  SELECT j.id,j.title,j.kind,j.state,j.removed,j.date,j.fundedSats,j.fundedSlots,j.participants,j.submitted,
   j.review,j.approved,j.rejected,COALESCE(r.creditedSats,0) AS creditedSats,COALESCE(r.withdrawnSats,0) AS withdrawnSats
  FROM jobs j LEFT JOIN reward_totals r ON r.mission=j.mission
 )
`;

async function earningsSetupProgress(db) {
 const baseline=await db.prepare('SELECT captured_at FROM earnings_setup_baseline WHERE id=1').first();
 if(!baseline)return null;
 return db.prepare(`
  WITH progress AS (
   SELECT
    (EXISTS(SELECT 1 FROM nostr_login n WHERE n.worker=c.worker AND n.pubkey IS NOT NULL)
      OR EXISTS(SELECT 1 FROM map_reviewer_login m WHERE m.worker=c.worker AND m.pubkey IS NOT NULL)) AS signed,
    EXISTS(SELECT 1 FROM wallet_payouts p WHERE p.worker=c.worker AND p.state='paid' AND p.updated>=?) AS withdrew
   FROM earnings_setup_cohort c
  )
  SELECT count(*) AS total,
   coalesce(sum(signed),0) AS signedIn,
   count(*)-coalesce(sum(signed),0) AS needsSetup,
   coalesce(sum(withdrew),0) AS withdrew
  FROM progress
 `).bind(baseline.captured_at).first();
}

export async function jobAdmin(env, params, fail) {
 const id = params.get('job');
 const filter = params.get('filter') ?? 'all';
 const page = Number(params.get('page') ?? '1');
 if ((id !== null && !jobId.test(id)) || !statuses.includes(filter) ||
     !Number.isSafeInteger(page) || page < 1 || page > 10000) fail(400,'Invalid job dashboard selection.');
 const campaign = env.CAMPAIGN_ENABLED === '1';
 const funding = campaign ? await fundingState(env) : null;
 const unit = funding?.status === 'funded' ? funding.unitSats : 0;
 const slots = unit > 0 ? Math.floor(funding.totalSats / unit) : 0;
 const common = [Number(campaign), slots, unit || 0];
 const db = env.DB;
 if (id !== null) {
  const job = await db.prepare(catalog + 'SELECT * FROM report WHERE id=?').bind(...common,id).first();
  if (!job) fail(404,'Job unavailable.');
  return id==='first-impressions'?{job,testimonialTracking:await testimonialTracking(db)}:{job};
 }
 const [[metrics, list], tracking, earningsSetup, keyChanges] = await Promise.all([db.batch([
  db.prepare(catalog + `SELECT COUNT(*) AS jobs,COALESCE(SUM(state='open'),0) AS open,
   COALESCE(SUM(state='in_progress'),0) AS inProgress,COALESCE(SUM(state='completed'),0) AS completed,
   (SELECT COUNT(*) FROM market_tasks WHERE state='draft') AS drafts,
   COALESCE(SUM(state='awaiting_funding'),0) AS awaitingFunding,
   COALESCE(SUM(review),0) AS toReview,COALESCE(SUM(fundedSats),0) AS fundedSats,
   COALESCE(SUM(creditedSats),0) AS creditedSats,COALESCE(SUM(withdrawnSats),0) AS withdrawnSats,
   COALESCE(SUM(${matches}),0) AS filteredCount FROM report`).bind(...common,filter,filter,filter,filter),
  db.prepare(catalog + `SELECT * FROM report WHERE ${matches}
   ORDER BY date DESC,id LIMIT ? OFFSET ?`).bind(...common,filter,filter,filter,filter,pageSize,(page-1)*pageSize)
 ]),testimonialTracking(db),earningsSetupProgress(db),keyChangesAdmin(db)]);
 return {summary:metrics.results[0],jobs:list.results,filter,page,pageSize,testimonialTracking:tracking,earningsSetup,keyChanges};
}

// Keep the hold, evidence and any active work intact. INSERT..SELECT and the
// unique task key make retries and simultaneous deletes safe.
export async function removeMarketJob(db, id, admin, fail) {
 if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) fail(400,'Only posted marketplace jobs can be deleted here.');
 const record = await db.prepare(`INSERT INTO market_removals(task,at,admin)
   SELECT t.id,?,? FROM market_tasks t JOIN market_deposits d ON d.task=t.id
   WHERE t.id=? AND t.state!='draft' AND d.state='funded'
   ON CONFLICT(task) DO NOTHING RETURNING task`).bind(Date.now(),admin,id).first();
 if (!record && !await db.prepare('SELECT task FROM market_removals WHERE task=?').bind(id).first()) fail(404,'Job unavailable.');
 return {removed:true};
}
