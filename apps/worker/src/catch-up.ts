import { createOllamaAnalysisClient } from "@radar-ia/analysis";
import {
  createDiscordPublicationAdapter,
  createPublicationChannelResolver,
} from "@radar-ia/bot/publication";
import { config as defaultConfig, type Config } from "@radar-ia/config";
import {
  createAnalysisOrchestrator,
  createPrismaClient,
  createPublicationOrchestrator,
  createPublicationRepository,
} from "@radar-ia/database";
import {
  createEditorialBurstGuard,
  evaluateArticleFreshness,
  evaluateBurstGuard,
  seedEditorialBurstGuard,
} from "@radar-ia/shared";
import { Client, GatewayIntentBits } from "discord.js";

/** Window used to seed catch-up burst from durable DB (aligned with worker). */
const CATCH_UP_BURST_SEED_WINDOW_MS = 15 * 60_000;

export const CATCH_UP_SOURCE_IDS = [
  "cursor-blog",
  "cursor-changelog",
  "openai-news",
  "google-ai",
  "google-deepmind",
  "meta-ai-blog",
  "microsoft-ai-blog",
  "huggingface-blog",
  "ollama-blog",
  "qwen-blog",
  "anthropic-news",
  "mistral-news",
] as const;

export type CatchUpCandidate = {
  readonly articleId: string;
  readonly sourceId: string;
  readonly date: Date | null;
  readonly title: string;
  readonly rule: string;
  readonly currentState: string;
  readonly proposedChannel: string;
  readonly idempotencyKey: string;
  readonly folderId: string;
};

type CatchUpPrisma = {
  newsFolder: {
    findMany(args: unknown): Promise<
      Array<{
        id: string;
        status: string;
        folderPublication?: { mainMessageId: string | null } | null;
        articles: Array<{
          article: {
            id: string;
            sourceId: string;
            publishedAt: Date | null;
            title: string;
          };
        }>;
      }>
    >;
  };
  $disconnect?: () => Promise<void>;
};

export type RunCatchUpOptions = {
  readonly dryRun?: boolean;
  readonly since?: Date | string;
  readonly until?: Date | string;
  readonly execute?: boolean;
  readonly prisma?: CatchUpPrisma;
  readonly config?: Config;
  readonly write?: (line: string) => void;
  /** Injection point for tests / custom orchestration. */
  readonly reanalyze?: (folderId: string) => Promise<void>;
  /**
   * Optional shared burst guard (tests / custom runners). When omitted on
   * execute, catch-up creates one from EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE.
   */
  readonly editorialBurstGuard?: ReturnType<typeof createEditorialBurstGuard>;
};

