-- Changing the withdrawal key (follows step I, migration 0054).
-- A worker's enrolled payout key changes only through a recorded request:
--  'now'  the enrolled key holds a fresh personal sign-in and the new key signs;
--         the key changes in the same statement.
--  'wait' any holder of the worker's cookie, signing with the new key; the key
--         changes 14 days later by the database clock, unless the enrolled key
--         signs in (cancelled) or an admin stops it (stopped) first.
-- Times are milliseconds. "now" in the triggers is unixepoch()*1000, the
-- database clock; 14 days = 1209600000; 8h-5min = 28500000 (a personal grant
-- lasts 8 hours, src/payout-access.js SIGN_IN_GRANT_MS, so a grant that ends
-- more than 7h55m from now was written in the last five minutes).
-- No IF NOT EXISTS: a second apply fails on the first statement. No existing
-- row is changed. The guard keep_enrolled_payout_key keeps its name and message.
CREATE TABLE payout_key_changes(
 id INTEGER PRIMARY KEY AUTOINCREMENT CHECK(id>0),
 worker TEXT NOT NULL REFERENCES workers(id),
 kind TEXT NOT NULL CHECK(kind IN('now','wait')),
 old_pubkey TEXT NOT NULL CHECK(length(old_pubkey)=64 AND old_pubkey NOT GLOB '*[^0-9a-f]*'),
 new_pubkey TEXT NOT NULL CHECK(length(new_pubkey)=64 AND new_pubkey NOT GLOB '*[^0-9a-f]*' AND new_pubkey!=old_pubkey),
 requested_ms INTEGER NOT NULL CHECK(typeof(requested_ms)='integer'),
 due_ms INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN('waiting','done','cancelled','stopped')),
 ended_ms INTEGER CHECK(ended_ms IS NULL OR typeof(ended_ms)='integer'),
 ended_by TEXT CHECK(ended_by IN('old_key','admin')),
 stopped_by TEXT REFERENCES workers(id),
 CHECK((kind='now' AND due_ms=requested_ms AND state='done') OR (kind='wait' AND due_ms=requested_ms+1209600000)),
 CHECK((state='waiting')=(ended_ms IS NULL)),
 CHECK((state='cancelled')=(ended_by IS 'old_key')),
 CHECK((state='stopped')=(ended_by IS 'admin')),
 CHECK((state='stopped')=(stopped_by IS NOT NULL))
);
CREATE UNIQUE INDEX one_waiting_payout_key_change ON payout_key_changes(worker) WHERE state='waiting';
CREATE INDEX payout_key_changes_by_worker ON payout_key_changes(worker,id);
CREATE INDEX payout_key_changes_due ON payout_key_changes(due_ms) WHERE state='waiting';
CREATE INDEX payout_key_changes_by_old_key ON payout_key_changes(old_pubkey) WHERE state='waiting';
-- One challenge per worker and action, like nostr_login's nonce: 'change' for a
-- key change, 'save' for a recovery code on an enrolled account, 'withdraw' for
-- one withdrawal. A challenge made for one action never serves another.
CREATE TABLE payout_key_nonce(worker TEXT NOT NULL REFERENCES workers(id),action TEXT NOT NULL CHECK(action IN('change','save','withdraw')),
 nonce TEXT,deadline INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(worker,action));
-- Cookies replaced by a recovery restore, so the old browser can be told.
CREATE TABLE retired_sessions(token_hash TEXT PRIMARY KEY,worker TEXT NOT NULL REFERENCES workers(id),at INTEGER NOT NULL);

-- A request names the enrolled key as its old key and a different new key, one
-- waits at a time, it is dated within a minute of the database clock, a given id
-- is above every earlier id of the worker (the guard reads the latest row by id;
-- NEW.id is -1 when none is given), a 'wait' is paused for 14 days after a cancel
-- or stop, and a 'now' needs a fresh personal sign-in of the enrolled key
-- (nostr_login only; reviewer sign-ins never count).
CREATE TRIGGER check_payout_key_change BEFORE INSERT ON payout_key_changes BEGIN
 SELECT RAISE(ABORT,'old key mismatch') WHERE (SELECT payout_pubkey FROM workers WHERE id=NEW.worker) IS NOT NEW.old_pubkey;
 SELECT RAISE(ABORT,'key change to the same key') WHERE NEW.new_pubkey IS NEW.old_pubkey;
 SELECT RAISE(ABORT,'key change already waiting') WHERE EXISTS(SELECT 1 FROM payout_key_changes WHERE worker=NEW.worker AND state='waiting');
 SELECT RAISE(ABORT,'key change out of order') WHERE NEW.id IS NOT -1 AND NEW.id<=(SELECT coalesce(max(id),0) FROM payout_key_changes WHERE worker=NEW.worker);
 SELECT RAISE(ABORT,'key change in the future') WHERE NEW.requested_ms>unixepoch()*1000+60000;
 SELECT RAISE(ABORT,'key change in the past') WHERE NEW.kind='wait' AND NEW.requested_ms<unixepoch()*1000-60000;
 SELECT RAISE(ABORT,'key change must wait') WHERE NEW.kind='wait' AND NEW.state IS NOT 'waiting';
 SELECT RAISE(ABORT,'key change paused') WHERE NEW.kind='wait' AND EXISTS(SELECT 1 FROM payout_key_changes WHERE worker=NEW.worker AND state IN('cancelled','stopped') AND ended_ms>unixepoch()*1000-1209600000);
 SELECT RAISE(ABORT,'old key must sign') WHERE NEW.kind='now' AND NOT EXISTS(SELECT 1 FROM nostr_login WHERE worker=NEW.worker AND pubkey=NEW.old_pubkey AND until_ms>unixepoch()*1000+28500000);
