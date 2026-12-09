import type { ConfigOverrides } from "../config/loader.js";
import { loadRepoInstructions, loadRepoReviewerConfig } from "../context/repo-context.js";
import { parseFilePatch } from "../diff/parser.js";
import type { GitHubPlatformClient } from "../github/client.js";
import { encodeBotState, extractBotState } from "../github/formatter.js";
import type { PrReviewerAgent } from "../llm/reviewer-agent.js";
import { createLogger } from "../utils/logger.js";
import { findBotSummaryComment, PullRequestReviewerEngine } from "./reviewer.js";
import type { ChangedFile, ReviewCommentThreadMessage } from "./types.js";

const logger = createLogger("chat-handler");

export type ParsedCommand =
  | { type: "review" }
  | { type: "full_review" }
  | { type: "summary" }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "help" }
  | { type: "chat"; prompt: string }
  | { type: "none" };

export function parseCommentIntent(body: string, mentionTokens: string[]): ParsedCommand {
  const trimmed = body.trim();
  if (!trimmed) return { type: "none" };

  // Strip leading mention if user wrote "@pr-reviewer /review"
  let normalized = trimmed;
  let wasMentioned = false;

  for (const token of mentionTokens) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mentionRe = new RegExp(`(^|\\s)${escaped}\\b`, "i");
    if (mentionRe.test(normalized)) {
      wasMentioned = true;
      normalized = normalized.replace(mentionRe, " ").trim();
    }
  }

  const firstLine = (normalized.split(/\r?\n/)[0] ?? "").trim();
  const cmdMatch = /^\/(review|full-review|summary|pause|resume|help)\b/i.exec(firstLine);
  if (cmdMatch && cmdMatch[1]) {
    switch (cmdMatch[1].toLowerCase()) {
      case "review":
        return { type: "review" };
      case "full-review":
        return { type: "full_review" };
      case "summary":
        return { type: "summary" };
      case "pause":
        return { type: "pause" };
      case "resume":
        return { type: "resume" };
      case "help":
        return { type: "help" };
    }
  }

  if (wasMentioned) {
    return {
      type: "chat",
      prompt: normalized.length > 0 ? normalized : "Please explain or review this.",
    };
  }

  return { type: "none" };
}

export interface IssueCommentEventInput {
  owner: string;
  repo: string;
  prNumber: number;
  commentId: number;
  author: string;
  authorType?: string;
  body: string;
  configPath?: string;
  configOverrides?: ConfigOverrides;
}

export interface ReviewCommentEventInput {
  owner: string;
  repo: string;
  prNumber: number;
  commentId: number;
  inReplyToId?: number;
  path: string;
  line: number | null;
  diffHunk?: string;
  author: string;
  authorType?: string;
  body: string;
  configPath?: string;
  configOverrides?: ConfigOverrides;
}

export class PullRequestChatHandler {
  constructor(
    private readonly github: GitHubPlatformClient,
    private readonly agent: PrReviewerAgent,
    private readonly reviewerEngine: PullRequestReviewerEngine,
  ) {}

