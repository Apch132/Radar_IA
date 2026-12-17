/**
 * Real PostgreSQL + real publication orchestrator: EDITORIAL_PUBLICATION_ENABLED=false.
 * Discord adapter is simulated (no network). Collect/match/analyse stay allowed;
 * publish / enrich / resume must defer with zero Discord I/O.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";

import { createPublicationOrchestrator } from "./publication-orchestrator.js";
import type { DiscordPublicationPort } from "./publication-orchestration-types.js";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://radar:radar_test@localhost:5432/radar_ia_test";

const GUILD = "123456789012345678";
const CHANNEL = "234567890123456789";

describe("editorial kill switch (postgres)", () => {
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  let dbReady = false;

  beforeAll(async () => {
    try {
      await prisma.$connect();
      await prisma.$queryRaw`SELECT 1`;
      dbReady = true;
    } catch (error) {
      console.warn(
        "[skip] postgres unavailable for kill-switch tests:",
        error instanceof Error ? error.message : error,
      );
      dbReady = false;
    }
  });

  afterAll(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });

  async function seedFreshFolder(suffix: string) {
    const folder = await prisma.newsFolder.create({
      data: {
        title: `Kill switch ${suffix}`,
        status: "open",
        lastActivityAt: new Date(),
      },
    });
    const article = await prisma.normalizedArticle.create({
      data: {
        sourceId: "openai-news",
        sourceTier: "S",
        externalId: `ks-${suffix}-${Date.now()}`,
        title: "Fresh kill-switch article",
        url: `https://example.com/ks-${suffix}-${Date.now()}`,
        publishedAt: new Date(),
        summary: "Fresh",
        content: "Fresh content",
        categories: ["ai"],
        feedFormat: "rss",
      },
    });
    await prisma.newsFolderArticle.create({
      data: {
        folderId: folder.id,
        articleId: article.id,
        role: "primary",
      },
    });
    const analysis = await prisma.analysisAttempt.create({
      data: {
        folderId: folder.id,
        aggregateFingerprint: "b".repeat(64),
        attemptNumber: 1,
        validationStatus: "accepted",
        proposalOrigin: "deterministic_fallback",
        proposal: {
          summary: "Fresh kill-switch summary for Discord.",
          classification: {
            primaryCategory: "model_release",
            secondaryCategories: [],
            announcementNature: "launch",
          },
          scoring: {
            relevance: 80,
            impact: 80,
            novelty: 80,
            confidence: 80,
          },
          entities: ["OpenAI"],
          proposedFacts: [],
          editorialProposal: {
            publishWorthiness: "medium",
            suggestedChannelRole: "veille_pertinente",
          },
          rationale: "test",
        },
        backendScoring: {
          effectiveRelevance: 80,
          effectiveImpact: 80,
          composite: 75,
          bestSourceTier: "S",
          tierMultiplier: 1,
        },
        droppedFacts: [],
        publicationDecision: "publish",
      },
    });
    return { folder, article, analysis };
  }

  function mockDiscord(): DiscordPublicationPort & {
    calls: {
      sendMainMessage: number;
      startThread: number;
      sendThreadMessage: number;
      unarchiveThreadIfNeeded: number;
    };
  } {
    const calls = {
      sendMainMessage: 0,
      startThread: 0,
      sendThreadMessage: 0,
      unarchiveThreadIfNeeded: 0,
    };
    return {
      calls,
      sendMainMessage: vi.fn(async () => {
        calls.sendMainMessage += 1;
        return { messageId: "111222333444555666" };
      }),
      startThread: vi.fn(async () => {
        calls.startThread += 1;
        return { threadId: "222333444555666777" };
      }),
      unarchiveThreadIfNeeded: vi.fn(async () => {
        calls.unarchiveThreadIfNeeded += 1;
      }),
      sendThreadMessage: vi.fn(async () => {
        calls.sendThreadMessage += 1;
        return { messageId: "333444555666777888" };
      }),
    };
  }

  it("blocks publish / enrich / resume while keeping folder + analysis intact", async ({
    skip,
  }) => {
    if (!dbReady) {
      skip();
      return;
    }
    const { folder, article, analysis } = await seedFreshFolder("off");
    const discord = mockDiscord();
    const orchestrator = createPublicationOrchestrator(prisma, {
      discordPort: discord,
      resolveChannelId: () => CHANNEL,
      guildId: GUILD,
      editorialPublicationEnabled: false,
      enforceEditorialGate: true,
      executionHolderId: "kill-switch-holder",
    });

    const publish = await orchestrator.process({
      folderId: folder.id,
      decision: "publish",
      analysisAttemptId: analysis.id,
      channelHint: "veille_pertinente",
      aggregateFingerprint: analysis.aggregateFingerprint,
      triggerArticleId: article.id,
      validatedContent: {
        summary: "Fresh kill-switch summary for Discord.",
        primaryCategory: "model_release",
        publishWorthiness: "medium",
        composite: 75,
      },
    });
    expect(publish.kind).toBe("skipped");
    if (publish.kind === "skipped") {
      expect(publish.reason).toBe("publication_disabled");
    }

    // Simulate a published folder needing enrich/resume — still blocked.
    await prisma.folderPublication.create({
      data: {
        folderId: folder.id,
        guildId: GUILD,
        status: "partial",
        channelId: CHANNEL,
        mainMessageId: "999888777666555444",
        lastActivityAt: new Date(),
      },
    });

    const enrich = await orchestrator.process({
      folderId: folder.id,
      decision: "enrich_thread_only",
      analysisAttemptId: analysis.id,
      channelHint: "veille_pertinente",
      aggregateFingerprint: "c".repeat(64),
      triggerArticleId: article.id,
      validatedContent: {
        summary: "Enrichment summary.",
        primaryCategory: "model_release",
        publishWorthiness: "medium",
        composite: 75,
      },
    });
    expect(enrich.kind).toBe("skipped");
    if (enrich.kind === "skipped") {
      expect(enrich.reason).toBe("publication_disabled");
    }

    const resumed = await orchestrator.resume(folder.id);
    expect(resumed.kind).toBe("skipped");
    if (resumed.kind === "skipped") {
      expect(resumed.reason).toBe("publication_disabled");
    }

    expect(discord.calls.sendMainMessage).toBe(0);
    expect(discord.calls.startThread).toBe(0);
    expect(discord.calls.sendThreadMessage).toBe(0);
    expect(discord.calls.unarchiveThreadIfNeeded).toBe(0);

    const folderStill = await prisma.newsFolder.findUniqueOrThrow({
      where: { id: folder.id },
    });
    expect(folderStill.status).toBe("open");
    const analysisStill = await prisma.analysisAttempt.findUniqueOrThrow({
      where: { id: analysis.id },
    });
    expect(analysisStill.publicationDecision).toBe("publish");
  });

  it("after re-enable, fresh publish is allowed again (simulated Discord)", async ({
    skip,
  }) => {
    if (!dbReady) {
      skip();
      return;
    }
    const { folder, article, analysis } = await seedFreshFolder("on");
    const discord = mockDiscord();
    const orchestrator = createPublicationOrchestrator(prisma, {
      discordPort: discord,
      resolveChannelId: () => CHANNEL,
      guildId: GUILD,
      editorialPublicationEnabled: true,
      enforceEditorialGate: true,
      executionHolderId: "kill-switch-on",
    });

    const result = await orchestrator.process({
      folderId: folder.id,
      decision: "publish",
      analysisAttemptId: analysis.id,
      channelHint: "veille_pertinente",
      aggregateFingerprint: analysis.aggregateFingerprint,
      triggerArticleId: article.id,
      validatedContent: {
        summary: "Fresh kill-switch summary for Discord.",
        primaryCategory: "model_release",
        publishWorthiness: "medium",
        composite: 75,
      },
    });

    expect(result.kind).toBe("succeeded");
    expect(discord.calls.sendMainMessage).toBe(1);
    expect(discord.calls.startThread).toBe(1);
  });
});
