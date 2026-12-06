import type * as EveTools from "eve/tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openRouterHydrogen } from "@shared/chat/models";
import {
  dynamicContextFor,
  dynamicTool,
  evaluateDynamic,
  withEvaluableDynamic,
} from "@tests/helpers/dynamic";
import { toolContextFor } from "@tests/helpers/tool-context";

vi.mock("eve/tools", async (importOriginal) =>
  withEvaluableDynamic(await importOriginal<typeof EveTools>())
);
const exaKey = vi.hoisted(() => vi.fn<() => string | undefined>());
vi.mock("@shared/environment", () => ({
  env: {
    OPENROUTER_API_KEY: "test-openrouter-key",
    get EXA_API_KEY() {
      return exaKey();
    },
  },
}));

import search from "@agent/tools/openrouter_web_search";
import exaSearch from "@agent/tools/exa_search";

afterEach(() => {
  exaKey.mockReset();
  vi.unstubAllGlobals();
});

describe("OpenRouter web search", () => {
  it("returns sources actually returned by search along with available excerpts", async () => {
    const query = "Brooklyn Botanic Garden official website";
    const url = "https://www.bbg.org/";
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        id: "gen-search-1",
        usage: {
          input_tokens: 1956,
          output_tokens: 617,
          cost: 0.0145615,
          input_tokens_details: { cached_tokens: 10 },
          output_tokens_details: { reasoning_tokens: 23 },
        },
        output: [
          {
            type: "openrouter:web_search",
            status: "completed",
            action: { type: "search", query, sources: [{ url }, { url }] },
          },
          {
            type: "message",
            content: [
              {
                annotations: [
                  {
                    type: "url_citation",
                    url,
                    title: "Brooklyn Botanic Garden",
                    content: "Visitor information and events",
                  },
                ],
              },
            ],
          },
        ],
      })
    );
    vi.stubGlobal("fetch", request);
    const tool = dynamicTool(await openRouterTools(), "openrouter_web_search");
    const context = toolContextFor();
    const result = await tool.execute({ query }, context);
    const visible = {
      status: "completed",
      query,
      results: [
        {
          url,
          title: "Brooklyn Botanic Garden",
          excerpt: "Visitor information and events",
        },
      ],
    };
    expect(result).toEqual({
      ...visible,
      searchUsage: {
        responseId: "gen-search-1",
        inputTokens: 1956,
        outputTokens: 617,
        cacheReadTokens: 10,
        reasoningTokens: 23,
        costUsd: 0.0145615,
      },
    });
    expect(await tool.toModelOutput?.(result)).toEqual({
      type: "json",
      value: visible,
    });
    expect(request).toHaveBeenCalledTimes(1);
    const [requestUrl, options] = request.mock.calls[0] ?? [];
    expect(requestUrl).toBe("https://openrouter.ai/api/v1/responses");
    expect(options?.body).toContain(JSON.stringify(query));
  });

  it("allows the agent to recover after a search provider error", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(null, { status: 503 }))
    );
    const tool = dynamicTool(await openRouterTools(), "openrouter_web_search");
    const query = "Brooklyn Botanic Garden official website";
    await expect(tool.execute({ query }, toolContextFor())).resolves.toEqual({
      status: "unavailable",
      query,
      results: [],
    });
  });

  it("retains billable usage on a search without usable results", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          id: "gen-incomplete",
          status: "incomplete",
          usage: { input_tokens: 100, output_tokens: 7 },
          output: [],
        })
      )
    );
    const tool = dynamicTool(await openRouterTools(), "openrouter_web_search");
    expect(
      await tool.execute({ query: "test" }, toolContextFor())
    ).toMatchObject({
      status: "unavailable",
      searchUsage: {
        responseId: "gen-incomplete",
        inputTokens: 100,
        outputTokens: 7,
        costUsd: null,
      },
    });
  });

  it("leaves the Gateway search configuration as the route for Gateway models", async () => {
    await expect(
      evaluateDynamic(search, dynamicContextFor())
    ).resolves.toBeNull();
  });
});

