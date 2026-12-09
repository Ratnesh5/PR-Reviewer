import { Octokit } from "@octokit/rest";
import type { ExistingReviewComment, PullRequestMetadata } from "../core/types.js";
import type { DiffSide } from "../diff/parser.js";
import { createLogger } from "../utils/logger.js";
import { FINDING_COMMENT_MARKER, SUMMARY_COMMENT_MARKER } from "./formatter.js";

const logger = createLogger("github-client");

export interface GitHubPrFile {
  filename: string;
  previousFilename?: string;
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  patch: string;
}

export interface IssueCommentRecord {
  id: number;
  body: string;
  author: string;
  createdAt: string;
  isBot: boolean;
}

export interface ReviewDraftComment {
  path: string;
  line: number;
  startLine?: number;
  side: DiffSide;
  body: string;
}

export interface SubmitReviewParams {
  owner: string;
  repo: string;
  prNumber: number;
  commitId: string;
  event: "COMMENT" | "REQUEST_CHANGES";
  body: string;
  comments: ReviewDraftComment[];
}

export interface SubmitReviewOutcome {
  postedCount: number;
  failedCount: number;
}

export interface GitHubPlatformClient {
  getBotLogin(): Promise<string>;
  getPullRequest(owner: string, repo: string, prNumber: number): Promise<PullRequestMetadata>;
  listPullRequestFiles(owner: string, repo: string, prNumber: number): Promise<GitHubPrFile[]>;
  compareCommits(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
  ): Promise<GitHubPrFile[] | null>;
  getFileContent(
    owner: string,
    repo: string,
    filePath: string,
    ref: string,
  ): Promise<string | undefined>;
  listIssueComments(owner: string, repo: string, prNumber: number): Promise<IssueCommentRecord[]>;
  upsertSummaryComment(
    owner: string,
    repo: string,
    prNumber: number,
    existingCommentId: number | undefined,
    body: string,
  ): Promise<number>;
  listReviewComments(owner: string, repo: string, prNumber: number): Promise<ExistingReviewComment[]>;
  submitReview(params: SubmitReviewParams): Promise<SubmitReviewOutcome>;
  replyToReviewComment(
    owner: string,
    repo: string,
    prNumber: number,
    commentId: number,
    body: string,
  ): Promise<void>;
  createIssueComment(owner: string, repo: string, prNumber: number, body: string): Promise<void>;
  addReaction(
    owner: string,
    repo: string,
    commentId: number,
    kind: "issue" | "review",
    content: "+1" | "eyes" | "rocket",
  ): Promise<void>;
}

function normalizeFileStatus(
  status: string | undefined,
): "added" | "modified" | "removed" | "renamed" {
  if (status === "added" || status === "removed" || status === "renamed") {
    return status;
  }
  return "modified";
}

function isBotAuthor(login: string | undefined, userType: string | undefined, botLogin: string, body: string): boolean {
  if (body.includes(SUMMARY_COMMENT_MARKER) || body.includes(FINDING_COMMENT_MARKER)) {
    return true;
  }
  if (login && login.toLowerCase() === botLogin.toLowerCase()) {
    return true;
  }
  return userType === "Bot" && login?.toLowerCase().startsWith(botLogin.toLowerCase().replace(/\[bot\]$/, "")) === true;
}

export class OctokitGitHubClient implements GitHubPlatformClient {
  private cachedBotLogin?: string;

  constructor(
    private readonly octokit: Octokit,
    botLoginHint?: string,
  ) {
    this.cachedBotLogin = botLoginHint;
  }

  async getBotLogin(): Promise<string> {
    if (this.cachedBotLogin) return this.cachedBotLogin;
    try {
      const { data } = await this.octokit.rest.users.getAuthenticated();
      this.cachedBotLogin = data.login;
      return this.cachedBotLogin;
    } catch {
      // GitHub App installation tokens cannot call /user; fallback to env or default
      this.cachedBotLogin = process.env.BOT_NAME
        ? `${process.env.BOT_NAME}[bot]`
        : "pr-reviewer[bot]";
      return this.cachedBotLogin;
    }
  }

