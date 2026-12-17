import { describe, expect, it } from "vitest";

import {
  evaluateEditorialPublicationGate,
  selectPrimaryArticleForFreshness,
  selectTriggerArticleForFreshness,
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

  it("defers all Discord I/O when publicationEnabled is false", () => {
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
        publicationEnabled: false,
      },
    });
    expect(result.action).toBe("defer");
    if (result.action === "defer") {
      expect(result.code).toBe("publication_disabled");
    }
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

  it("allows enrich of an old dossier with a fresh trigger article", () => {
    const result = evaluateEditorialPublicationGate({
      operation: "enrich",
      triggerArticleId: "new",
      memberships: [
        {
          articleId: "old",
          role: "primary",
          publishedAt: new Date("2025-01-01T00:00:00.000Z"),
          updatedAt: null,
          attachedAt: new Date("2025-01-02T00:00:00.000Z"),
        },
        {
          articleId: "new",
          role: "enrichment",
          publishedAt: new Date("2026-12-16T00:00:00.000Z"),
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
    if (result.action === "allow") {
      expect(result.triggerArticleId).toBe("new");
    }
  });

  it("rejects enrich when the trigger article is historical", () => {
    const result = evaluateEditorialPublicationGate({
      operation: "enrich",
      triggerArticleId: "old",
      memberships: [
        {
          articleId: "recent-primary",
          role: "primary",
          publishedAt: new Date("2026-12-16T00:00:00.000Z"),
          updatedAt: null,
          attachedAt: NOW,
        },
        {
          articleId: "old",
          role: "enrichment",
          publishedAt: new Date("2025-01-01T00:00:00.000Z"),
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
    expect(result.action).toBe("reject");
  });

  it("rejects enrich without trigger article id", () => {
    const result = evaluateEditorialPublicationGate({
      operation: "enrich",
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
      },
    });
    expect(result.action).toBe("reject");
    if (result.action === "reject") {
      expect(result.code).toBe("trigger_article_missing");
    }
  });

  it("rejects trigger article not in folder", () => {
    const selected = selectTriggerArticleForFreshness(
      [
        {
          articleId: "a1",
          role: "primary",
          publishedAt: NOW,
          updatedAt: null,
          attachedAt: NOW,
        },
      ],
      "missing",
      "enrich",
    );
    expect(selected.ok).toBe(false);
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
