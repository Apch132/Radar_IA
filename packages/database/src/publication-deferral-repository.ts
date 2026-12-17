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
  listDuePending(now: Date, take?: number): Promise<PublicationDeferral[]>;
  markReleased(id: string): Promise<PublicationDeferral>;
  markExpired(id: string, code?: string): Promise<PublicationDeferral>;
  cancelPendingForFolder(folderId: string): Promise<number>;
  countPending(): Promise<number>;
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
        return prisma.publicationDeferral.update({
          where: { id: existing.id },
          data: {
            reason: input.reason,
            analysisAttemptId: input.analysisAttemptId ?? existing.analysisAttemptId,
            triggerArticleId:
              input.triggerArticleId ?? existing.triggerArticleId,
            articlePublishedAt:
              input.articlePublishedAt ?? existing.articlePublishedAt,
            nextAttemptAt: input.nextAttemptAt,
            expiresAt: input.expiresAt,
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

    async listDuePending(now, take = 50) {
      return prisma.publicationDeferral.findMany({
        where: {
          status: "pending",
          nextAttemptAt: { lte: now },
          expiresAt: { gt: now },
        },
        orderBy: { nextAttemptAt: "asc" },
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

    async countPending() {
      return prisma.publicationDeferral.count({ where: { status: "pending" } });
    },
  };
}

export type { PublicationDeferral };
export type PublicationDeferralCreateInput = Prisma.PublicationDeferralCreateInput;