function date(value: Date | string | undefined): Date | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ISO date: ${String(value)}`);
  }
  return parsed;
}

/**
 * Bounded catch-up for priority official sources.
 * Default mode is dry-run. Execute re-runs analysis (+ publish path) for folders
 * without a main Discord message in the configured window.
 *
 * Freshness is always enforced (LLM cannot bypass). Articles outside
 * EDITORIAL_FRESHNESS_MAX_AGE_HOURS are excluded. Prefer passing --since.
 */
export async function runCatchUp(
  options: RunCatchUpOptions = {},
): Promise<CatchUpCandidate[]> {
  const cfg = options.config ?? defaultConfig;
  const ownsPrisma = options.prisma === undefined;
  const prisma =
    options.prisma ??
    (createPrismaClient({
      datasourceUrl: cfg.database.url,
    }) as unknown as CatchUpPrisma);
  const since = date(options.since);
  const until = date(options.until);
  const dryRun = options.dryRun ?? options.execute !== true;
  const write = options.write ?? console.log;
  const now = new Date();
  const freshnessFloor = new Date(
    now.getTime() - cfg.editorial.freshnessMaxAgeMs,
  );

  const folders = await prisma.newsFolder.findMany({
    where: {
      status: { in: ["open", "idle"] },
      articles: {
        some: { article: { sourceId: { in: [...CATCH_UP_SOURCE_IDS] } } },
      },
    },
    include: {
      folderPublication: true,
      articles: { include: { article: true } },
    },
  });

  const candidates: CatchUpCandidate[] = [];
  for (const folder of folders) {
    if (folder.folderPublication?.mainMessageId) {
      continue;
    }
    for (const membership of folder.articles) {
      const article = membership.article;
      if (
        !(CATCH_UP_SOURCE_IDS as readonly string[]).includes(article.sourceId)
      ) {
        continue;
      }
      if (since && article.publishedAt && article.publishedAt < since) {
        continue;
      }
      if (until && article.publishedAt && article.publishedAt > until) {
        continue;
      }
      // Always enforce editorial freshness — never publish historical backlog.
      const freshness = evaluateArticleFreshness({
        publishedAt: article.publishedAt,
        now,
        maxAgeMs: cfg.editorial.freshnessMaxAgeMs,
        missingDatePolicy: cfg.editorial.missingDatePolicy,
      });
      if (!freshness.ok) {
        continue;
      }
      // When --since is omitted, still bound by the freshness floor.
      if (!since && article.publishedAt && article.publishedAt < freshnessFloor) {
        continue;
      }
      candidates.push({
        articleId: article.id,
        sourceId: article.sourceId,
        date: article.publishedAt,
        title: article.title,
        rule: "priority_source_reanalysis",
        currentState: folder.status,
        proposedChannel: "analysis_required",
        idempotencyKey: `publish:${folder.id}`,
        folderId: folder.id,
      });
    }
  }

  if (dryRun) {
    write(
      JSON.stringify({
        event: "catch_up.dry_run",
        candidateCount: candidates.length,
        since: since?.toISOString() ?? null,
        until: until?.toISOString() ?? null,
      }),
    );
    for (const candidate of candidates) {
      write(JSON.stringify(candidate));
    }
  }

  if (options.execute === true) {
    // Same per-run budget as the worker cycle — catch-up must not flood Discord.
    // Budgets are in-process; seed from durable recent succeeded+uncertain so a
    // catch-up run after worker activity (or a previous catch-up) cannot ignore
    // emissions already consumed. Operational rule: stop the worker before
    // `--execute` catch-up when both would publish concurrently.
    const editorialBurstGuard =
      options.editorialBurstGuard ??
      createEditorialBurstGuard(cfg.editorial.maxPublicationsPerCycle);
    if (options.editorialBurstGuard === undefined) {
      try {
        const publicationRepository = createPublicationRepository(
          prisma as never,
        );
        const since = new Date(Date.now() - CATCH_UP_BURST_SEED_WINDOW_MS);
        const recent =
          await publicationRepository.countSuccessfulEditorialEmissionsSince(
            since,
          );
        seedEditorialBurstGuard(editorialBurstGuard, recent);
        if (recent > 0) {
          write(
            JSON.stringify({
              event: "catch_up.burst_seeded",
              recentSuccessfulPublications: recent,
              publicationsThisCycle: editorialBurstGuard.publicationsThisCycle,
              maxPublicationsPerCycle:
                editorialBurstGuard.maxPublicationsPerCycle,
            }),
          );
        }
      } catch {
        // Test doubles may omit countSuccessfulEditorialEmissionsSince.
      }
    }
    const reanalyze =
      options.reanalyze ??
      (await buildDefaultReanalyze(cfg, prisma as never, editorialBurstGuard));
    const uniqueFolders = [...new Set(candidates.map((c) => c.folderId))];
    write(
      JSON.stringify({
        event: "catch_up.execute",
        folderCount: uniqueFolders.length,
        maxPublicationsPerCycle: editorialBurstGuard.maxPublicationsPerCycle,
        publicationsThisCycle: editorialBurstGuard.publicationsThisCycle,
      }),
    );
    for (const folderId of uniqueFolders) {
      if (!evaluateBurstGuard(editorialBurstGuard).ok) {
        write(
          JSON.stringify({
            event: "catch_up.burst_suspended",
            folderId,
            maxPublicationsPerCycle: editorialBurstGuard.maxPublicationsPerCycle,
            publicationsThisCycle: editorialBurstGuard.publicationsThisCycle,
          }),
        );
        break;
      }
      await reanalyze(folderId);
      write(
        JSON.stringify({
          event: "catch_up.folder_processed",
          folderId,
          idempotencyKey: `publish:${folderId}`,
        }),
      );
    }
  }

  if (ownsPrisma) {
    await prisma.$disconnect?.();
  }
  return candidates;
}

async function buildDefaultReanalyze(
  cfg: Config,
  prisma: ReturnType<typeof createPrismaClient>,
  editorialBurstGuard: ReturnType<typeof createEditorialBurstGuard>,
): Promise<(folderId: string) => Promise<void>> {
  const ollamaClient = createOllamaAnalysisClient({
    config: {
      baseUrl: cfg.ollama.baseUrl,
      model: cfg.ollama.model,
      maxConcurrency: 1,
    },
  });
  const analysisOrchestrator = createAnalysisOrchestrator(prisma, {
    ollamaClient,
    expectedModelId: cfg.ollama.model,
    ollamaBaseUrl: cfg.ollama.baseUrl,
  });
  const publicationRepository = createPublicationRepository(prisma);

  let publicationOrchestrator:
    | ReturnType<typeof createPublicationOrchestrator>
    | undefined;
  let discordClient: Client | undefined;

  if (
    cfg.discord.token !== undefined &&
    cfg.discord.guildId !== undefined
  ) {
    discordClient = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    });
    await discordClient.login(cfg.discord.token);
    publicationOrchestrator = createPublicationOrchestrator(prisma, {
      discordPort: createDiscordPublicationAdapter(discordClient),
      resolveChannelId: createPublicationChannelResolver(cfg),
      guildId: cfg.discord.guildId,
      executionHolderId: `catch-up:${process.pid}`,
      editorialFreshnessMaxAgeMs: cfg.editorial.freshnessMaxAgeMs,
      editorialMissingDatePolicy: cfg.editorial.missingDatePolicy,
      editorialPublicationEnabled: cfg.editorial.publicationEnabled,
      editorialBurstGuard,
      enforceEditorialGate: true,
    });
  }

  return async (folderId: string) => {
    try {
      const pub = await publicationRepository.getPublicationByFolder(folderId);
      const result = await analysisOrchestrator.process({
        matchingIssue: "create_dossier",
        folderId,
        hasMainPublication: pub?.hasMainPublication === true,
        forceReanalysis: true,
      });
      if (
        publicationOrchestrator !== undefined &&
        result.publicationDecision !== null &&
        result.attemptId !== null &&
        (result.publicationDecision === "publish" ||
          result.publicationDecision === "enrich_thread_only")
      ) {
        const triggerArticleId =
          (
            await prisma.newsFolderArticle.findFirst({
              where: { folderId },
              orderBy: { attachedAt: "desc" },
              select: { articleId: true },
            })
          )?.articleId ?? null;
        await publicationOrchestrator.process({
          folderId,
          decision: result.publicationDecision,
          analysisAttemptId: result.attemptId,
          channelHint: result.channelHint,
          aggregateFingerprint: result.aggregateFingerprint,
          triggerArticleId,
          validatedContent: result.analysis?.proposal
            ? {
                summary: result.analysis.proposal.summary,
                primaryCategory:
                  result.analysis.proposal.classification.primaryCategory,
                publishWorthiness:
                  result.analysis.proposal.editorialProposal.publishWorthiness,
                composite: result.analysis.backendScoring?.composite ?? 0,
              }
            : null,
          decisionMethod:
            result.analysis?.proposalOrigin === "deterministic_fallback"
              ? "deterministic_fallback"
              : "llm_analysis",
        });
      }
    } finally {
      // Client kept for the whole catch-up batch; destroyed by caller process exit.
      void discordClient;
    }
  };
}

function parseArgs(argv: readonly string[]): RunCatchUpOptions {
  let dryRun = true;
  let execute = false;
  let since: string | undefined;
  let until: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--execute") {
      execute = true;
      dryRun = false;
    } else if (arg === "--since") {
      since = argv[++index];
    } else if (arg === "--until") {
      until = argv[++index];
    } else {
      throw new Error(`Unknown catch-up option: ${arg}`);
    }
  }
  return { dryRun, execute, since, until };
}

if (
  process.argv[1]?.endsWith("catch-up.ts") ||
  process.argv[1]?.endsWith("catch-up.js")
) {
  runCatchUp(parseArgs(process.argv.slice(2))).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
