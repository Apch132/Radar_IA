-- Treat `uncertain` as an active attempt status for idempotency uniqueness.
-- Prevents a second reserved row while a Discord-sent-but-unpersisted attempt exists.

DROP INDEX IF EXISTS "PublicationAttempt_idempotencyKey_active_key";

CREATE UNIQUE INDEX "PublicationAttempt_idempotencyKey_active_key"
ON "PublicationAttempt"("idempotencyKey")
WHERE "status" IN ('reserved', 'uncertain', 'succeeded');