  async handleIssueComment(event: IssueCommentEventInput): Promise<void> {
    if (event.authorType === "Bot") return;

    const botLogin = await this.github.getBotLogin();
    if (event.author.toLowerCase() === botLogin.toLowerCase()) return;

    const pr = await this.github.getPullRequest(event.owner, event.repo, event.prNumber);
    const config = await loadRepoReviewerConfig(
      this.github,
      pr,
      event.configPath,
      event.configOverrides,
    );
    const mentions = this.resolveMentions(botLogin, config.chat.bot_mentions);
    const intent = parseCommentIntent(event.body, mentions);

    if (intent.type === "none") return;

    logger.info("Handling PR comment command", {
      prNumber: event.prNumber,
      intent: intent.type,
      author: event.author,
    });
    await this.github.addReaction(event.owner, event.repo, event.commentId, "issue", "eyes");

    switch (intent.type) {
      case "review":
        await this.reviewerEngine.reviewPullRequest({
          owner: event.owner,
          repo: event.repo,
          prNumber: event.prNumber,
          trigger: "manual",
          forceFullReview: false,
          configPath: event.configPath,
          configOverrides: event.configOverrides,
        });
        break;

      case "full_review":
        await this.reviewerEngine.reviewPullRequest({
          owner: event.owner,
          repo: event.repo,
          prNumber: event.prNumber,
          trigger: "manual",
          forceFullReview: true,
          configPath: event.configPath,
          configOverrides: event.configOverrides,
        });
        break;

      case "summary":
        await this.reviewerEngine.reviewPullRequest({
          owner: event.owner,
          repo: event.repo,
          prNumber: event.prNumber,
          trigger: "manual",
          summaryOnly: true,
          configPath: event.configPath,
          configOverrides: event.configOverrides,
        });
        break;

      case "pause":
        await this.setPausedState(event.owner, event.repo, event.prNumber, true);
        break;

      case "resume":
        await this.setPausedState(event.owner, event.repo, event.prNumber, false);
        break;

      case "help":
        await this.github.createIssueComment(
          event.owner,
          event.repo,
          event.prNumber,
          [
            "### PR Reviewer Commands",
            "- `/review` — Run an incremental review on new commits",
            "- `/full-review` — Re-review the entire pull request diff",
            "- `/summary` — Regenerate the walkthrough summary",
            "- `/pause` / `/resume` — Pause or resume automatic reviews on push",
            `- \`${mentions[0]} <question>\` — Ask a question about the PR or reply in any inline thread`,
          ].join("\n"),
        );
        break;

      case "chat": {
        if (!config.chat.auto_reply) return;
        const [prFiles, repoInstructions] = await Promise.all([
          this.github.listPullRequestFiles(event.owner, event.repo, event.prNumber),
          loadRepoInstructions(this.github, pr, config),
        ]);

        const diffOverview = prFiles
          .slice(0, 20)
          .map((f) => `### ${f.filename} (${f.status})\n${f.patch.slice(0, 1500)}`)
          .join("\n\n");

        const result = await this.agent.answerChatReply(
          {
            pr,
            userPrompt: intent.prompt,
            commentAuthor: event.author,
            diffHunk: diffOverview,
            threadHistory: [],
            repoInstructions,
          },
          config,
        );

        await this.github.createIssueComment(
          event.owner,
          event.repo,
          event.prNumber,
          result.replyMarkdown,
        );
        break;
      }
    }

    await this.github.addReaction(event.owner, event.repo, event.commentId, "issue", "+1");
  }

