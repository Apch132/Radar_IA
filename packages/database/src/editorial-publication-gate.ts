/**
 * Central deterministic editorial gate for Discord publication.
 * Invoked at the last common step before Discord I/O so no caller
 * (pipeline, catch-up, admin) can bypass freshness / burst rules.
 *
 * Technical repairs (resume of an already-sent main message → create_thread)
 * are exempt from freshness — they do not emit new editorial content.
 */
import type { PrismaClient } from "@prisma/client";
import {
  evaluateArticleFreshness,
  evaluateBurstGuard,
  recordSuccessfulPublication,
  type EditorialBurstGuardState,
  type FreshnessDecisionCode,
  type FreshnessMissingDatePolicy,
} from "@radar-ia/shared";

export type EditorialPublicationOperation =
  | "publish"
  | "enrich"
  | "resume_thread";

export type EditorialGateRejectCode =
  | FreshnessDecisionCode
  | "editorial_burst_suspended";

export type EditorialGateResult =
  | {
      readonly action: "allow";
      readonly usefulDate: Date | null;
      readonly primaryArticleId: string | null;
    }
  | {
      readonly action: "reject";
      readonly code: Exclude<FreshnessDecisionCode, "freshness_ok">;
      readonly usefulDate: Date | null;
      readonly primaryArticleId: string | null;
    }
  | {
      readonly action: "defer";
      readonly code: "editorial_burst_suspended";
      readonly usefulDate: Date | null;
      readonly primaryArticleId: string | null;
    };

export type EditorialGateConfig = {
  readonly freshnessMaxAgeMs: number;
  readonly missingDatePolicy: FreshnessMissingDatePolicy;
  readonly now?: () => Date;
  /** In-memory burst state for the current process/cycle. Optional. */
  readonly burstGuard?: EditorialBurstGuardState;
};

export type FolderArticleDateRow = {
  readonly articleId: string;
  readonly role: string;
  readonly publishedAt: Date | null;
  readonly updatedAt: Date | null;
  readonly attachedAt: Date;
};

/**
 * Pick the primary article for freshness: role=primary first, else earliest attach.
 */
export function selectPrimaryArticleForFreshness(
  memberships: readonly FolderArticleDateRow[],
): FolderArticleDateRow | null {
  if (memberships.length === 0) {
    return null;
  }
  const primary = memberships.find((m) => m.role === "primary");
  if (primary) {
    return primary;
  }
  return [...memberships].sort(
    (a, b) => a.attachedAt.getTime() - b.attachedAt.getTime(),
  )[0]!;
}

export async function loadFolderArticleDates(
  prisma: PrismaClient,
  folderId: string,
): Promise<FolderArticleDateRow[]> {
  const rows = await prisma.newsFolderArticle.findMany({
    where: { folderId },
    select: {
      articleId: true,
      role: true,
      attachedAt: true,
      article: {
        select: {
          publishedAt: true,
          updatedAt: true,
        },
      },
    },
    orderBy: { attachedAt: "asc" },
  });
  return rows.map((row) => ({
    articleId: row.articleId,
    role: row.role,
    publishedAt: row.article.publishedAt,
    updatedAt: row.article.updatedAt,
    attachedAt: row.attachedAt,
  }));
}

/**
 * Evaluate whether Discord I/O is allowed for this folder/operation.
 * Pure aside from the optional membership loader.
 */
export function evaluateEditorialPublicationGate(input: {
  readonly operation: EditorialPublicationOperation;
  readonly memberships: readonly FolderArticleDateRow[];
  readonly config: EditorialGateConfig;
}): EditorialGateResult {
  const now = input.config.now?.() ?? new Date();
  const primary = selectPrimaryArticleForFreshness(input.memberships);

  // Technical repair of an already-sent main message — no new editorial content.
  if (input.operation === "resume_thread") {
    return {
      action: "allow",
      usefulDate: primary?.publishedAt ?? null,
      primaryArticleId: primary?.articleId ?? null,
    };
  }

  const freshness = evaluateArticleFreshness({
    publishedAt: primary?.publishedAt ?? null,
    feedUpdatedAt: primary?.updatedAt ?? null,
    now,
    maxAgeMs: input.config.freshnessMaxAgeMs,
    missingDatePolicy: input.config.missingDatePolicy,
  });

  if (!freshness.ok) {
    return {
      action: "reject",
      code: freshness.code as Exclude<FreshnessDecisionCode, "freshness_ok">,
      usefulDate: freshness.effectiveDate,
      primaryArticleId: primary?.articleId ?? null,
    };
  }

  if (input.config.burstGuard !== undefined) {
    const burst = evaluateBurstGuard(input.config.burstGuard);
    if (!burst.ok) {
      return {
        action: "defer",
        code: "editorial_burst_suspended",
        usefulDate: freshness.effectiveDate,
        primaryArticleId: primary?.articleId ?? null,
      };
    }
  }

  return {
    action: "allow",
    usefulDate: freshness.effectiveDate,
    primaryArticleId: primary?.articleId ?? null,
  };
}

/** Record a successful Discord emission toward the burst cap. */
export function noteEditorialPublicationSuccess(
  burstGuard: EditorialBurstGuardState | undefined,
): void {
  if (burstGuard !== undefined) {
    recordSuccessfulPublication(burstGuard);
  }
}

export async function evaluateEditorialGateForFolder(
  prisma: PrismaClient,
  folderId: string,
  operation: EditorialPublicationOperation,
  config: EditorialGateConfig,
): Promise<EditorialGateResult> {
  const memberships = await loadFolderArticleDates(prisma, folderId);
  return evaluateEditorialPublicationGate({
    operation,
    memberships,
    config,
  });
}
