import { describe, expect, it } from "vitest";

import {
  DEFAULT_EDITORIAL_FRESHNESS_MAX_AGE_MS,
  evaluateArticleFreshness,
  isFreshnessRejectionCode,
} from "./editorial-freshness.js";

const NOW = new Date("2026-12-17T12:00:00.000Z");

describe("evaluateArticleFreshness", () => {
  it("accepts a recent legitimate article", () => {
    const result = evaluateArticleFreshness({
      publishedAt: "2026-12-16T10:00:00.000Z",
      now: NOW,
    });
    expect(result.ok).toBe(true);
    expect(result.code).toBe("freshness_ok");
    expect(result.ageMs).toBeLessThan(DEFAULT_EDITORIAL_FRESHNESS_MAX_AGE_MS);
  });

  it("rejects an old article newly collected", () => {
    const result = evaluateArticleFreshness({
      publishedAt: "2025-02-27T00:00:00.000Z",
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("freshness_stale");
    expect(result.effectiveDate?.toISOString()).toBe(
      "2025-02-27T00:00:00.000Z",
    );
  });

  it("rejects an old article that was only modified recently", () => {
    const result = evaluateArticleFreshness({
      publishedAt: "2024-05-01T00:00:00.000Z",
      feedUpdatedAt: "2026-12-17T08:00:00.000Z",
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("freshness_updated_only");
  });

  it("rejects articles without a reliable date by default", () => {
    const result = evaluateArticleFreshness({
      publishedAt: null,
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("freshness_missing_date");
  });

  it("rejects invalid date strings", () => {
    const result = evaluateArticleFreshness({
      publishedAt: "not-a-date",
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("freshness_invalid_date");
  });

  it("rejects far-future publication dates", () => {
    const result = evaluateArticleFreshness({
      publishedAt: "2027-06-01T00:00:00.000Z",
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("freshness_future_date");
  });

  it("accepts a recent article about an old product/model", () => {
    const result = evaluateArticleFreshness({
      publishedAt: "2026-12-15T18:00:00.000Z",
      now: NOW,
      // Title is irrelevant to the gate — date alone decides.
    });
    expect(result.ok).toBe(true);
    expect(result.code).toBe("freshness_ok");
  });

  it("never treats collection-time as novelty (caller must omit it)", () => {
    // Gate API has no collectedAt/createdAt — only publishedAt + feedUpdatedAt.
    const result = evaluateArticleFreshness({
      publishedAt: "2023-01-01T00:00:00.000Z",
      feedUpdatedAt: null,
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("freshness_stale");
  });

  it("allows missing dates only when policy is allow", () => {
    const result = evaluateArticleFreshness({
      publishedAt: null,
      missingDatePolicy: "allow",
      now: NOW,
    });
    expect(result.ok).toBe(true);
    expect(result.code).toBe("freshness_ok");
  });

  it("rejects undated items that only have a recent feedUpdatedAt", () => {
    const result = evaluateArticleFreshness({
      publishedAt: null,
      feedUpdatedAt: "2026-12-17T10:00:00.000Z",
      missingDatePolicy: "allow",
      now: NOW,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("freshness_updated_only");
  });

  it("respects a custom maxAgeMs window", () => {
    const result = evaluateArticleFreshness({
      publishedAt: "2026-12-10T12:00:00.000Z",
      now: NOW,
      maxAgeMs: 3 * 24 * 60 * 60_000,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("freshness_stale");
  });

  it("classifies rejection codes", () => {
    expect(isFreshnessRejectionCode("freshness_stale")).toBe(true);
    expect(isFreshnessRejectionCode("freshness_ok")).toBe(false);
  });
});
