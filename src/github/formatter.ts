import type { ReviewerConfig, ReviewCategory, Severity } from "../config/schema.js";
import type { InlineFinding, PrWalkthroughSummary, TokenUsage } from "../core/types.js";

export const SUMMARY_COMMENT_MARKER = "<!-- pr-reviewer-summary -->";
export const FINDING_COMMENT_MARKER = "<!-- pr-reviewer-finding -->";
const STATE_MARKER_RE = /<!--\s*pr-reviewer-state:\s*(\{[\s\S]*?\})\s*-->/;

export interface BotPrState {
  lastReviewedSha?: string;
  paused?: boolean;
  updatedAt?: string;
}

const SEVERITY_BADGE: Record<Severity, string> = {
  critical: "**[CRITICAL]**",
  major: "**[MAJOR]**",
  minor: "**[MINOR]**",
  nitpick: "**[NITPICK]**",
};

const CATEGORY_LABEL: Record<ReviewCategory, string> = {
  bug: "Bug",
  security: "Security",
  performance: "Performance",
  error_handling: "Error Handling",
  maintainability: "Maintainability",
  testing: "Testing",
  documentation: "Documentation",
  style: "Style",
};

const RISK_BADGE: Record<PrWalkthroughSummary["riskLevel"], string> = {
  low: "Low Risk",
  medium: "Medium Risk",
  high: "High Risk",
};

export function extractBotState(commentBody: string): BotPrState | null {
  const match = STATE_MARKER_RE.exec(commentBody);
  if (!match || !match[1]) return null;
  try {
    const parsed = JSON.parse(match[1]) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    return {
      lastReviewedSha: typeof obj.lastReviewedSha === "string" ? obj.lastReviewedSha : undefined,
      paused: typeof obj.paused === "boolean" ? obj.paused : undefined,
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : undefined,
    };
  } catch {
    return null;
  }
}

export function encodeBotState(state: BotPrState): string {
  return `<!-- pr-reviewer-state: ${JSON.stringify(state)} -->`;
}

export function formatInlineCommentBody(finding: InlineFinding): string {
  const severityBadge = SEVERITY_BADGE[finding.severity];
  const categoryLabel = CATEGORY_LABEL[finding.category];
  const parts: string[] = [
    `${severityBadge} **${categoryLabel}** — **${finding.title}**`,
    "",
    finding.body.trim(),
  ];

  if (finding.suggestion !== undefined && finding.suggestion.length > 0) {
    // Choose a fence longer than any backtick run inside the suggestion code
    const fence = finding.suggestion.includes("```") ? "````" : "```";
    parts.push("", `${fence}suggestion`, finding.suggestion, fence);
  }

  parts.push("", FINDING_COMMENT_MARKER);
  return parts.join("\n");
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function formatWalkthroughSummaryComment(params: {
  summary?: PrWalkthroughSummary;
  findings: InlineFinding[];
  reviewedSha: string;
  stateSha?: string;
  incrementalFromSha?: string;
  reviewedFilesCount: number;
  ignoredFilesCount: number;
  usage: TokenUsage;
  config: ReviewerConfig;
  botMention: string;
  paused?: boolean;
}): string {
  const lastReviewedSha = "stateSha" in params ? params.stateSha : params.reviewedSha;
  const stateMarker = encodeBotState({
    lastReviewedSha,
    paused: params.paused ?? false,
    updatedAt: new Date().toISOString(),
  });

  const lines: string[] = [SUMMARY_COMMENT_MARKER, stateMarker, "## AI Pull Request Review", ""];

  if (params.incrementalFromSha) {
    lines.push(
      `> Incremental review for commits \`${params.incrementalFromSha.slice(0, 7)}..${params.reviewedSha.slice(0, 7)}\``,
      "",
    );
  } else {
    lines.push(`> Reviewed commit \`${params.reviewedSha.slice(0, 7)}\``, "");
  }

  if (params.summary) {
    const categoriesStr =
      params.summary.categories.length > 0
        ? params.summary.categories.map((c) => `\`${c}\``).join(" ")
        : "`General`";
    lines.push(
      `**Risk:** \`${RISK_BADGE[params.summary.riskLevel]}\` — ${params.summary.riskReason}`,
      `**Categories:** ${categoriesStr}`,
      "",
      "### Summary",
      params.summary.tldr,
      "",
    );

    if (params.summary.highlights.length > 0) {
      lines.push("### Key Changes", ...params.summary.highlights.map((h) => `- ${h}`), "");
    }

    if (params.summary.sequenceDiagramMermaid) {
      lines.push(
        "### Architecture / Flow",
        "```mermaid",
        params.summary.sequenceDiagramMermaid,
        "```",
        "",
      );
    }

    if (params.summary.fileChanges.length > 0) {
      const tableLines = [
        "| File | Change | Summary |",
        "| --- | --- | --- |",
        ...params.summary.fileChanges.map(
          (f) =>
            `| \`${escapeMarkdownCell(f.path)}\` | ${f.changeType} | ${escapeMarkdownCell(f.summary)} |`,
        ),
      ];

      if (params.config.reviews.collapse_walkthrough) {
        lines.push(
          `<details>`,
          `<summary>Walkthrough (${params.summary.fileChanges.length} files changed)</summary>`,
          "",
          ...tableLines,
          "",
          `</details>`,
          "",
        );
      } else {
        lines.push("### Walkthrough", "", ...tableLines, "");
      }
    }
  }

  const counts = countBySeverity(params.findings);
  lines.push(
    "### Review Findings",
    params.findings.length === 0
      ? "No actionable issues found in the reviewed diff."
      : `Posted **${params.findings.length}** inline comment(s) (Critical: ${counts.critical}, Major: ${counts.major}, Minor: ${counts.minor}, Nitpick: ${counts.nitpick}).`,
    "",
  );

  lines.push(
    "<details>",
    "<summary>Commands & Review Metadata</summary>",
    "",
    `- Reviewed files: **${params.reviewedFilesCount}** (ignored: **${params.ignoredFilesCount}**)`,
    `- Profile: \`${params.config.reviews.profile}\` | Provider: \`${params.config.llm.provider}\` | Model: \`${params.config.llm.model}\``,
    `- Tokens: ${params.usage.inputTokens} in / ${params.usage.outputTokens} out (cache read: ${params.usage.cacheReadInputTokens})`,
    "",
    "**Available commands:**",
    "- `/review` — Run incremental review (or review latest changes)",
    "- `/full-review` — Re-review the full PR diff from scratch",
    "- `/summary` — Regenerate the PR walkthrough summary",
    "- `/pause` / `/resume` — Pause or resume auto-reviews on new pushes",
    `- \`${params.botMention} <question>\` — Ask follow-up questions in PR or inline threads`,
    "",
    "</details>",
  );

  return lines.join("\n");
}

function countBySeverity(findings: InlineFinding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = {
    critical: 0,
    major: 0,
    minor: 0,
    nitpick: 0,
  };
  for (const f of findings) {
    counts[f.severity] += 1;
  }
  return counts;
}
