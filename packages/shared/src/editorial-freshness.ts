/**
 * Deterministic editorial freshness gate (LLM-independent).
 *
 * Novelty is derived from the article's original publication date only.
 * Collection / insertion / Prisma timestamps must never prove freshness.
 * A recent feed `updatedAt` on an old article does not authorize publication.
 */

/** Default max age for Radar IA: 7 days. */
export const DEFAULT_EDITORIAL_FRESHNESS_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/** Max clock skew tolerated for "future" publication dates. */
export const DEFAULT_EDITORIAL_FUTURE_SKEW_MS = 60 * 60_000;

export type FreshnessMissingDatePolicy = "reject" | "allow";

export type FreshnessDecisionCode =
  | "freshness_ok"
  | "freshness_stale"
  | "freshness_missing_date"
  | "freshness_invalid_date"
  | "freshness_future_date"
  | "freshness_updated_only";

export type EditorialFreshnessInput = {
  /** Original article publication date (RSS pubDate / Atom published). */
  readonly publishedAt?: Date | string | null;
  /**
   * Feed item update timestamp. Never authorizes novelty by itself when
   * `publishedAt` is stale or missing.
   */
  readonly feedUpdatedAt?: Date | string | null;
  readonly now?: Date;
  readonly maxAgeMs?: number;
  readonly futureSkewMs?: number;
  readonly missingDatePolicy?: FreshnessMissingDatePolicy;
};

export type EditorialFreshnessResult = {
  readonly ok: boolean;
  readonly code: FreshnessDecisionCode;
  /** Effective date used for the age check, when parseable. */
  readonly effectiveDate: Date | null;
  /** Age in ms relative to `now`, or null when unknown. */
  readonly ageMs: number | null;
  readonly maxAgeMs: number;
};

function parseDate(value: Date | string | null | undefined): Date | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Evaluate whether an article is fresh enough for analysis / Discord work.
 * Pure and side-effect free.
 */
export function evaluateArticleFreshness(
  input: EditorialFreshnessInput,
): EditorialFreshnessResult {
  const now = input.now ?? new Date();
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_EDITORIAL_FRESHNESS_MAX_AGE_MS;
  const futureSkewMs = input.futureSkewMs ?? DEFAULT_EDITORIAL_FUTURE_SKEW_MS;
  const missingDatePolicy = input.missingDatePolicy ?? "reject";

  const publishedAt = parseDate(input.publishedAt);
  const feedUpdatedAt = parseDate(input.feedUpdatedAt);

  if (input.publishedAt !== undefined && input.publishedAt !== null) {
    if (publishedAt === null) {
      return {
        ok: false,
        code: "freshness_invalid_date",
        effectiveDate: null,
        ageMs: null,
        maxAgeMs,
      };
    }
  }

  if (publishedAt === null) {
    // Recent feed update alone must not unlock publication of undated items.
    if (feedUpdatedAt !== null) {
      return {
        ok: false,
        code: "freshness_updated_only",
        effectiveDate: null,
        ageMs: null,
        maxAgeMs,
      };
    }
    if (missingDatePolicy === "allow") {
      return {
        ok: true,
        code: "freshness_ok",
        effectiveDate: null,
        ageMs: null,
        maxAgeMs,
      };
    }
    return {
      ok: false,
      code: "freshness_missing_date",
      effectiveDate: null,
      ageMs: null,
      maxAgeMs,
    };
  }

  const ageMs = now.getTime() - publishedAt.getTime();
  if (ageMs < -futureSkewMs) {
    return {
      ok: false,
      code: "freshness_future_date",
      effectiveDate: publishedAt,
      ageMs,
      maxAgeMs,
    };
  }

  if (ageMs > maxAgeMs) {
    // Even if feedUpdatedAt is recent, an old publishedAt stays stale.
    if (feedUpdatedAt !== null && now.getTime() - feedUpdatedAt.getTime() <= maxAgeMs) {
      return {
        ok: false,
        code: "freshness_updated_only",
        effectiveDate: publishedAt,
        ageMs,
        maxAgeMs,
      };
    }
    return {
      ok: false,
      code: "freshness_stale",
      effectiveDate: publishedAt,
      ageMs,
      maxAgeMs,
    };
  }

  return {
    ok: true,
    code: "freshness_ok",
    effectiveDate: publishedAt,
    ageMs: Math.max(0, ageMs),
    maxAgeMs,
  };
}

/** Motive codes persisted on MatchingDecision for rejected freshness. */
export const FRESHNESS_REJECTION_MOTIVE_CODES: ReadonlySet<string> = new Set([
  "freshness_stale",
  "freshness_missing_date",
  "freshness_invalid_date",
  "freshness_future_date",
  "freshness_updated_only",
]);

export function isFreshnessRejectionCode(
  code: string,
): code is Exclude<FreshnessDecisionCode, "freshness_ok"> {
  return FRESHNESS_REJECTION_MOTIVE_CODES.has(code);
}
