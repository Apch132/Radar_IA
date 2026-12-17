import { describe, expect, it } from "vitest";

import {
  evaluateEditorialPublicationGate,
  selectPrimaryArticleForFreshness,
} from "./editorial-publication-gate.js";
import { createEditorialBurstGuard } from "@radar-ia/shared";

const NOW = new Date("2026-12-17T12:00:00.000Z");

describe("editorial publication gate", () => {
  it("allows resume_thread as technical repair without freshness", () => {
    const result = evaluateEditorialPublicationGate({
      operation: "resume_thread",
      memberships: [
        {
          articleId: "a1",
          role: "primary",
          publishedAt: new Date("2024-01-01T00:00:00.000Z"),
          updatedAt: null,
          attachedAt: NOW,
        },
      ],
      config: {
        freshnessMaxAgeMs: 7 * 24 * 60 * 60_000,
        missingDatePolicy: "reject",
        now: () => NOW,
      },
    });
    expect(result.action).toBe("allow");
  });

  it("rejects historical publish using primary article publishedAt", () => {
    const result = evaluateEditorialPublicationGate({
      operation: "publish",
      memberships: [
        {
          articleId: "hist",
          role: "primary",
          publishedAt: new Date("2025-02-27T00:00:00.000Z"),
          updatedAt: new Date("2026-12-17T10:00:00.000Z"),
          attachedAt: NOW,
        },
      ],
      config: {
        freshnessMaxAgeMs: 7 * 24 * 60 * 60_000,
        missingDatePolicy: "reject",
        now: () => NOW,
      },
    });
    expect(result.action).toBe("reject");
    if (result.action === "reject") {
      expect(result.code).toBe("freshness_updated_only");
    }
  });

  it("defers when burst guard is exhausted", () => {
    const burst = createEditorialBurstGuard(1);
    burst.publicationsThisCycle = 1;
    burst.suspended = true;
    const result = evaluateEditorialPublicationGate({
      operation: "publish",
      memberships: [
        {
          articleId: "a1",
          role: "primary",
          publishedAt: new Date("2026-12-16T00:00:00.000Z"),
          updatedAt: null,
          attachedAt: NOW,
        },
      ],
      config: {
        freshnessMaxAgeMs: 7 * 24 * 60 * 60_000,
        missingDatePolicy: "reject",
        now: () => NOW,
        burstGuard: burst,
      },
    });
    expect(result.action).toBe("defer");
  });

  it("selects primary membership over enrichment", () => {
    const selected = selectPrimaryArticleForFreshness([
      {
        articleId: "enrich",
        role: "enrichment",
        publishedAt: new Date("2026-12-16T00:00:00.000Z"),
        updatedAt: null,
        attachedAt: NOW,
      },
      {
        articleId: "primary",
        role: "primary",
        publishedAt: new Date("2025-01-01T00:00:00.000Z"),
        updatedAt: null,
        attachedAt: new Date("2026-12-10T00:00:00.000Z"),
      },
    ]);
    expect(selected?.articleId).toBe("primary");
  });
});