  async handleReviewComment(event: ReviewCommentEventInput): Promise<void> {
    if (event.authorType === "Bot") return;

    const botLogin = await this.github.getBotLogin();
    if (event.author.toLowerCase() === botLogin.toLowerCase()) return;

    const pr = await this.github.getPullRequest(event.owner, event.repo, event.prNumber);
    const config = await loadRepoReviewerConfig(
      this.github,
      pr,
      event.configPath,
      event.configOverrides,
    );
    if (!config.chat.auto_reply) return;

    const allReviewComments = await this.github.listReviewComments(
      event.owner,
      event.repo,
      event.prNumber,
    );

    const rootId = event.inReplyToId ?? event.commentId;
    const threadComments = allReviewComments
      .filter((c) => c.id === rootId || c.inReplyToId === rootId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    const botParticipatedInThread = threadComments.some((c) => c.isBot);
    const mentions = this.resolveMentions(botLogin, config.chat.bot_mentions);
    const intent = parseCommentIntent(event.body, mentions);

    if (intent.type === "none" && !botParticipatedInThread) {
      return;
    }

    await this.github.addReaction(event.owner, event.repo, event.commentId, "review", "eyes");

    if (intent.type === "review" || intent.type === "full_review") {
      await this.reviewerEngine.reviewPullRequest({
        owner: event.owner,
        repo: event.repo,
        prNumber: event.prNumber,
        trigger: "manual",
        forceFullReview: intent.type === "full_review",
        configPath: event.configPath,
        configOverrides: event.configOverrides,
      });
      await this.github.addReaction(event.owner, event.repo, event.commentId, "review", "+1");
      return;
    }

    const promptText = intent.type === "chat" ? intent.prompt : event.body.trim();

    const [prFiles, fullContent, repoInstructions] = await Promise.all([
      this.github.listPullRequestFiles(event.owner, event.repo, event.prNumber),
      this.github.getFileContent(event.owner, event.repo, event.path, pr.headSha),
      loadRepoInstructions(this.github, pr, config),
    ]);

    const matchingFile = prFiles.find((f) => f.filename === event.path);
    const changedFile: ChangedFile | undefined = matchingFile
      ? {
          path: matchingFile.filename,
          previousPath: matchingFile.previousFilename,
          status: matchingFile.status,
          additions: matchingFile.additions,
          deletions: matchingFile.deletions,
          patch: matchingFile.patch,
          parsed: parseFilePatch(matchingFile.patch),
          fullContent,
          pathInstructions: [],
        }
      : fullContent
        ? {
            path: event.path,
            status: "modified",
            additions: 0,
            deletions: 0,
            patch: event.diffHunk ?? "",
            parsed: parseFilePatch(event.diffHunk ?? ""),
            fullContent,
            pathInstructions: [],
          }
        : undefined;

    const threadHistory: ReviewCommentThreadMessage[] = threadComments
      .filter((c) => c.id !== event.commentId)
      .map((c) => ({
        author: c.author,
        isBot: c.isBot,
        body: c.body,
        createdAt: c.createdAt,
      }));

    const result = await this.agent.answerChatReply(
      {
        pr,
        userPrompt: promptText,
        commentAuthor: event.author,
        file: changedFile,
        targetLine: event.line ?? undefined,
        diffHunk: event.diffHunk,
        threadHistory,
        repoInstructions,
      },
      config,
    );

    await this.github.replyToReviewComment(
      event.owner,
      event.repo,
      event.prNumber,
      rootId,
      result.replyMarkdown,
    );
    await this.github.addReaction(event.owner, event.repo, event.commentId, "review", "+1");
  }

  private resolveMentions(botLogin: string, configuredMentions: string[]): string[] {
    const cleanLogin = botLogin.replace(/\[bot\]$/, "");
    const envName = process.env.BOT_NAME;
    const set = new Set<string>([
      "@pr-reviewer",
      `@${cleanLogin}`,
      ...(envName ? [`@${envName}`] : []),
      ...configuredMentions.map((m) => (m.startsWith("@") ? m : `@${m}`)),
    ]);
    return Array.from(set);
  }

  private async setPausedState(
    owner: string,
    repo: string,
    prNumber: number,
    paused: boolean,
  ): Promise<void> {
    const issueComments = await this.github.listIssueComments(owner, repo, prNumber);
    const summaryComment = findBotSummaryComment(issueComments);

    if (summaryComment) {
      const currentState = extractBotState(summaryComment.body) ?? {};
      const nextMarker = encodeBotState({
        ...currentState,
        paused,
        updatedAt: new Date().toISOString(),
      });
      const updatedBody = summaryComment.body.replace(
        /<!--\s*pr-reviewer-state:\s*\{[\s\S]*?\}\s*-->/,
        nextMarker,
      );
      await this.github.upsertSummaryComment(owner, repo, prNumber, summaryComment.id, updatedBody);
    }

    await this.github.createIssueComment(
      owner,
      repo,
      prNumber,
      paused
        ? "Auto-reviews are now **paused** for this pull request. Comment `/resume` or `/review` anytime."
        : "Auto-reviews are now **resumed** for this pull request.",
    );
  }
}
