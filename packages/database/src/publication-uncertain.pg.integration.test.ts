/**
 * Real PostgreSQL integration: Discord-accepted / PG-unconfirmed reconcile.
 * Requires DATABASE_URL (defaults to local radar_ia_test).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";

import { createPublicationOrchestrator } from "./publication-orchestrator.js";
import { createPublicationRepository } from "./publication-repository.js";
import type { DiscordPublicationPort } from "./publication-orchestration-types.js";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://radar:radar_test@localhost:5432/radar_ia_test";

const GUILD = "123456789012345678";
const CHANNEL = "234567890123456789";

describe("publication uncertain reconcile (postgres)", () => {
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  const repo = createPublicationRepository(prisma);
  let dbReady = false;

  beforeAll(async () => {
    try {
      await prisma.$connect();
      await prisma.$queryRaw`SELECT 1`;
      dbReady = true;
    } catch (error) {
      console.warn(
        "[skip] postgres unavailable for uncertain integration tests:",
        error instanceof Error ? error.message : error,
      );
      dbReady = false;
    }
  });

  afterAll(async () => {
    await prisma.$disconnect().catch(() => undefined);
  });

  it("marks uncertain after Discord accept + PG failure, then reconciles without resend", async ({
    skip,
  }) => {
    if (!dbReady) {
      skip();
      return;
    }
    const folder = await prisma.newsFolder.create({
      data: {
        title: "Uncertain reconcile fixture",
        status: "open",
        lastActivityAt: new Date(),
      },
    });

    const article = await prisma.normalizedArticle.create({
      data: {
        sourceId: "openai-news",
        sourceTier: "S",
        externalId: `unc-${Date.now()}`,
        title: "Fresh model launch",
        url: `https://example.com/unc-${Date.now()}`,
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
        aggregateFingerprint: "a".repeat(64),
        attemptNumber: 1,
        validationStatus: "accepted",
        proposalOrigin: "deterministic_fallback",
        proposal: {
          summary: "Fresh model launch summary for Discord.",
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

    let persistCalls = 0;
    const failingRepo = {
      ...repo,
      recordMainPublicationSuccess: async (
        input: Parameters<typeof repo.recordMainPublicationSuccess>[0],
      ) => {
        persistCalls += 1;
        if (persistCalls <= 3) {
          throw new Error("simulated postgres failure");
        }
        return repo.recordMainPublicationSuccess(input);
      },
    };

    const discord: DiscordPublicationPort = {
      sendMainMessage: vi.fn(async () => ({ messageId: "999888777666555444" })),
      startThread: vi.fn(async () => ({ threadId: "111222333444555666" })),
      unarchiveThreadIfNeeded: vi.fn(async () => undefined),
      sendThreadMessage: vi.fn(async () => ({ messageId: "777666555444333222" })),
    };

    const orchestrator = createPublicationOrchestrator(prisma, {
      discordPort: discord,
      resolveChannelId: () => CHANNEL,
      guildId: GUILD,
      publicationRepository: failingRepo as typeof repo,
      editorialPublicationEnabled: true,
      enforceEditorialGate: true,
      executionHolderId: "test-holder-1",
    });

    const first = await orchestrator.process({
      folderId: folder.id,
      decision: "publish",
      analysisAttemptId: analysis.id,
      channelHint: "veille_pertinente",
      aggregateFingerprint: analysis.aggregateFingerprint,
      triggerArticleId: article.id,
      validatedContent: {
        summary: "Fresh model launch summary for Discord.",
        primaryCategory: "model_release",
        publishWorthiness: "medium",
        composite: 75,
      },
    });

    expect(first.kind).toBe("partial");
    expect(discord.sendMainMessage).toHaveBeenCalledTimes(1);

    const uncertain = await prisma.publicationAttempt.findFirst({
      where: { folderId: folder.id, status: "uncertain" },
    });
    expect(uncertain).not.toBeNull();
    expect(uncertain?.discordMessageId).toBe("999888777666555444");

    // Same holder second try: reconcile, no new Discord send.
    const second = await orchestrator.process({
      folderId: folder.id,
      decision: "publish",
      analysisAttemptId: analysis.id,
      channelHint: "veille_pertinente",
      aggregateFingerprint: analysis.aggregateFingerprint,
      triggerArticleId: article.id,
      validatedContent: {
        summary: "Fresh model launch summary for Discord.",
        primaryCategory: "model_release",
        publishWorthiness: "medium",
        composite: 75,
      },
    });

    expect(discord.sendMainMessage).toHaveBeenCalledTimes(1);
    expect(["succeeded", "partial", "skipped"]).toContain(second.kind);

    const after = await prisma.publicationAttempt.findFirst({
      where: { id: uncertain!.id },
    });
    // Either reconciled to succeeded, or still uncertain awaiting thread — never reserved again.
    expect(after?.status).not.toBe("reserved");
  });

  it("refuses claimExecution on uncertain attempts", async ({ skip }) => {
    if (!dbReady) {
      skip();
      return;
    }
    const folder = await prisma.newsFolder.create({
      data: {
        title: "Claim uncertain",
        status: "open",
        lastActivityAt: new Date(),
      },
    });
    await prisma.folderPublication.create({
      data: {
        folderId: folder.id,
        guildId: GUILD,
        status: "pending",
      },
    });
    const pub = await prisma.folderPublication.findUniqueOrThrow({
      where: { folderId: folder.id },
    });
    const attempt = await prisma.publicationAttempt.create({
      data: {
        folderPublicationId: pub.id,
        folderId: folder.id,
        kind: "publish",
        attemptNumber: 1,
        idempotencyKey: `publish:${folder.id}`,
        status: "uncertain",
        discordMessageId: "555444333222111000",
        errorCode: "persist_failed",
        retryable: true,
      },
    });

    const claimed = await repo.claimExecution({
      attemptId: attempt.id,
      holderId: "anyone",
      leaseMs: 60_000,
    });
    expect(claimed).toBeNull();

    const reconcile = await repo.claimUncertainReconcile({
      attemptId: attempt.id,
      holderId: "reconciler",
      leaseMs: 60_000,
    });
    expect(reconcile).not.toBeNull();
    expect(reconcile?.status).toBe("uncertain");
  });

  it("markDiscordSendInFlight is atomic: only one concurrent holder wins send right", async ({
    skip,
  }) => {
    if (!dbReady) {
      skip();
      return;
    }
    const folder = await prisma.newsFolder.create({
      data: {
        title: "In-flight race",
        status: "open",
        lastActivityAt: new Date(),
      },
    });
    await prisma.folderPublication.create({
      data: {
        folderId: folder.id,
        guildId: GUILD,
        status: "pending",
      },
    });
    const pub = await prisma.folderPublication.findUniqueOrThrow({
      where: { folderId: folder.id },
    });
    const leaseMs = 60_000;
    const now = new Date();
    const attempt = await prisma.publicationAttempt.create({
      data: {
        folderPublicationId: pub.id,
        folderId: folder.id,
        kind: "publish",
        attemptNumber: 1,
        idempotencyKey: `publish:${folder.id}:race`,
        status: "reserved",
        executionHolderId: "holder-a",
        executionLeaseExpiresAt: new Date(now.getTime() + leaseMs),
      },
    });

    const [a1, a2, b] = await Promise.all([
      repo.markDiscordSendInFlight({
        attemptId: attempt.id,
        holderId: "holder-a",
        now,
      }),
      repo.markDiscordSendInFlight({
        attemptId: attempt.id,
        holderId: "holder-a",
        now,
      }),
      repo.markDiscordSendInFlight({
        attemptId: attempt.id,
        holderId: "holder-b",
        now,
      }),
    ]);

    const winners = [a1, a2, b].filter((row) => row !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.status).toBe("uncertain");
    expect(winners[0]?.executionHolderId).toBe("holder-a");
    expect(b).toBeNull();

    const stored = await prisma.publicationAttempt.findUniqueOrThrow({
      where: { id: attempt.id },
    });
    expect(stored.status).toBe("uncertain");
  });

  it("markDiscordSendInFlight refuses expired lease even for the same holder", async ({
    skip,
  }) => {
    if (!dbReady) {
      skip();
      return;
    }
    const folder = await prisma.newsFolder.create({
      data: {
        title: "Expired lease in-flight",
        status: "open",
        lastActivityAt: new Date(),
      },
    });
    await prisma.folderPublication.create({
      data: {
        folderId: folder.id,
        guildId: GUILD,
        status: "pending",
      },
    });
    const pub = await prisma.folderPublication.findUniqueOrThrow({
      where: { folderId: folder.id },
    });
    const now = new Date();
    const attempt = await prisma.publicationAttempt.create({
      data: {
        folderPublicationId: pub.id,
        folderId: folder.id,
        kind: "publish",
        attemptNumber: 1,
        idempotencyKey: `publish:${folder.id}:expired`,
        status: "reserved",
        executionHolderId: "holder-a",
        executionLeaseExpiresAt: new Date(now.getTime() - 1_000),
      },
    });

    const denied = await repo.markDiscordSendInFlight({
      attemptId: attempt.id,
      holderId: "holder-a",
      now,
    });
    expect(denied).toBeNull();

    const claimed = await repo.claimExecution({
      attemptId: attempt.id,
      holderId: "holder-b",
      leaseMs: 60_000,
      now,
    });
    expect(claimed).not.toBeNull();

    const allowed = await repo.markDiscordSendInFlight({
      attemptId: attempt.id,
      holderId: "holder-b",
      now: new Date(),
    });
    expect(allowed?.status).toBe("uncertain");
    expect(allowed?.executionHolderId).toBe("holder-b");
  });

  it("countSuccessfulEditorialEmissionsSince includes uncertain attempts", async ({
    skip,
  }) => {
    if (!dbReady) {
      skip();
      return;
    }
    const folder = await prisma.newsFolder.create({
      data: {
        title: "Burst seed uncertain",
        status: "open",
        lastActivityAt: new Date(),
      },
    });
    await prisma.folderPublication.create({
      data: {
        folderId: folder.id,
        guildId: GUILD,
        status: "pending",
      },
    });
    const pub = await prisma.folderPublication.findUniqueOrThrow({
      where: { folderId: folder.id },
    });
    const attemptedAt = new Date();
    await prisma.publicationAttempt.create({
      data: {
        folderPublicationId: pub.id,
        folderId: folder.id,
        kind: "publish",
        attemptNumber: 1,
        idempotencyKey: `publish:${folder.id}:seed`,
        status: "uncertain",
        attemptedAt,
        retryable: true,
      },
    });

    const count = await repo.countSuccessfulEditorialEmissionsSince(
      new Date(attemptedAt.getTime() - 60_000),
    );
    expect(count).toBeGreaterThanOrEqual(1);
  });
});