END;
CREATE TRIGGER apply_payout_key_change_now AFTER INSERT ON payout_key_changes WHEN NEW.state='done' BEGIN
 UPDATE workers SET payout_pubkey=NEW.new_pubkey WHERE id=NEW.worker;
END;
-- A request row is fixed once written, except its one move out of 'waiting'.
-- It completes only when due, and is cancelled or stopped only before then.
CREATE TRIGGER keep_payout_key_change_record BEFORE UPDATE ON payout_key_changes BEGIN
 SELECT RAISE(ABORT,'key change record is fixed') WHERE OLD.state!='waiting'
  OR NEW.id IS NOT OLD.id OR NEW.worker IS NOT OLD.worker OR NEW.kind IS NOT OLD.kind
  OR NEW.old_pubkey IS NOT OLD.old_pubkey OR NEW.new_pubkey IS NOT OLD.new_pubkey
  OR NEW.requested_ms IS NOT OLD.requested_ms OR NEW.due_ms IS NOT OLD.due_ms;
 SELECT RAISE(ABORT,'key change not due') WHERE NEW.state='done' AND OLD.due_ms>unixepoch()*1000;
 SELECT RAISE(ABORT,'key change is due') WHERE NEW.state IN('cancelled','stopped') AND OLD.due_ms<=unixepoch()*1000;
 SELECT RAISE(ABORT,'old key mismatch') WHERE NEW.state='done' AND (SELECT payout_pubkey FROM workers WHERE id=OLD.worker) IS NOT OLD.old_pubkey;
END;
CREATE TRIGGER apply_payout_key_change AFTER UPDATE OF state ON payout_key_changes WHEN OLD.state='waiting' AND NEW.state='done' BEGIN
 UPDATE workers SET payout_pubkey=NEW.new_pubkey WHERE id=NEW.worker;
END;
CREATE TRIGGER keep_payout_key_changes BEFORE DELETE ON payout_key_changes BEGIN
 SELECT RAISE(ABORT,'key change records are kept');
END;

-- The guard from 0054, now with one way through: the worker's latest request is
-- 'done' and names exactly this old and new key. Once applied, the current key
-- is that row's new key, so the row never authorizes a second change. Replaced
-- in this order so a guard exists after every statement.
CREATE TRIGGER payout_key_guard_0055 BEFORE UPDATE OF payout_pubkey ON workers
WHEN OLD.payout_pubkey IS NOT NULL AND NEW.payout_pubkey IS NOT OLD.payout_pubkey
 AND NOT EXISTS(SELECT 1 FROM payout_key_changes c WHERE c.id=(SELECT max(id) FROM payout_key_changes WHERE worker=OLD.id)
  AND c.state='done' AND c.old_pubkey=OLD.payout_pubkey AND c.new_pubkey IS NEW.payout_pubkey)
BEGIN SELECT RAISE(ABORT,'payout key already enrolled'); END;
DROP TRIGGER keep_enrolled_payout_key;
CREATE TRIGGER keep_enrolled_payout_key BEFORE UPDATE OF payout_pubkey ON workers
WHEN OLD.payout_pubkey IS NOT NULL AND NEW.payout_pubkey IS NOT OLD.payout_pubkey
 AND NOT EXISTS(SELECT 1 FROM payout_key_changes c WHERE c.id=(SELECT max(id) FROM payout_key_changes WHERE worker=OLD.id)
  AND c.state='done' AND c.old_pubkey=OLD.payout_pubkey AND c.new_pubkey IS NEW.payout_pubkey)
BEGIN SELECT RAISE(ABORT,'payout key already enrolled'); END;
DROP TRIGGER payout_key_guard_0055;

-- A personal sign-in first completes a matured request, then, if the signer is
-- the enrolled key, cancels a request that is not yet due. One wins, never both.
CREATE TRIGGER payout_key_change_on_sign_in AFTER UPDATE OF pubkey ON nostr_login WHEN NEW.pubkey IS NOT NULL BEGIN
 UPDATE payout_key_changes SET state='done',ended_ms=unixepoch()*1000 WHERE worker=NEW.worker AND state='waiting' AND due_ms<=unixepoch()*1000;
 UPDATE payout_key_changes SET state='cancelled',ended_ms=unixepoch()*1000,ended_by='old_key'
  WHERE worker=NEW.worker AND state='waiting' AND old_pubkey=NEW.pubkey AND due_ms>unixepoch()*1000
   AND old_pubkey=(SELECT payout_pubkey FROM workers WHERE id=NEW.worker);
END;
-- A recovery restore rotates the cookie: remember the old one and drop any
-- key-change challenge (0052 already revokes every sign-in grant).
CREATE TRIGGER retire_session_after_token_rotation AFTER UPDATE OF token_hash ON workers WHEN OLD.token_hash IS NOT NEW.token_hash BEGIN
 INSERT OR IGNORE INTO retired_sessions(token_hash,worker,at) VALUES(OLD.token_hash,OLD.id,unixepoch()*1000);
 UPDATE payout_key_nonce SET nonce=NULL,deadline=0 WHERE worker=NEW.id;
END;
