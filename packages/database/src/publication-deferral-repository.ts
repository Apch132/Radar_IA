import type { Prisma, PrismaClient, PublicationDeferral } from "@prisma/client";

export type DeferralKind = "publish" | "enrich";
export type DeferralStatus = "pending" | "released" | "expired" | "cancelled";

export type UpsertDeferralInput = {
  readonly folderId: string;
  readonly kind: DeferralKind;
  readonly reason: string;
  readonly analysisAttemptId?: string | null;
  readonly triggerArticleId?: string | null;
  readonly articlePublishedAt?: Date | null;
  readonly nextAttemptAt: Date;
  readonly expiresAt: Date;
  readonly lastDecisionCode?: string | null;
};

export type PublicationDeferralRepository = {
  upsertPending(input: UpsertDeferralInput): Promise<PublicationDeferral>;
  /** Mark pending rows with expiresAt <= now as expired. */
  expireOverdue(now: Date): Promise<number>;
  listDuePending(now: Date, take?: number): Promise<PublicationDeferral[]>;
  markReleased(id: string): Promise<PublicationDeferral>;
  markExpired(id: string, code?: string): Promise<PublicationDeferral>;
  cancelPendingForFolder(folderId: string): Promise<number>;
  /** Count still-pending (non-expired) deferrals. */
  countPending(now?: Date): Promise<number>;
};

export function createPublicationDeferralRepository(
  prisma: PrismaClient,
): PublicationDeferralRepository {
  return {
    async upsertPending(input) {
      const existing = await prisma.publicationDeferral.findFirst({
        where: {
          folderId: input.folderId,
          kind: input.kind,
          status: "pending",
        },
      });

      if (existing) {
        // Never silently replace a newer pending article with an older one.
        const existingPublished = existing.articlePublishedAt?.getTime() ?? null;
        const incomingPublished = input.articlePublishedAt?.getTime() ?? null;
        const keepExistingArticle =
          existingPublished !== null &&
          incomingPublished !== null &&
          incomingPublished < existingPublished;

        return prisma.publicationDeferral.update({
          where: { id: existing.id },
          data: {
            reason: input.reason,
            analysisAttemptId: keepExistingArticle
              ? existing.analysisAttemptId
              : (input.analysisAttemptId ?? existing.analysisAttemptId),
            triggerArticleId: keepExistingArticle
              ? existing.triggerArticleId
              : (input.triggerArticleId ?? existing.triggerArticleId),
            articlePublishedAt: keepExistingArticle
              ? existing.articlePublishedAt
              : (input.articlePublishedAt ?? existing.articlePublishedAt),
            nextAttemptAt: input.nextAttemptAt,
            // Extend expiry on re-defer so legitimate items stay eligible.
            expiresAt:
              input.expiresAt.getTime() > existing.expiresAt.getTime()
                ? input.expiresAt
                : existing.expiresAt,
            lastDecisionCode:
              input.lastDecisionCode ?? existing.lastDecisionCode,
            attempts: existing.attempts + 1,
          },
        });
      }

      return prisma.publicationDeferral.create({
        data: {
          folderId: input.folderId,
          kind: input.kind,
          reason: input.reason,
          status: "pending",
          analysisAttemptId: input.analysisAttemptId ?? null,
          triggerArticleId: input.triggerArticleId ?? null,
          articlePublishedAt: input.articlePublishedAt ?? null,
          nextAttemptAt: input.nextAttemptAt,
          expiresAt: input.expiresAt,
          attempts: 0,
          lastDecisionCode: input.lastDecisionCode ?? null,
        },
      });
    },

    async expireOverdue(now) {
      const result = await prisma.publicationDeferral.updateMany({
        where: {
          status: "pending",
          expiresAt: { lte: now },
        },
        data: {
          status: "expired",
          lastDecisionCode: "deferral_ttl_expired",
        },
      });
      return result.count;
    },

    async listDuePending(now, take = 50) {
      await this.expireOverdue(now);
      return prisma.publicationDeferral.findMany({
        where: {
          status: "pending",
          nextAttemptAt: { lte: now },
          expiresAt: { gt: now },
        },
        orderBy: [{ nextAttemptAt: "asc" }, { createdAt: "asc" }],
        take,
      });
    },

    async markReleased(id) {
      return prisma.publicationDeferral.update({
        where: { id },
        data: { status: "released" },
      });
    },

    async markExpired(id, code) {
      return prisma.publicationDeferral.update({
        where: { id },
        data: {
          status: "expired",
          ...(code !== undefined ? { lastDecisionCode: code } : {}),
        },
      });
    },

    async cancelPendingForFolder(folderId) {
      const result = await prisma.publicationDeferral.updateMany({
        where: { folderId, status: "pending" },
        data: { status: "cancelled" },
      });
      return result.count;
    },

    async countPending(now) {
      if (now !== undefined) {
        await this.expireOverdue(now);
      }
      return prisma.publicationDeferral.count({
        where: {
          status: "pending",
          ...(now !== undefined ? { expiresAt: { gt: now } } : {}),
        },
      });
    },
  };
}

export type { PublicationDeferral };
export type PublicationDeferralCreateInput = Prisma.PublicationDeferralCreateInput;