  async getPullRequest(owner: string, repo: string, prNumber: number): Promise<PullRequestMetadata> {
    try {
      const { data } = await this.octokit.rest.pulls.get({
        owner,
        repo,
        pull_number: prNumber,
      });

      return {
        owner,
        repo,
        number: data.number,
        title: data.title,
        body: data.body ?? "",
        author: data.user?.login ?? "unknown",
        baseRef: data.base.ref,
        headRef: data.head.ref,
        baseSha: data.base.sha,
        headSha: data.head.sha,
        draft: Boolean(data.draft),
        htmlUrl: data.html_url,
        labels: (data.labels ?? []).map((l) => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean),
      };
    } catch (error) {
      throw wrapGitHubApiError(error, `${owner}/${repo}#${prNumber}`);
    }
  }

  async listPullRequestFiles(owner: string, repo: string, prNumber: number): Promise<GitHubPrFile[]> {
    const files = await this.octokit.paginate(this.octokit.rest.pulls.listFiles, {
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    });

    return files.map((file) => ({
      filename: file.filename,
      previousFilename: file.previous_filename,
      status: normalizeFileStatus(file.status),
      additions: file.additions,
      deletions: file.deletions,
      patch: file.patch ?? "",
    }));
  }

  async compareCommits(
    owner: string,
    repo: string,
    baseSha: string,
    headSha: string,
  ): Promise<GitHubPrFile[] | null> {
    try {
      const { data } = await this.octokit.rest.repos.compareCommitsWithBasehead({
        owner,
        repo,
        basehead: `${baseSha}...${headSha}`,
        per_page: 100,
      });

      if (data.status === "diverged") {
        // Force-push or rebase changed history; caller should fall back to full PR diff
        return null;
      }

      return (data.files ?? []).map((file) => ({
        filename: file.filename,
        previousFilename: file.previous_filename,
        status: normalizeFileStatus(file.status),
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch ?? "",
      }));
    } catch (error) {
      logger.warn("Failed to compare commits for incremental diff; falling back to full PR diff", {
        baseSha,
        headSha,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  async getFileContent(
    owner: string,
    repo: string,
    filePath: string,
    ref: string,
  ): Promise<string | undefined> {
    try {
      const { data } = await this.octokit.rest.repos.getContent({
        owner,
        repo,
        path: filePath,
        ref,
      });

      if (Array.isArray(data) || data.type !== "file" || !("content" in data) || !data.content) {
        return undefined;
      }

      const decoded = Buffer.from(data.content, "base64");
      // Skip binary files containing null bytes
      if (decoded.includes(0)) {
        return undefined;
      }
      return decoded.toString("utf8");
    } catch {
      return undefined;
    }
  }

  async listIssueComments(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<IssueCommentRecord[]> {
    const botLogin = await this.getBotLogin();
    const comments = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      owner,
      repo,
      issue_number: prNumber,
      per_page: 100,
    });

    return comments.map((c) => {
      const body = c.body ?? "";
      return {
        id: c.id,
        body,
        author: c.user?.login ?? "unknown",
        createdAt: c.created_at,
        isBot: isBotAuthor(c.user?.login, c.user?.type, botLogin, body),
      };
    });
  }

  async upsertSummaryComment(
    owner: string,
    repo: string,
    prNumber: number,
    existingCommentId: number | undefined,
    body: string,
  ): Promise<number> {
    if (existingCommentId !== undefined) {
      const { data } = await this.octokit.rest.issues.updateComment({
        owner,
        repo,
        comment_id: existingCommentId,
        body,
      });
      return data.id;
    }

    const { data } = await this.octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    });
    return data.id;
  }

  async listReviewComments(
    owner: string,
    repo: string,
    prNumber: number,
  ): Promise<ExistingReviewComment[]> {
    const botLogin = await this.getBotLogin();
    const comments = await this.octokit.paginate(this.octokit.rest.pulls.listReviewComments, {
      owner,
      repo,
      pull_number: prNumber,
      per_page: 100,
    });

    return comments.map((c) => {
      const body = c.body ?? "";
      return {
        id: c.id,
        path: c.path,
        line: c.line ?? c.original_line ?? null,
        side: c.side === "LEFT" ? "LEFT" : "RIGHT",
        body,
        author: c.user?.login ?? "unknown",
        inReplyToId: c.in_reply_to_id,
        createdAt: c.created_at,
        isBot: isBotAuthor(c.user?.login, c.user?.type, botLogin, body),
      };
    });
  }

  async submitReview(params: SubmitReviewParams): Promise<SubmitReviewOutcome> {
    if (params.comments.length === 0) {
      return { postedCount: 0, failedCount: 0 };
    }

    const toApiComment = (c: ReviewDraftComment) => ({
      path: c.path,
      line: c.line,
      side: c.side,
      ...(c.startLine !== undefined && c.startLine < c.line
        ? { start_line: c.startLine, start_side: c.side }
        : {}),
      body: c.body,
    });

    try {
      await this.octokit.rest.pulls.createReview({
        owner: params.owner,
        repo: params.repo,
        pull_number: params.prNumber,
        commit_id: params.commitId,
        event: params.event,
        body: params.body,
        comments: params.comments.map(toApiComment),
      });
      return { postedCount: params.comments.length, failedCount: 0 };
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status !== 422) {
        throw error;
      }

      // If GitHub rejects one comment in the batch (e.g. edge-case line mapping),
      // post valid comments individually so the rest of the review is preserved.
      logger.warn("Batch review failed with 422; falling back to individual comment posting", {
        prNumber: params.prNumber,
        commentCount: params.comments.length,
      });

      let postedCount = 0;
      let failedCount = 0;

      for (const comment of params.comments) {
        try {
          await this.octokit.rest.pulls.createReviewComment({
            owner: params.owner,
            repo: params.repo,
            pull_number: params.prNumber,
            commit_id: params.commitId,
            path: comment.path,
            line: comment.line,
            side: comment.side,
            ...(comment.startLine !== undefined && comment.startLine < comment.line
              ? { start_line: comment.startLine, start_side: comment.side }
              : {}),
            body: comment.body,
          });
          postedCount += 1;
        } catch (singleError) {
          failedCount += 1;
          logger.warn("Individual inline comment rejected by GitHub", {
            path: comment.path,
            line: comment.line,
            error: singleError instanceof Error ? singleError.message : String(singleError),
          });
        }
      }

      if (params.event === "REQUEST_CHANGES" && postedCount > 0) {
        await this.octokit.rest.pulls.createReview({
          owner: params.owner,
          repo: params.repo,
          pull_number: params.prNumber,
          commit_id: params.commitId,
          event: "REQUEST_CHANGES",
          body: params.body || "Critical issues detected in this pull request.",
        });
      }

      return { postedCount, failedCount };
    }
  }

