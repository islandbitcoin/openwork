-- Step E (audit H4): storage budgets for unpaid attachments, and drafts that expire.
-- LIMITS, all in this file (bytes): 20 GB shared; 1.8 GB per requester for attachments;
-- 900 MB per requester for video (19.1 GB shared, leaving room for both staging parts
-- and the assembled object); 15 open drafts per requester. Expiry (7 days) is in
-- src/market.js, expireUnpaidDrafts.
-- Draft expiry is permanent. Never expire a draft with a payment receipt.
CREATE TABLE market_expired_drafts(task TEXT PRIMARY KEY REFERENCES market_tasks(id));
CREATE TRIGGER prevent_expired_draft_deposits BEFORE INSERT ON market_deposits
WHEN EXISTS(SELECT 1 FROM market_expired_drafts WHERE task=NEW.task)
BEGIN SELECT RAISE(ABORT,'draft expired'); END;
-- Drafts saved before this migration never saw the seven-day notice. Their seven
-- days count from the moment this file is applied: a draft expires only when both
-- its creation and this start time are older than seven days. One row, never updated.
CREATE TABLE market_draft_expiry_start(id INTEGER PRIMARY KEY CHECK(id=1),at INTEGER NOT NULL);
INSERT INTO market_draft_expiry_start(id,at) VALUES(1,unixepoch()*1000);
ALTER TABLE market_file_staging ADD COLUMN owner TEXT REFERENCES workers(id);
ALTER TABLE market_file_staging ADD COLUMN bytes INTEGER NOT NULL DEFAULT 0;

CREATE VIEW market_unpaid_storage AS
 SELECT t.id,t.owner,coalesce(f.size,length(t.attachment),0) AS bytes
 FROM market_tasks t LEFT JOIN market_task_files f ON f.task=t.id
 WHERE t.state='draft'
 UNION ALL SELECT id,owner,bytes FROM market_file_staging WHERE owner IS NOT NULL
 UNION ALL SELECT id,owner,bytes FROM market_video_uploads;

CREATE TRIGGER limit_market_attachment_reservation BEFORE INSERT ON market_file_staging
WHEN NEW.owner IS NOT NULL BEGIN
 SELECT CASE WHEN NEW.bytes+coalesce((SELECT sum(bytes) FROM market_unpaid_storage),0)>20000000000
 OR NEW.bytes+coalesce((SELECT sum(bytes) FROM market_unpaid_storage WHERE owner=NEW.owner),0)>1800000000
 THEN RAISE(ABORT,'draft storage limit') END;
END;
CREATE TRIGGER limit_market_video_reservation BEFORE INSERT ON market_video_uploads
WHEN NOT EXISTS(SELECT 1 FROM market_video_uploads WHERE owner=NEW.owner AND request_key=NEW.request_key AND state!='discard') BEGIN
 SELECT CASE WHEN NEW.bytes+coalesce((SELECT sum(bytes) FROM market_unpaid_storage),0)>19100000000
 OR NEW.bytes+coalesce((SELECT sum(bytes) FROM market_unpaid_storage WHERE owner=NEW.owner),0)>900000000
 THEN RAISE(ABORT,'draft storage limit') END;
END;
-- Planner organizers stage up to 1,000 file-free drafts per campaign in one batch
-- (src/planner-api.js handoff, its own caps). Their 'planner:' owner is server-made.
CREATE TRIGGER limit_market_drafts BEFORE INSERT ON market_tasks WHEN NEW.state='draft' AND NEW.owner NOT LIKE 'planner:%' BEGIN
 SELECT CASE WHEN (SELECT count(*) FROM market_tasks t WHERE t.owner=NEW.owner AND t.state='draft'
 AND NOT EXISTS(SELECT 1 FROM market_expired_drafts e WHERE e.task=t.id))>=15
 OR (NEW.attachment IS NOT NULL AND
 (length(NEW.attachment)+coalesce((SELECT sum(bytes) FROM market_unpaid_storage WHERE owner=NEW.owner),0)>1800000000
 OR length(NEW.attachment)+coalesce((SELECT sum(bytes) FROM market_unpaid_storage),0)>20000000000))
 THEN RAISE(ABORT,'draft storage limit') END;
END;
