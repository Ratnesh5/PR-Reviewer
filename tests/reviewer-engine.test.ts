import { describe, expect, it } from "vitest";
import { PullRequestReviewerEngine } from "../src/core/reviewer.js";
import { extractBotState, SUMMARY_COMMENT_MARKER } from "../src/github/formatter.js";
import { PrReviewerAgent } from "../src/llm/reviewer-agent.js";
import { InMemoryGitHubClient, makeBasePr, MockLlmClient } from "./helpers.js";

describe("PullRequestReviewerEngine", () => {
  it("runs walkthrough + review, filters invalid/low-signal findings, and posts summary + inline review", async () => {
    const gh = new InMemoryGitHubClient(makeBasePr());
    gh.repoFiles.set(
      "head0001:.pr-reviewer.yml",
      `reviews:\n  request_changes_on_critical: true\n  min_severity: minor\nllm:\n  provider: openrouter\n  model: openrouter/free\n`,
    );
    gh.repoFiles.set("base0001:CLAUDE.md", "Always use parameterized SQL queries.");
    gh.files = [
      {
        filename: "package-lock.json",
        status: "modified",
        additions: 100,
        deletions: 50,
        patch: "@@ -1,2 +1,2 @@\n-a\n+b",
      },
      {
        filename: "src/api/users.ts",
        status: "modified",
        additions: 3,
        deletions: 1,
        patch: [
          "@@ -1,4 +1,6 @@",
          " import { db } from '../db';",
          "+export async function getUser(id: string) {",
          "+  return db.query(`SELECT * FROM users WHERE id = '${id}'`);",
          "+}",
        ].join("\n"),
      },
    ];
    gh.repoFiles.set(
      "head0001:src/api/users.ts",
      "import { db } from '../db';\nexport async function getUser(id: string) {\n  return db.query(`SELECT * FROM users WHERE id = '${id}'`);\n}\n",
    );

    const llm = new MockLlmClient();
    llm.walkthroughResponse = {
      tldr: "Adds a `getUser` query handler in `src/api/users.ts`.",
      risk_level: "high",
      risk_reason: "Introduces raw string interpolation into SQL query.",
      categories: ["Feature", "Security"],
      highlights: ["Added `getUser(id)` endpoint helper"],
      file_changes: [
        { path: "src/api/users.ts", change_type: "modified", summary: "Added `getUser` query" },
      ],
      sequence_diagram_mermaid: null,
    };
    llm.findingsResponse = {
      findings: [
        {
          path: "src/api/users.ts",
          line: 3,
          start_line: null,
          side: "RIGHT",
          severity: "critical",
          category: "security",
          confidence: 0.98,
          title: "SQL injection via template interpolation",
          body: "Interpolating `id` directly into SQL allows arbitrary SQL injection.",
          suggestion: "  return db.query('SELECT * FROM users WHERE id = $1', [id]);",
        },
        {
          path: "src/api/users.ts",
          line: 99,
          side: "RIGHT",
          severity: "major",
          category: "bug",
          confidence: 0.9,
          title: "Hallucinated line",
          body: "Should be dropped.",
        },
        {
          path: "src/api/users.ts",
          line: 2,
          side: "RIGHT",
          severity: "nitpick",
          category: "style",
          confidence: 0.9,
          title: "Nitpick style",
          body: "Should be dropped.",
        },
      ],
    };

    const engine = new PullRequestReviewerEngine(gh, new PrReviewerAgent(llm));
    const result = await engine.reviewPullRequest({
      owner: "acme",
      repo: "webapp",
      prNumber: 42,
      trigger: "auto",
    });

    expect(result.skipped).toBe(false);
    expect(result.reviewedFilesCount).toBe(1);
    expect(result.ignoredFilesCount).toBe(1);
    expect(result.findings).toHaveLength(1);
    expect(result.droppedFindingsCount).toBe(2);

    expect(gh.issueComments).toHaveLength(1);
    const summaryBody = gh.issueComments[0]!.body;
    expect(summaryBody).toContain(SUMMARY_COMMENT_MARKER);
    expect(summaryBody).toContain("SQL query");
    expect(summaryBody).toContain("Provider: `openrouter`");
    expect(extractBotState(summaryBody)?.lastReviewedSha).toBe("head0001");

    expect(gh.submittedReviews).toHaveLength(1);
    expect(gh.submittedReviews[0]!.event).toBe("REQUEST_CHANGES");
    expect(gh.submittedReviews[0]!.comments[0]!.body).toContain("SQL injection");
    expect(gh.submittedReviews[0]!.comments[0]!.body).toContain("```suggestion");
    expect(gh.submittedReviews[0]!.comments[0]!.body).toContain(
      "return db.query('SELECT * FROM users WHERE id = $1', [id]);",
    );
  });

  it("performs incremental review on subsequent pushes and updates summary comment in place", async () => {
    const gh = new InMemoryGitHubClient(makeBasePr({ headSha: "head0002" }));
    gh.issueComments.push({
      id: 55,
      author: "pr-reviewer[bot]",
      isBot: true,
      createdAt: "2026-01-01T00:00:00Z",
      body: `${SUMMARY_COMMENT_MARKER}\n<!-- pr-reviewer-state: {"lastReviewedSha":"head0001","paused":false} -->\nOld summary`,
    });
    gh.incrementalFilesByRange.set("head0001...head0002", [
      {
        filename: "src/api/health.ts",
        status: "added",
        additions: 3,
        deletions: 0,
        patch: "@@ -0,0 +1,3 @@\n+export function ok() {\n+  return true;\n+}",
      },
    ]);
    gh.files = [
      ...gh.incrementalFilesByRange.get("head0001...head0002")!,
      {
        filename: "src/api/users.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "@@ -1,1 +1,2 @@\n+// existing",
      },
    ];

    const llm = new MockLlmClient();
    llm.walkthroughResponse = {
      tldr: "Added health check endpoint.",
      risk_level: "low",
      risk_reason: "Pure read-only helper.",
      categories: ["Feature"],
      highlights: ["Added `ok()` helper"],
      file_changes: [{ path: "src/api/health.ts", change_type: "added", summary: "Added ok()" }],
    };
    llm.findingsResponse = { findings: [] };

    const engine = new PullRequestReviewerEngine(gh, new PrReviewerAgent(llm));
    const result = await engine.reviewPullRequest({
      owner: "acme",
      repo: "webapp",
      prNumber: 42,
      trigger: "auto",
    });

    expect(result.incrementalFromSha).toBe("head0001");
    expect(result.reviewedFilesCount).toBe(1);
    expect(gh.issueComments).toHaveLength(1);
    expect(gh.issueComments[0]!.id).toBe(55);
    expect(extractBotState(gh.issueComments[0]!.body)?.lastReviewedSha).toBe("head0002");
  });

  it("skips draft PRs and WIP titles during auto review", async () => {
    const ghDraft = new InMemoryGitHubClient(makeBasePr({ draft: true }));
    const llm = new MockLlmClient();
    const engine = new PullRequestReviewerEngine(ghDraft, new PrReviewerAgent(llm));

    const draftResult = await engine.reviewPullRequest({
      owner: "acme",
      repo: "webapp",
      prNumber: 42,
      trigger: "auto",
    });
    expect(draftResult.skipped).toBe(true);
    expect(draftResult.skipReason).toContain("draft");

    ghDraft.pr = makeBasePr({ title: "[WIP] experiment" });
    const wipResult = await engine.reviewPullRequest({
      owner: "acme",
      repo: "webapp",
      prNumber: 42,
      trigger: "auto",
    });
    expect(wipResult.skipped).toBe(true);
    expect(wipResult.skipReason).toContain("ignore keyword");
    expect(llm.structuredCalls).toHaveLength(0);
  });
});