  async replyToReviewComment(
    owner: string,
    repo: string,
    prNumber: number,
    commentId: number,
    body: string,
  ): Promise<void> {
    await this.octokit.rest.pulls.createReplyForReviewComment({
      owner,
      repo,
      pull_number: prNumber,
      comment_id: commentId,
      body,
    });
  }

  async createIssueComment(
    owner: string,
    repo: string,
    prNumber: number,
    body: string,
  ): Promise<void> {
    await this.octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: prNumber,
      body,
    });
  }

  async addReaction(
    owner: string,
    repo: string,
    commentId: number,
    kind: "issue" | "review",
    content: "+1" | "eyes" | "rocket",
  ): Promise<void> {
    try {
      if (kind === "review") {
        await this.octokit.rest.reactions.createForPullRequestReviewComment({
          owner,
          repo,
          comment_id: commentId,
          content,
        });
      } else {
        await this.octokit.rest.reactions.createForIssueComment({
          owner,
          repo,
          comment_id: commentId,
          content,
        });
      }
    } catch {
      // Reactions are best-effort UI polish
    }
  }
}

function wrapGitHubApiError(error: unknown, target: string): Error {
  if (error && typeof error === "object") {
    const status = (error as { status?: number }).status;
    const message = error instanceof Error ? error.message : String(error);
    if ((status === 403 || status === 429) && /rate limit/i.test(message)) {
      return new Error(
        `GitHub API rate limit reached while fetching ${target}. Set GITHUB_TOKEN or run \`gh auth login\` (or \`pr-reviewer setup\`) for 5,000 req/hr.`,
      );
    }
    if (status === 404) {
      return new Error(
        `Could not find ${target} on GitHub. If it is a private repository, provide a GITHUB_TOKEN.`,
      );
    }
  }
  return error instanceof Error ? error : new Error(String(error));
}

export function createTokenGitHubClient(token: string, botLoginHint?: string): OctokitGitHubClient {
  const octokit = new Octokit({ auth: token });
  return new OctokitGitHubClient(octokit, botLoginHint);
}

export function createPublicGitHubClient(): OctokitGitHubClient {
  const octokit = new Octokit();
  return new OctokitGitHubClient(octokit, "pr-reviewer[bot]");
}