describe("direct Exa web search", () => {
  it("serves one search path at a time and leaves Gateway models unchanged", async () => {
    await expect(directExaTools()).resolves.toBeNull();
    expect(await openRouterTools()).not.toBeNull();
    exaKey.mockReturnValue("test-exa-key");
    await expect(openRouterTools()).resolves.toBeNull();
    await expect(
      evaluateDynamic(exaSearch, dynamicContextFor())
    ).resolves.toBeNull();
  });

  it("offers a Telegram chat the configured Hydrogen search provider", async () => {
    const telegram = {
      ...dynamicContextFor({
        auth: {
          current: {
            authenticator: "telegram",
            principalId: "telegram:123",
            principalType: "user",
            attributes: {},
          },
          initiator: null,
        },
        channel: { kind: "channel:telegram", metadata: {} },
      }),
      model: { id: openRouterHydrogen.id },
    };
    await expect(evaluateDynamic(search, telegram)).resolves.toHaveProperty(
      "openrouter_web_search"
    );
    await expect(evaluateDynamic(exaSearch, telegram)).resolves.toBeNull();
    exaKey.mockReturnValue("test-exa-key");
    await expect(evaluateDynamic(search, telegram)).resolves.toBeNull();
    await expect(evaluateDynamic(exaSearch, telegram)).resolves.toHaveProperty(
      "exa_search"
    );
  });

  it("uses the Exa credential and returns a cited highlight without a second model call", async () => {
    exaKey.mockReturnValue("test-exa-key");
    const query = "issuer operating results";
    const url = "https://example.com/earnings";
    const title = "Quarterly results";
    const excerpt = "Transaction volume rose 4%.";
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        requestId: "exa-search-1",
        results: [{ url, title, highlights: [excerpt] }],
        costDollars: { total: 0.007 },
      })
    );
    vi.stubGlobal("fetch", request);

    const tool = dynamicTool(await directExaTools(), "exa_search");
    const result = await tool.execute({ query }, toolContextFor());
    const visible = {
      status: "completed",
      query,
      results: [{ url, title, excerpt }],
    };
    expect(result).toMatchObject({
      ...visible,
      searchUsage: {
        responseId: "exa-search-1",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.007,
      },
    });
    expect(await tool.toModelOutput?.(result)).toEqual({
      type: "json",
      value: visible,
    });
    expect(request).toHaveBeenCalledTimes(1);
    const [endpoint, options] = request.mock.calls[0] ?? [];
    expect(endpoint).toBe("https://api.exa.ai/search");
    expect(options?.method).toBe("POST");
    const headers = new Headers(options?.headers);
    expect(
      headers.get("x-api-key") === "test-exa-key" ||
        headers.get("authorization") === "Bearer test-exa-key"
    ).toBe(true);
    expect([...headers.values()].join(" ")).not.toContain(
      "test-openrouter-key"
    );
    const body: unknown = await new Response(options?.body).json();
    expect(body).toMatchObject({
      query,
      type: "auto",
      numResults: 5,
      contents: { highlights: { query, maxCharacters: 1_600 } },
    });
    expect(body).not.toHaveProperty("model");
  });

  it("targets a missing figure and preserves it at the end of the returned highlights", async () => {
    exaKey.mockReturnValue("test-exa-key");
    const query = "issuer quarterly operating results";
    const focus = "group volume contribution to revenue growth";
    const url = "https://example.com/earnings";
    const highlights = [
      "The report covers all operating segments. ".repeat(24).trim(),
      "Group volume contributed 2.4 percentage points to revenue growth.",
    ];
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ results: [{ url, highlights }] }));
    vi.stubGlobal("fetch", request);

    const tool = dynamicTool(await directExaTools(), "exa_search");
    const result = await tool.execute({ query, focus }, toolContextFor());
    const body: unknown = await new Response(
      request.mock.calls[0]?.[1]?.body
    ).json();
    expect(body).toMatchObject({
      query,
      contents: { highlights: { query: focus, maxCharacters: 1_600 } },
    });
    expect(await tool.toModelOutput?.(result)).toMatchObject({
      value: { results: [{ url, excerpt: highlights.join("\n") }] },
    });
  });

  it.each([undefined, 0])(
    "retains results and distinguishes unknown pricing from zero cost (%s)",
    async (reportedCost) => {
      exaKey.mockReturnValue("test-exa-key");
      const url = "https://example.com/results";
      const request = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          requestId: "search-2",
          results: [{ url, title: "Company results", highlights: [] }],
          costDollars:
            reportedCost === undefined ? undefined : { total: reportedCost },
        })
      );
      vi.stubGlobal("fetch", request);
      const tool = dynamicTool(await directExaTools(), "exa_search");
      await expect(
        tool.execute({ query: "company results" }, toolContextFor())
      ).resolves.toMatchObject({
        status: "completed",
        results: [{ url }],
        searchUsage: {
          costUsd: reportedCost ?? null,
          inputTokens: 0,
          outputTokens: 0,
        },
      });
    }
  );

  it("reserves excerpt space for other sources and marks an oversized passage as incomplete", async () => {
    exaKey.mockReturnValue("test-exa-key");
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          results: [
            { url: "https://example.com/a", highlights: ["a".repeat(8500)] },
            { url: "https://example.com/b", highlights: ["b".repeat(900)] },
          ],
        })
      )
    );
    const tool = dynamicTool(await directExaTools(), "exa_search");
    const result = await tool.execute(
      { query: "company results" },
      toolContextFor()
    );
    expect(result).toMatchObject({
      results: [
        { excerpt: "a".repeat(7100), excerptTruncated: true },
        { excerpt: "b".repeat(900) },
      ],
    });
  });

  it("returns a provider error without starting a second paid search", async () => {
    exaKey.mockReturnValue("test-exa-key");
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ error: "Temporarily unavailable" }, { status: 503 })
      );
    vi.stubGlobal("fetch", request);
    const tool = dynamicTool(await directExaTools(), "exa_search");
    await expect(
      tool.execute({ query: "latest issuer revenue" }, toolContextFor())
    ).resolves.toMatchObject({
      status: "unavailable",
      results: [],
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[0]).toBe("https://api.exa.ai/search");
  });
});

function openRouterTools() {
  return evaluateDynamic(search, {
    ...dynamicContextFor(),
    model: { id: openRouterHydrogen.id },
  });
}

function directExaTools() {
  return evaluateDynamic(exaSearch, {
    ...dynamicContextFor(),
    model: { id: openRouterHydrogen.id },
  });
}
