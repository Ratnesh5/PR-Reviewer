import type { ExistingReviewComment, PullRequestMetadata } from "../src/core/types.js";
import type {
  GitHubPlatformClient,
  GitHubPrFile,
  IssueCommentRecord,
  SubmitReviewParams,
} from "../src/github/client.js";
import type { LlmClient, StructuredPromptParams, TextPromptParams } from "../src/llm/client.js";

export class InMemoryGitHubClient implements GitHubPlatformClient {
  public pr: PullRequestMetadata;
  public files: GitHubPrFile[] = [];
  public incrementalFilesByRange = new Map<string, GitHubPrFile[] | null>();
  public repoFiles = new Map<string, string>();
  public issueComments: IssueCommentRecord[] = [];
  public reviewComments: ExistingReviewComment[] = [];
  public submittedReviews: SubmitReviewParams[] = [];
  public reactions: Array<{ kind: string; commentId: number; content: string }> = [];
  private nextCommentId = 100;

  constructor(pr: PullRequestMetadata) {
    this.pr = pr;
  }

  async getBotLogin(): Promise<string> {
    return "pr-reviewer[bot]";
  }

  async getPullRequest(): Promise<PullRequestMetadata> {
    return this.pr;
  }

  async listPullRequestFiles(): Promise<GitHubPrFile[]> {
    return this.files;
  }

  async compareCommits(
    _owner: string,
    _repo: string,
    baseSha: string,
    headSha: string,
  ): Promise<GitHubPrFile[] | null> {
    return this.incrementalFilesByRange.get(`${baseSha}...${headSha}`) ?? null;
  }

  async getFileContent(
    _owner: string,
    _repo: string,
    filePath: string,
    ref: string,
  ): Promise<string | undefined> {
    return this.repoFiles.get(`${ref}:${filePath}`) ?? this.repoFiles.get(filePath);
  }

  async listIssueComments(): Promise<IssueCommentRecord[]> {
    return this.issueComments;
  }

  async upsertSummaryComment(
    _owner: string,
    _repo: string,
    _prNumber: number,
    existingCommentId: number | undefined,
    body: string,
  ): Promise<number> {
    if (existingCommentId !== undefined) {
      const target = this.issueComments.find((c) => c.id === existingCommentId);
      if (target) {
        target.body = body;
        return target.id;
      }
    }
    const id = this.nextCommentId++;
    this.issueComments.push({
      id,
      body,
      author: "pr-reviewer[bot]",
      createdAt: new Date().toISOString(),
      isBot: true,
    });
    return id;
  }

  async listReviewComments(): Promise<ExistingReviewComment[]> {
    return this.reviewComments;
  }

  async submitReview(params: SubmitReviewParams) {
    this.submittedReviews.push(params);
    for (const c of params.comments) {
      this.reviewComments.push({
        id: this.nextCommentId++,
        path: c.path,
        line: c.line,
        side: c.side,
        body: c.body,
        author: "pr-reviewer[bot]",
        createdAt: new Date().toISOString(),
        isBot: true,
      });
    }
    return { postedCount: params.comments.length, failedCount: 0 };
  }

  async replyToReviewComment(
    _owner: string,
    _repo: string,
    _prNumber: number,
    commentId: number,
    body: string,
  ): Promise<void> {
    this.reviewComments.push({
      id: this.nextCommentId++,
      path: "unknown",
      line: null,
      side: "RIGHT",
      body,
      author: "pr-reviewer[bot]",
      inReplyToId: commentId,
      createdAt: new Date().toISOString(),
      isBot: true,
    });
  }

  async createIssueComment(
    _owner: string,
    _repo: string,
    _prNumber: number,
    body: string,
  ): Promise<void> {
    this.issueComments.push({
      id: this.nextCommentId++,
      body,
      author: "pr-reviewer[bot]",
      createdAt: new Date().toISOString(),
      isBot: true,
    });
  }

  async addReaction(
    _owner: string,
    _repo: string,
    commentId: number,
    kind: "issue" | "review",
    content: "+1" | "eyes" | "rocket",
  ): Promise<void> {
    this.reactions.push({ kind, commentId, content });
  }
}

export class MockLlmClient implements LlmClient {
  public structuredCalls: StructuredPromptParams[] = [];
  public textCalls: TextPromptParams[] = [];
  public walkthroughResponse: unknown;
  public findingsResponse: unknown;
  public textResponse = "Looks good! Here is the explanation.";

  async generateStructured<T = unknown>(params: StructuredPromptParams) {
    this.structuredCalls.push(params);
    const input =
      params.tool.name === "submit_pr_walkthrough"
        ? this.walkthroughResponse
        : this.findingsResponse;
    return {
      input: input as T,
      usage: {
        inputTokens: 1200,
        outputTokens: 350,
        cacheCreationInputTokens: 200,
        cacheReadInputTokens: 800,
      },
    };
  }

  async generateText(params: TextPromptParams) {
    this.textCalls.push(params);
    return {
      text: this.textResponse,
      usage: {
        inputTokens: 500,
        outputTokens: 120,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 300,
      },
    };
  }
}

export function makeBasePr(overrides: Partial<PullRequestMetadata> = {}): PullRequestMetadata {
  return {
    owner: "acme",
    repo: "webapp",
    number: 42,
    title: "feat: add user lookup endpoint",
    body: "Adds `/users/:id` handler.",
    author: "alice",
    baseRef: "main",
    headRef: "feat/user-lookup",
    baseSha: "base0001",
    headSha: "head0001",
    draft: false,
    htmlUrl: "https://github.com/acme/webapp/pull/42",
    labels: ["backend"],
    ...overrides,
  };
}
