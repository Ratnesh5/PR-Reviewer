import { Type } from "@google/genai";
import { describe, expect, it } from "vitest";
import { parseCommentIntent, PullRequestChatHandler } from "../src/core/chat-handler.js";
import { PullRequestReviewerEngine } from "../src/core/reviewer.js";
import { extractBotState, SUMMARY_COMMENT_MARKER } from "../src/github/formatter.js";
import {
  AnthropicLlmClient,
  createLlmClient,
  extractJsonObject,
  GeminiLlmClient,
  OpenAICompatibleLlmClient,
  resolveApiKeyForProvider,
  toGeminiSchema,
} from "../src/llm/client.js";
import { PrReviewerAgent } from "../src/llm/reviewer-agent.js";
import { InMemoryGitHubClient, makeBasePr, MockLlmClient } from "./helpers.js";

describe("parseCommentIntent", () => {
  const mentions = ["@pr-reviewer", "@github-actions"];

  it("recognizes slash commands with or without bot mentions", () => {
    expect(parseCommentIntent("/review", mentions)).toEqual({ type: "review" });
    expect(parseCommentIntent("@pr-reviewer /full-review", mentions)).toEqual({
      type: "full_review",
    });
    expect(parseCommentIntent("/summary", mentions)).toEqual({ type: "summary" });
    expect(parseCommentIntent("/pause", mentions)).toEqual({ type: "pause" });
    expect(parseCommentIntent("/resume", mentions)).toEqual({ type: "resume" });
    expect(parseCommentIntent("/help", mentions)).toEqual({ type: "help" });
  });

  it("extracts conversational prompt when bot is mentioned", () => {
    expect(parseCommentIntent("@github-actions Why could this race condition happen?", mentions)).toEqual({
      type: "chat",
      prompt: "Why could this race condition happen?",
    });
    expect(parseCommentIntent("LGTM!", mentions)).toEqual({ type: "none" });
  });
});

describe("PullRequestChatHandler", () => {
  it("pauses auto-review via /pause and answers inline review thread replies", async () => {
    const gh = new InMemoryGitHubClient(makeBasePr());
    gh.issueComments.push({
      id: 10,
      author: "pr-reviewer[bot]",
      isBot: true,
      createdAt: "2026-01-01T00:00:00Z",
      body: `${SUMMARY_COMMENT_MARKER}\n<!-- pr-reviewer-state: {"lastReviewedSha":"head0001","paused":false} -->\nSummary`,
    });
    gh.reviewComments.push({
      id: 200,
      path: "src/api/users.ts",
      line: 3,
      side: "RIGHT",
      body: "**[CRITICAL]** SQL injection",
      author: "pr-reviewer[bot]",
      createdAt: "2026-01-01T00:01:00Z",
      isBot: true,
    });
    gh.files = [
      {
        filename: "src/api/users.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "@@ -1,3 +1,4 @@\n+  return db.query(`SELECT * FROM users WHERE id = '${id}'`);",
      },
    ];

    const llm = new MockLlmClient();
    llm.textResponse = "Use `$1` parameter binding so user input is never parsed as SQL.";
    const agent = new PrReviewerAgent(llm);
    const engine = new PullRequestReviewerEngine(gh, agent);
    const handler = new PullRequestChatHandler(gh, agent, engine);

    await handler.handleIssueComment({
      owner: "acme",
      repo: "webapp",
      prNumber: 42,
      commentId: 11,
      author: "alice",
      body: "/pause",
    });

    expect(extractBotState(gh.issueComments[0]!.body)?.paused).toBe(true);

    await handler.handleReviewComment({
      owner: "acme",
      repo: "webapp",
      prNumber: 42,
      commentId: 201,
      inReplyToId: 200,
      path: "src/api/users.ts",
      line: 3,
      diffHunk: "@@ -1,3 +1,4 @@\n+  return db.query(`SELECT * FROM users WHERE id = '${id}'`);",
      author: "alice",
      body: "How do I parameterize this in pg?",
    });

    expect(llm.textCalls).toHaveLength(1);
    const reply = gh.reviewComments.find((c) => c.inReplyToId === 200);
    expect(reply?.body).toContain("parameter binding");

    // Ignore bot's own comments
    await handler.handleReviewComment({
      owner: "acme",
      repo: "webapp",
      prNumber: 42,
      commentId: 202,
      inReplyToId: 200,
      path: "src/api/users.ts",
      line: 3,
      author: "pr-reviewer[bot]",
      authorType: "Bot",
      body: "Bot message",
    });
    expect(llm.textCalls).toHaveLength(1);
  });
});

describe("Multi-provider LLM helpers", () => {
  it("parses raw, fenced, and prose-wrapped JSON payloads", () => {
    expect(extractJsonObject('{"findings": []}')).toEqual({ findings: [] });
    expect(extractJsonObject('Here is the JSON:\n```json\n{"ok": true}\n```')).toEqual({ ok: true });
    expect(extractJsonObject('Sure! {"a": 1, "b": "two"} Done.')).toEqual({ a: 1, b: "two" });
  });

  it("converts JSON schema with nullable arrays into Gemini Schema", () => {
    const converted = toGeminiSchema({
      type: "object",
      required: ["findings"],
      properties: {
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              line: { type: "integer" },
              suggestion: { type: ["string", "null"], description: "Fix" },
            },
          },
        },
      },
    });

    expect(converted.type).toBe(Type.OBJECT);
    expect(converted.properties?.findings?.type).toBe(Type.ARRAY);
    expect(converted.properties?.findings?.items?.properties?.line?.type).toBe(Type.INTEGER);
    expect(converted.properties?.findings?.items?.properties?.suggestion?.type).toBe(Type.STRING);
    expect(converted.properties?.findings?.items?.properties?.suggestion?.nullable).toBe(true);
  });

  it("instantiates the appropriate client per provider", () => {
    expect(createLlmClient({ provider: "gemini", apiKey: "gem-test" })).toBeInstanceOf(
      GeminiLlmClient,
    );
    expect(
      createLlmClient({
        provider: "openrouter",
        apiKey: "or-test",
        baseUrl: "https://openrouter.ai/api/v1",
      }),
    ).toBeInstanceOf(OpenAICompatibleLlmClient);
    expect(createLlmClient({ provider: "ollama" })).toBeInstanceOf(OpenAICompatibleLlmClient);
    expect(createLlmClient({ provider: "anthropic", apiKey: "sk-ant-test" })).toBeInstanceOf(
      AnthropicLlmClient,
    );
    expect(() => resolveApiKeyForProvider("gemini")).toThrow(/GEMINI_API_KEY/);
  });
});
