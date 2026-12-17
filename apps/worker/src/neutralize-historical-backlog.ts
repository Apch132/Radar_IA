/**
 * Non-destructive neutralization of historical editorial backlog.
 *
 * Marks eligible historical articles with a persistent MatchingDecision
 * (`ambiguous_no_action` + freshness motive) so the worker will not
 * re-analyze or auto-publish them. Does not delete rows, Discord messages,
 * folders, or raw snapshots.
 *
 * Default mode: dry-run. Pass --execute to persist decisions.
 *
 * Usage:
 *   node --env-file=.env apps/worker/dist/neutralize-historical-backlog.js
 *   node --env-file=.env apps/worker/dist/neutralize-historical-backlog.js --execute
 *   node --env-file=.env apps/worker/dist/neutralize-historical-backlog.js --execute --max-age-hours=168
 */
import { config as defaultConfig, type Config } from "@radar-ia/config";
import { createPrismaClient } from "@radar-ia/database";
import { evaluateArticleFreshness } from "@radar-ia/shared";

export type NeutralizeOptions = {
  readonly dryRun?: boolean;
  readonly execute?: boolean;
  readonly maxAgeHours?: number;
  readonly config?: Config;
  readonly write?: (line: string) => void;
  readonly prisma?: {
    normalizedArticle: {
      findMany(args: unknown): Promise<
        Array<{
          id: string;
          sourceId: string;
          title: string;
          publishedAt: Date | null;
          updatedAt: Date | null;
          matchingDecisions: Array<{ id: string }>;
          folderMemberships: Array<{ id: string }>;
        }>
      >;
    };
    matchingDecision: {
      create(args: unknown): Promise<unknown>;
    };
    $disconnect?: () => Promise<void>;
  };
};

export type NeutralizeCandidate = {
  readonly articleId: string;
  readonly sourceId: string;
  readonly title: string;
  readonly publishedAt: string | null;
  readonly decisionCode: string;
};

export async function neutralizeHistoricalBacklog(
  options: NeutralizeOptions = {},
): Promise<NeutralizeCandidate[]> {
  const cfg = options.config ?? defaultConfig;
  const ownsPrisma = options.prisma === undefined;
  const prisma =
    options.prisma ??
    (createPrismaClient({
      datasourceUrl: cfg.database.url,
    }) as unknown as NonNullable<NeutralizeOptions["prisma"]>);
  const write = options.write ?? console.log;
  const execute = options.execute === true;
  const dryRun = options.dryRun ?? !execute;
  const maxAgeMs =
    options.maxAgeHours !== undefined
      ? options.maxAgeHours * 60 * 60_000
      : cfg.editorial.freshnessMaxAgeMs;
  const now = new Date();

  const articles = await prisma.normalizedArticle.findMany({
    where: {
      matchingDecisions: { none: {} },
      folderMemberships: { none: {} },
    },
    select: {
      id: true,
      sourceId: true,
      title: true,
      publishedAt: true,
      updatedAt: true,
      matchingDecisions: { select: { id: true }, take: 1 },
      folderMemberships: { select: { id: true }, take: 1 },
    },
  });

  const candidates: NeutralizeCandidate[] = [];
  for (const article of articles) {
    const freshness = evaluateArticleFreshness({
      publishedAt: article.publishedAt,
      feedUpdatedAt: article.updatedAt,
      now,
      maxAgeMs,
      missingDatePolicy: cfg.editorial.missingDatePolicy,
    });
    if (freshness.ok) {
      continue;
    }
    candidates.push({
      articleId: article.id,
      sourceId: article.sourceId,
      title: article.title,
      publishedAt: article.publishedAt?.toISOString() ?? null,
      decisionCode: freshness.code,
    });
  }

  const byCode: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  for (const candidate of candidates) {
    byCode[candidate.decisionCode] = (byCode[candidate.decisionCode] ?? 0) + 1;
    bySource[candidate.sourceId] = (bySource[candidate.sourceId] ?? 0) + 1;
  }

  write(
    JSON.stringify({
      event: dryRun
        ? "neutralize_backlog.dry_run"
        : "neutralize_backlog.execute",
      candidateCount: candidates.length,
      byDecisionCode: byCode,
      bySourceId: bySource,
      maxAgeMs,
      now: now.toISOString(),
      note: "Non-destructive: writes MatchingDecision only; no deletes, no Discord, no volume reset. Idempotent when re-run (skips articles that already have decisions).",
    }),
  );

  if (dryRun) {
    for (const candidate of candidates) {
      write(JSON.stringify(candidate));
    }
  } else {
    for (const candidate of candidates) {
      await prisma.matchingDecision.create({
        data: {
          issue: "ambiguous_no_action",
          articleId: candidate.articleId,
          folderId: null,
          confidence: "none",
          motiveCodes: [candidate.decisionCode],
          favorableSignals: [],
          unfavorableSignals: [candidate.decisionCode],
          proposalOrigin: "rule",
          reevaluable: false,
          decidedAt: now,
        },
      });
      write(
        JSON.stringify({
          event: "neutralize_backlog.article_marked",
          ...candidate,
        }),
      );
    }
  }

  if (ownsPrisma) {
    await prisma.$disconnect?.();
  }
  return candidates;
}

function parseArgs(argv: readonly string[]): NeutralizeOptions {
  let execute = false;
  let dryRun = true;
  let maxAgeHours: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--execute") {
      execute = true;
      dryRun = false;
    } else if (arg === "--dry-run") {
      dryRun = true;
      execute = false;
    } else if (arg === "--max-age-hours") {
      const raw = argv[++index];
      const parsed = Number.parseInt(String(raw), 10);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --max-age-hours: ${String(raw)}`);
      }
      maxAgeHours = parsed;
    } else {
      throw new Error(`Unknown neutralize option: ${arg}`);
    }
  }
  return { dryRun, execute, maxAgeHours };
}

if (
  process.argv[1]?.endsWith("neutralize-historical-backlog.ts") ||
  process.argv[1]?.endsWith("neutralize-historical-backlog.js")
) {
  neutralizeHistoricalBacklog(parseArgs(process.argv.slice(2))).catch(
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
