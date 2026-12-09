import { minimatch } from "minimatch";
import type { ConfigOverrides } from "../config/loader.js";
import type { ReviewerConfig } from "../config/schema.js";
import {
  enrichChangedFiles,
  loadRepoInstructions,
  loadRepoReviewerConfig,
} from "../context/repo-context.js";
import { parseFilePatch } from "../diff/parser.js";
import type { GitHubPlatformClient, GitHubPrFile, IssueCommentRecord } from "../github/client.js";
import {
  extractBotState,
  formatInlineCommentBody,
  formatWalkthroughSummaryComment,
  SUMMARY_COMMENT_MARKER,
} from "../github/formatter.js";
import { addUsage, emptyUsage } from "../llm/client.js";
import type { PrReviewerAgent } from "../llm/reviewer-agent.js";
import { createLogger } from "../utils/logger.js";
import type { ChangedFile, PrWalkthroughSummary, PullRequestMetadata, ReviewResult } from "./types.js";

const logger = createLogger("pr-reviewer-engine");

export type ReviewTrigger = "auto" | "manual" | "cli";

export interface ReviewPullRequestOptions {
  owner: string;
  repo: string;
  prNumber: number;
  trigger: ReviewTrigger;
  forceFullReview?: boolean;
  summaryOnly?: boolean;
  dryRun?: boolean;
  configPath?: string;
  configOverrides?: ConfigOverrides;
}

export function findBotSummaryComment(
  issueComments: IssueCommentRecord[],
): IssueCommentRecord | undefined {
  for (let i = issueComments.length - 1; i >= 0; i -= 1) {
    const comment = issueComments[i]!;
    if (comment.body.includes(SUMMARY_COMMENT_MARKER)) {
      return comment;
    }
  }
  return undefined;
}

export function checkAutoReviewEligibility(
  pr: PullRequestMetadata,
  config: ReviewerConfig,
  summaryComment: IssueCommentRecord | undefined,
): string | null {
  if (!config.enabled || !config.reviews.auto_review.enabled) {
    return "Reviews are disabled in repository configuration.";
  }

  if (pr.draft && !config.reviews.auto_review.drafts) {
    return "Skipping draft pull request.";
  }

  const state = summaryComment ? extractBotState(summaryComment.body) : null;
  if (state?.paused) {
    return "Reviews are paused for this pull request (/resume to re-enable).";
  }

  const lowerTitle = pr.title.toLowerCase();
  for (const keyword of config.reviews.auto_review.ignore_title_keywords) {
    if (keyword.trim() && lowerTitle.includes(keyword.toLowerCase())) {
      return `PR title matches ignore keyword "${keyword}".`;
    }
  }

  const baseBranches = config.reviews.auto_review.base_branches;
  if (baseBranches.length > 0) {
    const matchesBase = baseBranches.some((pattern) => minimatch(pr.baseRef, pattern));
    if (!matchesBase) {
      return `Base branch "${pr.baseRef}" is not in configured base_branches.`;
    }
  }

  return null;
}

export class PullRequestReviewerEngine {
  constructor(
    private readonly github: GitHubPlatformClient,
    private readonly agent: PrReviewerAgent,
  ) {}

