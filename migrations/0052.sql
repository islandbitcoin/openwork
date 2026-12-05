-- A new browser credential signs out every Nostr grant and challenge of that worker.
-- Rows are kept with their pubkey, so the historical signer stays on record.
CREATE TRIGGER revoke_logins_after_token_rotation
AFTER UPDATE OF token_hash ON workers WHEN OLD.token_hash IS NOT NEW.token_hash BEGIN
 UPDATE nostr_login SET nonce=NULL,deadline=0,until_ms=0 WHERE worker=NEW.id;
 UPDATE map_reviewer_login SET nonce=NULL,deadline=0,until_ms=0 WHERE worker=NEW.id;
 UPDATE reviewer_login SET nonce=NULL,deadline=0,until_ms=0 WHERE worker=NEW.id;
END;
