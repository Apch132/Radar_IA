-- Additive: mark Discord-accepted / PG-unconfirmed publication attempts.
-- Enables reconcile-without-resend. No data rewrite, no deletes.

ALTER TYPE "PublicationAttemptStatus" ADD VALUE IF NOT EXISTS 'uncertain';
