-- Step I (audit H1): bind withdrawals to one enrolled payout key.
-- The balance belongs to the worker row (the browser credential). This column
-- names the one Nostr key that may authorize a withdrawal of it.
ALTER TABLE workers ADD COLUMN payout_pubkey TEXT;

-- One-time backfill from the signer already on record: the personal sign-in,
-- else the task-map reviewer sign-in. Migration 0052 keeps pubkey when it
-- signs a worker out (UPDATE, not DELETE), so recovered workers keep theirs.
-- Campaign reviewer sign-ins (reviewer_login) are not used. Workers with no
-- signer on record stay NULL and enroll on their first personal sign-in.
UPDATE workers SET payout_pubkey=coalesce(
 (SELECT pubkey FROM nostr_login WHERE worker=workers.id),
 (SELECT pubkey FROM map_reviewer_login WHERE worker=workers.id)
);

-- An enrolled key never changes: no code path and no direct UPDATE.
-- Changing an enrolled key is out of scope; it needs a new migration.
CREATE TRIGGER keep_enrolled_payout_key BEFORE UPDATE OF payout_pubkey ON workers
WHEN OLD.payout_pubkey IS NOT NULL AND NEW.payout_pubkey IS NOT OLD.payout_pubkey
BEGIN SELECT RAISE(ABORT,'payout key already enrolled'); END;

-- Enrollment: the first personal sign-in (src/reviewer.js sets nostr_login.pubkey
-- only after a valid signature) enrolls its key when none is enrolled. A personal
-- sign-in needs the worker's cookie, which only the original browser or a
-- recovery restore holds. Reviewer sign-ins write other tables and never enroll.
CREATE TRIGGER enroll_payout_key_after_sign_in
AFTER UPDATE OF pubkey ON nostr_login WHEN NEW.pubkey IS NOT NULL BEGIN
 UPDATE workers SET payout_pubkey=NEW.pubkey WHERE id=NEW.worker AND payout_pubkey IS NULL;
END;
