import * as core from "@actions/core";
import * as github from "@actions/github";
import type { ConfigOverrides } from "../config/loader.js";
import { LlmProviderSchema, type Severity } from "../config/schema.js";
import { PullRequestChatHandler } from "../core/chat-handler.js";
import { PullRequestReviewerEngine } from "../core/reviewer.js";
import { createTokenGitHubClient } from "../github/client.js";
import { createLlmClient } from "../llm/client.js";
import { PrReviewerAgent } from "../llm/reviewer-agent.js";

const AUTO_REVIEW_ACTIONS = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);

function parseOptionalOverrides(): ConfigOverrides {
  const providerRaw = core.getInput("provider") || process.env.LLM_PROVIDER || undefined;
  const model = core.getInput("model") || process.env.LLM_MODEL || undefined;
  const baseUrl = core.getInput("base-url") || process.env.LLM_BASE_URL || undefined;
  const profileRaw = core.getInput("profile") || undefined;
  const minSeverityRaw = core.getInput("min-severity") || undefined;
  const maxCommentsRaw = core.getInput("max-comments") || undefined;
  const requestChangesRaw = core.getInput("request-changes-on-critical") || undefined;

  const overrides: ConfigOverrides = {};

  if (providerRaw) {
    const parsed = LlmProviderSchema.safeParse(providerRaw.toLowerCase());
    if (!parsed.success) {
      throw new Error(
        `Invalid provider "${providerRaw}". Expected one of: ${LlmProviderSchema.options.join(", ")}.`,
      );
    }
    overrides.provider = parsed.data;
  }

  if (model) overrides.model = model;
  if (baseUrl) overrides.baseUrl = baseUrl;

  if (profileRaw === "chill" || profileRaw === "assertive") {
    overrides.profile = profileRaw;
  }
  if (
    minSeverityRaw === "critical" ||
    minSeverityRaw === "major" ||
    minSeverityRaw === "minor" ||
    minSeverityRaw === "nitpick"
  ) {
    overrides.minSeverity = minSeverityRaw as Severity;
  }
  if (maxCommentsRaw) {
    const num = Number(maxCommentsRaw);
    if (Number.isInteger(num) && num > 0) overrides.maxComments = num;
  }
  if (requestChangesRaw === "true" || requestChangesRaw === "false") {
    overrides.requestChangesOnCritical = requestChangesRaw === "true";
  }

  return overrides;
}

export async function runAction(): Promise<void> {
  const explicitApiKey =
    core.getInput("api-key") || core.getInput("anthropic-api-key") || undefined;

  const githubToken = core.getInput("github-token") || process.env.GITHUB_TOKEN || "";
  if (!githubToken) {
    throw new Error("Missing `github-token` input or `GITHUB_TOKEN` environment variable.");
  }

  const configPath = core.getInput("config-path") || undefined;
  const overrides = parseOptionalOverrides();
  const { owner, repo } = github.context.repo;
  const eventName = github.context.eventName;
  const payload = github.context.payload as Record<string, any>;

  const ghClient = createTokenGitHubClient(githubToken, "github-actions[bot]");
  const agent = new PrReviewerAgent((config) =>
    createLlmClient({
      provider: config.llm.provider,
      apiKey: explicitApiKey,
      baseUrl: config.llm.base_url,
    }),
  );
  const reviewerEngine = new PullRequestReviewerEngine(ghClient, agent);
  const chatHandler = new PullRequestChatHandler(ghClient, agent, reviewerEngine);

  if (eventName === "pull_request" || eventName === "pull_request_target") {
    const action = String(payload.action ?? "");
    if (action && !AUTO_REVIEW_ACTIONS.has(action)) {
      core.info(`Ignoring pull_request action "${action}".`);
      core.setOutput("skipped", "true");
      core.setOutput("findings-count", "0");
      core.setOutput("reviewed-files-count", "0");
      return;
    }

    const prNumber = Number(payload.pull_request?.number ?? github.context.issue.number);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error("Unable to determine pull request number from GitHub event payload.");
    }

    const result = await reviewerEngine.reviewPullRequest({
      owner,
      repo,
      prNumber,
      trigger: "auto",
      configPath,
      configOverrides: overrides,
    });

    core.setOutput("skipped", String(result.skipped));
    core.setOutput("findings-count", String(result.findings.length));
    core.setOutput("reviewed-files-count", String(result.reviewedFilesCount));
    if (result.skipped && result.skipReason) {
      core.info(`Review skipped: ${result.skipReason}`);
    } else {
      core.info(
        `Review complete: ${result.reviewedFilesCount} files reviewed, ${result.findings.length} inline comments posted.`,
      );
    }
    return;
  }

  if (eventName === "issue_comment") {
    if (!payload.issue?.pull_request || payload.action !== "created") {
      core.info("Ignoring non-PR or non-created issue_comment event.");
      return;
    }

    await chatHandler.handleIssueComment({
      owner,
      repo,
      prNumber: Number(payload.issue.number),
      commentId: Number(payload.comment.id),
      author: String(payload.comment.user?.login ?? "unknown"),
      authorType: payload.comment.user?.type ? String(payload.comment.user.type) : undefined,
      body: String(payload.comment.body ?? ""),
      configPath,
      configOverrides: overrides,
    });
    return;
  }

  if (eventName === "pull_request_review_comment") {
    if (payload.action !== "created") {
      core.info("Ignoring non-created pull_request_review_comment event.");
      return;
    }

    await chatHandler.handleReviewComment({
      owner,
      repo,
      prNumber: Number(payload.pull_request.number),
      commentId: Number(payload.comment.id),
      inReplyToId: payload.comment.in_reply_to_id
        ? Number(payload.comment.in_reply_to_id)
        : undefined,
      path: String(payload.comment.path ?? ""),
      line: payload.comment.line ? Number(payload.comment.line) : null,
      diffHunk: payload.comment.diff_hunk ? String(payload.comment.diff_hunk) : undefined,
      author: String(payload.comment.user?.login ?? "unknown"),
      authorType: payload.comment.user?.type ? String(payload.comment.user.type) : undefined,
      body: String(payload.comment.body ?? ""),
      configPath,
      configOverrides: overrides,
    });
    return;
  }

  if (eventName === "workflow_dispatch") {
    const prNumberRaw = core.getInput("pr-number") || String(payload.inputs?.pr_number ?? "");
    const prNumber = Number(prNumberRaw);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error("workflow_dispatch requires `pr-number` input.");
    }
    const result = await reviewerEngine.reviewPullRequest({
      owner,
      repo,
      prNumber,
      trigger: "manual",
      forceFullReview: true,
      configPath,
      configOverrides: overrides,
    });
    core.setOutput("skipped", String(result.skipped));
    core.setOutput("findings-count", String(result.findings.length));
    core.setOutput("reviewed-files-count", String(result.reviewedFilesCount));
    return;
  }

  core.info(`Unsupported event "${eventName}"; nothing to do.`);
}

// Run when executed directly as Action entrypoint (skip during unit test imports)
if (process.env.VITEST === undefined) {
  runAction().catch((error) => {
    core.setFailed(error instanceof Error ? error.message : String(error));
  });
}
