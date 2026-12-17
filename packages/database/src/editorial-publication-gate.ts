/**
 * Central deterministic editorial gate for Discord publication.
 * Invoked at the last common step before Discord I/O so no caller
 * (pipeline, catch-up, admin) can bypass freshness / burst / kill-switch rules.
 *
 * Freshness is always evaluated on the *trigger* article that caused the
 * editorial operation — never on an arbitrary caller-supplied date, and never
 * on a stale primary when enriching with a recent article (or the reverse).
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
  | "editorial_burst_suspended"
  | "publication_disabled"
  | "trigger_article_missing"
  | "trigger_article_not_in_folder";

export type EditorialGateResult =
  | {
      readonly action: "allow";
      readonly usefulDate: Date | null;
      readonly triggerArticleId: string | null;
    }
  | {
      readonly action: "reject";
      readonly code: Exclude<
        EditorialGateRejectCode,
        "editorial_burst_suspended" | "publication_disabled"
      >;
      readonly usefulDate: Date | null;
      readonly triggerArticleId: string | null;
    }
  | {
      readonly action: "defer";
      readonly code: "editorial_burst_suspended" | "publication_disabled";
      readonly usefulDate: Date | null;
      readonly triggerArticleId: string | null;
    };

export type EditorialGateConfig = {
  readonly freshnessMaxAgeMs: number;
  readonly missingDatePolicy: FreshnessMissingDatePolicy;
  readonly now?: () => Date;
  /** In-memory burst state for the current process/cycle. Optional. */
  readonly burstGuard?: EditorialBurstGuardState;
  /**
   * Global kill switch. When false, defer (do not permanently reject)
   * all new editorial Discord I/O. Technical resume is also deferred while
   * disabled (safe redeploy posture).
   */
  readonly publicationEnabled?: boolean;
};

export type FolderArticleDateRow = {
  readonly articleId: string;
  readonly role: string;
  readonly publishedAt: Date | null;
  readonly updatedAt: Date | null;
  readonly attachedAt: Date;
};

/**
 * Pick the primary article for publish fallback when no trigger id is given.
 * Prefer role=primary, else earliest attach.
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

/**
 * Resolve the article that must prove freshness for this operation.
 */
export function selectTriggerArticleForFreshness(
  memberships: readonly FolderArticleDateRow[],
  triggerArticleId: string | null | undefined,
  operation: EditorialPublicationOperation,
):
  | { readonly ok: true; readonly article: FolderArticleDateRow | null }
  | {
      readonly ok: false;
      readonly code: "trigger_article_missing" | "trigger_article_not_in_folder";
    } {
  if (operation === "resume_thread") {
    return { ok: true, article: selectPrimaryArticleForFreshness(memberships) };
  }

  if (triggerArticleId !== undefined && triggerArticleId !== null) {
    const trimmed = triggerArticleId.trim();
    if (trimmed.length === 0) {
      return { ok: false, code: "trigger_article_missing" };
    }
    const match = memberships.find((m) => m.articleId === trimmed);
    if (!match) {
      return { ok: false, code: "trigger_article_not_in_folder" };
    }
    return { ok: true, article: match };
  }

  // Enrichment without an explicit trigger is unsafe — refuse.
  if (operation === "enrich") {
    return { ok: false, code: "trigger_article_missing" };
  }

  // Publish without trigger: fall back to primary membership.
  return { ok: true, article: selectPrimaryArticleForFreshness(memberships) };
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
  readonly triggerArticleId?: string | null;
  readonly config: EditorialGateConfig;
}): EditorialGateResult {
  const now = input.config.now?.() ?? new Date();
  const selected = selectTriggerArticleForFreshness(
    input.memberships,
    input.triggerArticleId,
    input.operation,
  );

  if (!selected.ok) {
    return {
      action: "reject",
      code: selected.code,
      usefulDate: null,
      triggerArticleId: input.triggerArticleId ?? null,
    };
  }

  const trigger = selected.article;
  const triggerId = trigger?.articleId ?? null;

  // Kill switch — defer (not permanent reject) so items stay eligible later.
  if (input.config.publicationEnabled === false) {
    return {
      action: "defer",
      code: "publication_disabled",
      usefulDate: trigger?.publishedAt ?? null,
      triggerArticleId: triggerId,
    };
  }

  // Technical repair of an already-sent main message — no new editorial content.
  if (input.operation === "resume_thread") {
    return {
      action: "allow",
      usefulDate: trigger?.publishedAt ?? null,
      triggerArticleId: triggerId,
    };
  }

  const freshness = evaluateArticleFreshness({
    publishedAt: trigger?.publishedAt ?? null,
    feedUpdatedAt: trigger?.updatedAt ?? null,
    now,
    maxAgeMs: input.config.freshnessMaxAgeMs,
    missingDatePolicy: input.config.missingDatePolicy,
  });

  if (!freshness.ok) {
    return {
      action: "reject",
      code: freshness.code as Exclude<FreshnessDecisionCode, "freshness_ok">,
      usefulDate: freshness.effectiveDate,
      triggerArticleId: triggerId,
    };
  }

  if (input.config.burstGuard !== undefined) {
    const burst = evaluateBurstGuard(input.config.burstGuard);
    if (!burst.ok) {
      return {
        action: "defer",
        code: "editorial_burst_suspended",
        usefulDate: freshness.effectiveDate,
        triggerArticleId: triggerId,
      };
    }
  }

  return {
    action: "allow",
    usefulDate: freshness.effectiveDate,
    triggerArticleId: triggerId,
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
  triggerArticleId?: string | null,
): Promise<EditorialGateResult> {
  const memberships = await loadFolderArticleDates(prisma, folderId);
  return evaluateEditorialPublicationGate({
    operation,
    memberships,
    triggerArticleId,
    config,
  });
}
