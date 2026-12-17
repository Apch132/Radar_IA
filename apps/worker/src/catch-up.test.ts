import { describe, expect, it, vi } from "vitest";

import { createConfig } from "@radar-ia/config";
import {
  createEditorialBurstGuard,
  recordSuccessfulPublication,
} from "@radar-ia/shared";

import { runCatchUp } from "./catch-up.js";

const recent = new Date(Date.now() - 2 * 60 * 60_000);
const historical = new Date("2025-02-27T00:00:00.000Z");

function testConfig() {
  return createConfig({
    DATABASE_URL: "postgresql://radar:test@localhost:5432/radar_ia",
    OLLAMA_MODEL: "ministral-3:3b",
    EDITORIAL_FRESHNESS_MAX_AGE_HOURS: "168",
    EDITORIAL_MISSING_DATE_POLICY: "reject",
    EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE: "5",
  });
}

function prisma(overrides?: {
  publishedAt?: Date;
  historicalAlso?: boolean;
}) {
  const articles = [
    {
      id: "folder-1",
      status: "open",
      folderPublication: null,
      articles: [
        {
          article: {
            id: "article-1",
            sourceId: "qwen-blog",
            publishedAt: overrides?.publishedAt ?? recent,
            title: "Introducing Qwen3",
          },
        },
      ],
    },
    {
      id: "published",
      status: "open",
      folderPublication: { mainMessageId: "msg-1" },
      articles: [
        {
          article: {
            id: "article-2",
            sourceId: "openai-news",
            publishedAt: recent,
            title: "GPT",
          },
        },
      ],
    },
  ];

  if (overrides?.historicalAlso) {
    articles.push({
      id: "folder-hist",
      status: "open",
      folderPublication: null,
      articles: [
        {
          article: {
            id: "article-hist",
            sourceId: "openai-news",
            publishedAt: historical,
            title: "Introducing GPT-4.5",
          },
        },
      ],
    });
  }

  return {
    newsFolder: {
      findMany: vi.fn(async () => articles),
    },
  };
}

describe("runCatchUp", () => {
  it("lists priority candidates during a dry run", async () => {
    const write = vi.fn();
    const candidates = await runCatchUp({
      prisma: prisma(),
      write,
      config: testConfig(),
    });
    expect(candidates).toEqual([
      expect.objectContaining({
        articleId: "article-1",
        sourceId: "qwen-blog",
        idempotencyKey: "publish:folder-1",
        title: "Introducing Qwen3",
      }),
    ]);
    expect(write).toHaveBeenCalled();
  });

  it("excludes historical articles even without --since", async () => {
    const candidates = await runCatchUp({
      prisma: prisma({ historicalAlso: true }),
      config: testConfig(),
      write: vi.fn(),
    });
    expect(candidates.map((c) => c.articleId)).toEqual(["article-1"]);
  });

  it("reanalyses each eligible folder once when executing", async () => {
    const reanalyze = vi.fn(async () => undefined);
    await runCatchUp({
      prisma: prisma(),
      execute: true,
      reanalyze,
      config: testConfig(),
    });
    expect(reanalyze).toHaveBeenCalledTimes(1);
    expect(reanalyze).toHaveBeenCalledWith("folder-1");
  });

  it("honors the worker anti-burst budget and stops execute early", async () => {
    const articles = [
      {
        id: "folder-a",
        status: "open",
        folderPublication: null,
        articles: [
          {
            article: {
              id: "a1",
              sourceId: "qwen-blog",
              publishedAt: recent,
              title: "A",
            },
          },
        ],
      },
      {
        id: "folder-b",
        status: "open",
        folderPublication: null,
        articles: [
          {
            article: {
              id: "b1",
              sourceId: "openai-news",
              publishedAt: recent,
              title: "B",
            },
          },
        ],
      },
      {
        id: "folder-c",
        status: "open",
        folderPublication: null,
        articles: [
          {
            article: {
              id: "c1",
              sourceId: "anthropic-news",
              publishedAt: recent,
              title: "C",
            },
          },
        ],
      },
    ];
    const burstGuard = createEditorialBurstGuard(2);
    const reanalyze = vi.fn(async () => {
      recordSuccessfulPublication(burstGuard);
    });
    const write = vi.fn();

    await runCatchUp({
      prisma: {
        newsFolder: {
          findMany: vi.fn(async () => articles),
        },
      },
      execute: true,
      reanalyze,
      editorialBurstGuard: burstGuard,
      config: createConfig({
        DATABASE_URL: "postgresql://radar:test@localhost:5432/radar_ia",
        OLLAMA_MODEL: "ministral-3:3b",
        EDITORIAL_FRESHNESS_MAX_AGE_HOURS: "168",
        EDITORIAL_MISSING_DATE_POLICY: "reject",
        EDITORIAL_MAX_PUBLICATIONS_PER_CYCLE: "2",
      }),
      write,
    });

    expect(reanalyze).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledWith(
      expect.stringContaining('"event":"catch_up.burst_suspended"'),
    );
  });
});
