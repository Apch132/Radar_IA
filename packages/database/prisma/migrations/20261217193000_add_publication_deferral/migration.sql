-- Additive: temporary publication deferrals (burst / Discord unavailable).
-- Non-destructive — no data rewrite, no volume changes.

CREATE TABLE "PublicationDeferral" (
    "id" TEXT NOT NULL,
    "folderId" TEXT NOT NULL,
    "analysisAttemptId" TEXT,
    "kind" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "triggerArticleId" TEXT,
    "articlePublishedAt" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastDecisionCode" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PublicationDeferral_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PublicationDeferral_status_nextAttemptAt_idx"
ON "PublicationDeferral"("status", "nextAttemptAt");

CREATE INDEX "PublicationDeferral_folderId_status_idx"
ON "PublicationDeferral"("folderId", "status");

CREATE INDEX "PublicationDeferral_expiresAt_idx"
ON "PublicationDeferral"("expiresAt");

-- At most one pending deferral per folder+kind.
CREATE UNIQUE INDEX "PublicationDeferral_folderId_kind_pending_key"
ON "PublicationDeferral"("folderId", "kind")
WHERE "status" = 'pending';

ALTER TABLE "PublicationDeferral"
ADD CONSTRAINT "PublicationDeferral_folderId_fkey"
FOREIGN KEY ("folderId") REFERENCES "NewsFolder"("id")
ON DELETE RESTRICT ON UPDATE CASCADE;