  async reviewPullRequest(options: ReviewPullRequestOptions): Promise<ReviewResult> {
    const pr = await this.github.getPullRequest(options.owner, options.repo, options.prNumber);
    const config = await loadRepoReviewerConfig(
      this.github,
      pr,
      options.configPath,
      options.configOverrides,
    );

    const needIssueComments =
      options.trigger === "auto" || !options.dryRun || !options.forceFullReview;
    const issueComments = needIssueComments
      ? await this.github.listIssueComments(pr.owner, pr.repo, pr.number)
      : [];
    const existingSummaryComment = findBotSummaryComment(issueComments);

    if (options.trigger === "auto") {
      const skipReason = checkAutoReviewEligibility(pr, config, existingSummaryComment);
      if (skipReason) {
        logger.info("Skipping auto review", { prNumber: pr.number, reason: skipReason });
        return {
          skipped: true,
          skipReason,
          reviewedSha: pr.headSha,
          findings: [],
          droppedFindingsCount: 0,
          reviewedFilesCount: 0,
          ignoredFilesCount: 0,
          usage: emptyUsage(),
        };
      }
    }

    const existingState = existingSummaryComment
      ? extractBotState(existingSummaryComment.body)
      : null;

    let incrementalFromSha: string | undefined;
    let rawFiles: GitHubPrFile[];

    if (
      !options.forceFullReview &&
      !options.summaryOnly &&
      config.reviews.incremental &&
      existingState?.lastReviewedSha
    ) {
      if (existingState.lastReviewedSha === pr.headSha) {
        return {
          skipped: true,
          skipReason: `Commit ${pr.headSha.slice(0, 7)} was already reviewed.`,
          reviewedSha: pr.headSha,
          findings: [],
          droppedFindingsCount: 0,
          reviewedFilesCount: 0,
          ignoredFilesCount: 0,
          usage: emptyUsage(),
        };
      }

      const incrementalFiles = await this.github.compareCommits(
        pr.owner,
        pr.repo,
        existingState.lastReviewedSha,
        pr.headSha,
      );
      if (incrementalFiles !== null) {
        rawFiles = incrementalFiles;
        incrementalFromSha = existingState.lastReviewedSha;
        logger.info("Running incremental review", {
          prNumber: pr.number,
          fromSha: incrementalFromSha,
          toSha: pr.headSha,
          fileCount: rawFiles.length,
        });
      } else {
        rawFiles = await this.github.listPullRequestFiles(pr.owner, pr.repo, pr.number);
      }
    } else {
      rawFiles = await this.github.listPullRequestFiles(pr.owner, pr.repo, pr.number);
    }

    const [{ reviewFiles, ignoredFilesCount }, existingReviewComments, repoInstructions] =
      await Promise.all([
        enrichChangedFiles({ github: this.github, pr, rawFiles, config }),
        this.github.listReviewComments(pr.owner, pr.repo, pr.number),
        loadRepoInstructions(this.github, pr, config),
      ]);

    let usage = emptyUsage();
    let summary: PrWalkthroughSummary | undefined;

    if ((config.reviews.summary || options.summaryOnly) && reviewFiles.length > 0) {
      const walkthroughFiles = incrementalFromSha
        ? await this.loadAllSummaryFiles(pr, config)
        : reviewFiles;

      const walkthroughResult = await this.agent.generateWalkthrough({
        pr,
        files: walkthroughFiles.length > 0 ? walkthroughFiles : reviewFiles,
        config,
        repoInstructions,
      });
      summary = walkthroughResult.summary;
      usage = addUsage(usage, walkthroughResult.usage);
    }

    let findings = [] as ReviewResult["findings"];
    let droppedFindingsCount = 0;

    if (!options.summaryOnly && reviewFiles.length > 0) {
      const reviewOutcome = await this.agent.reviewFiles({
        pr,
        files: reviewFiles,
        existingComments: existingReviewComments,
        config,
        repoInstructions,
      });
      findings = reviewOutcome.findings;
      droppedFindingsCount = reviewOutcome.droppedCount;
      usage = addUsage(usage, reviewOutcome.usage);
    }

    if (!options.dryRun) {
      const botLogin = await this.github.getBotLogin();
      const botMention = `@${botLogin.replace(/\[bot\]$/, "")}`;

      if (config.reviews.summary || options.summaryOnly || existingSummaryComment) {
        const summaryBody = formatWalkthroughSummaryComment({
          summary,
          findings,
          reviewedSha: pr.headSha,
          stateSha: options.summaryOnly ? existingState?.lastReviewedSha : pr.headSha,
          incrementalFromSha,
          reviewedFilesCount: reviewFiles.length,
          ignoredFilesCount,
          usage,
          config,
          botMention,
          paused: options.summaryOnly ? (existingState?.paused ?? false) : false,
        });

        await this.github.upsertSummaryComment(
          pr.owner,
          pr.repo,
          pr.number,
          existingSummaryComment?.id,
          summaryBody,
        );
      }

      if (!options.summaryOnly && findings.length > 0) {
        const hasCritical = findings.some((f) => f.severity === "critical");
        const event =
          config.reviews.request_changes_on_critical && hasCritical
            ? "REQUEST_CHANGES"
            : "COMMENT";

        const reviewBody =
          event === "REQUEST_CHANGES"
            ? `Found **${findings.length}** issue(s), including critical defects that should be addressed before merging.`
            : `Automated PR review completed with **${findings.length}** inline comment(s).`;

        await this.github.submitReview({
          owner: pr.owner,
          repo: pr.repo,
          prNumber: pr.number,
          commitId: pr.headSha,
          event,
          body: reviewBody,
          comments: findings.map((finding) => ({
            path: finding.path,
            line: finding.line,
            startLine: finding.startLine,
            side: finding.side,
            body: formatInlineCommentBody(finding),
          })),
        });
      }
    }

    return {
      skipped: false,
      incrementalFromSha,
      reviewedSha: pr.headSha,
      provider: config.llm.provider,
      model: config.llm.model,
      pr,
      reviewedFiles: reviewFiles,
      repoInstructions,
      summary,
      findings,
      droppedFindingsCount,
      reviewedFilesCount: reviewFiles.length,
      ignoredFilesCount,
      usage,
    };
  }

  private async loadAllSummaryFiles(
    pr: PullRequestMetadata,
    config: ReviewerConfig,
  ): Promise<ChangedFile[]> {
    const allRawFiles = await this.github.listPullRequestFiles(pr.owner, pr.repo, pr.number);
    return allRawFiles
      .filter((f) => f.patch.length > 0)
      .slice(0, 40)
      .map((file) => ({
        path: file.filename,
        previousPath: file.previousFilename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch,
        parsed: parseFilePatch(file.patch),
        pathInstructions: config.reviews.path_instructions
          .filter((entry) => minimatch(file.filename, entry.path, { dot: true }))
          .map((entry) => entry.instructions),
      }));
  }
}
