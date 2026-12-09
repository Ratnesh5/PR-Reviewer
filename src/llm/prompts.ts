import type { ReviewerConfig } from "../config/schema.js";
import type {
  ChangedFile,
  ExistingReviewComment,
  PullRequestMetadata,
} from "../core/types.js";
import { formatAnnotatedPatch } from "../diff/parser.js";

function truncateMiddle(text: string, maxChars: number, label: string): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.7);
  const tailChars = Math.floor(maxChars * 0.2);
  return [
    text.slice(0, headChars),
    `\n... [${label} truncated: ${text.length - headChars - tailChars} chars omitted] ...\n`,
    text.slice(text.length - tailChars),
  ].join("");
}

export function buildReviewSystemPrompt(config: ReviewerConfig): string {
  const profileGuidance =
    config.reviews.profile === "chill"
      ? [
          "Review Profile: CHILL (high-signal only).",
          "- Report ONLY critical/major bugs, security vulnerabilities, data loss risks, race conditions, or broken contracts.",
          "- Skip minor style suggestions, formatting preferences, and speculative nitpicks.",
        ].join("\n")
      : [
          "Review Profile: ASSERTIVE (thorough CodeRabbit/Copilot standard).",
          "- Report bugs, security vulnerabilities, race conditions, resource leaks, missing edge-case/error handling, performance issues, test gaps, and meaningful maintainability improvements.",
          "- Still avoid trivial formatting nitpicks that linters/formatters handle.",
        ].join("\n");

  const suggestionRules = config.reviews.enable_suggestions
    ? [
        "Committable GitHub Suggestions:",
        "- Populate `suggestion` ONLY when `side` is `\"RIGHT\"` and you have an exact, drop-in replacement for lines `start_line..line` (or `line`).",
        "- Preserve exact indentation and surrounding syntax; include ONLY raw code lines in `suggestion` (NO markdown ``` fences, NO commentary).",
        "- Leave `suggestion` null/omitted if the fix spans non-contiguous lines, requires changing multiple files, or needs author design choice.",
      ].join("\n")
    : "Do NOT populate `suggestion` fields (suggestions are disabled in repo config).";

  const customGuidelines =
    config.reviews.custom_guidelines.length > 0
      ? `Repository Review Checklist:\n${config.reviews.custom_guidelines.map((g) => `- ${g}`).join("\n")}`
      : "";

  const tone = config.tone_instructions
    ? `Tone instructions: ${config.tone_instructions}`
    : "Tone: Direct, concise, respectful, and technically precise. Avoid filler praise.";

  return [
    `You are an expert automated Pull Request reviewer (similar to CodeRabbit and GitHub Copilot Code Review). Respond in ${config.language}.`,
    tone,
    profileGuidance,
    [
      "Line Numbering & Diff Rules (CRITICAL):",
      "- Each diff line is prefixed with `[R<num>]` (new file line, side=`RIGHT`) or `[L<num>]` (deleted old file line, side=`LEFT`).",
      "- Every finding MUST target a line `[R<num>]` or `[L<num>]` explicitly shown in the annotated diff.",
      "- Prefer `side: \"RIGHT\"` on added (`+`) or context (` `) lines whenever possible.",
      "- If referencing a multi-line block within the same hunk, set `start_line` <= `line` where both appear in that same hunk.",
      "- Do NOT invent code, files, symbols, or behaviors not present in the diff or provided file context.",
      "- Do NOT repeat issues already raised in the Existing Open Comments list.",
    ].join("\n"),
    suggestionRules,
    customGuidelines,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildCachedRepoContext(
  pr: PullRequestMetadata,
  repoInstructions?: string,
): string {
  const parts: string[] = [
    `<pull_request>`,
    `Repository: ${pr.owner}/${pr.repo}`,
    `PR #${pr.number}: ${pr.title}`,
    `Author: @${pr.author}`,
    `Branches: ${pr.headRef} -> ${pr.baseRef}`,
    pr.labels.length > 0 ? `Labels: ${pr.labels.join(", ")}` : "",
    pr.body ? `Description:\n${truncateMiddle(pr.body, 4000, "PR body")}` : "Description: (none)",
    `</pull_request>`,
  ].filter(Boolean);

  if (repoInstructions && repoInstructions.trim().length > 0) {
    parts.push(
      `<repository_instructions>\n${truncateMiddle(repoInstructions, 12000, "repo instructions")}\n</repository_instructions>`,
    );
  }

  return parts.join("\n\n");
}

export function buildWalkthroughPrompt(
  files: ChangedFile[],
  includeDiagram: boolean,
): string {
  const fileSections = files.map((file) => {
    const header = `### ${file.path} (${file.status}, +${file.additions}/-${file.deletions})`;
    const diffSnippet = truncateMiddle(formatAnnotatedPatch(file.parsed), 6000, "diff");
    return `${header}\n\`\`\`diff\n${diffSnippet}\n\`\`\``;
  });

  return [
    "Analyze all changed files in this Pull Request and call the `submit_pr_walkthrough` tool.",
    includeDiagram
      ? "Include a concise `sequence_diagram_mermaid` (`sequenceDiagram` or `flowchart LR`) ONLY if the PR changes cross-component interactions or multi-step control flow; otherwise omit it. Quote node labels containing parentheses or brackets and never use HTML tags."
      : "Leave `sequence_diagram_mermaid` omitted.",
    "Provide a clear, high-signal walkthrough without fluff.",
    "",
    fileSections.join("\n\n"),
  ].join("\n");
}

export function buildBatchReviewPrompt(
  batchFiles: ChangedFile[],
  existingComments: ExistingReviewComment[],
  config: ReviewerConfig,
): string {
  const existingSection =
    existingComments.length > 0
      ? [
          "<existing_open_comments>",
          "Avoid duplicating these existing inline review comments:",
          ...existingComments.slice(0, 40).map((c) => {
            const snippet = c.body.replace(/\s+/g, " ").slice(0, 180);
            return `- ${c.path}:${c.line ?? "?"} (${c.author}): ${snippet}`;
          }),
          "</existing_open_comments>",
        ].join("\n")
      : "";

  const filesSection = batchFiles
    .map((file) => {
      const annotatedPatch = truncateMiddle(
        formatAnnotatedPatch(file.parsed),
        config.llm.max_diff_bytes_per_file,
        `diff:${file.path}`,
      );

      const pathRules =
        file.pathInstructions.length > 0
          ? `<path_instructions>\n${file.pathInstructions.map((i) => `- ${i}`).join("\n")}\n</path_instructions>\n`
          : "";

      const fullFileSection =
        file.fullContent && file.status !== "removed"
          ? `<full_file_context path="${file.path}">\n${truncateMiddle(
              numberLines(file.fullContent),
              config.llm.max_context_file_bytes,
              `file:${file.path}`,
            )}\n</full_file_context>\n`
          : "";

      return [
        `<changed_file path="${file.path}" status="${file.status}" additions="${file.additions}" deletions="${file.deletions}">`,
        pathRules,
        fullFileSection,
        `<annotated_diff>\n${annotatedPatch}\n</annotated_diff>`,
        `</changed_file>`,
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n\n");

  return [
    "Review the changed files below carefully and call `submit_review_findings` with high-signal, verified findings.",
    "If a file has no real issues, return zero findings for that file.",
    existingSection,
    filesSection,
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function numberLines(content: string): string {
  const lines = content.split(/\r?\n/);
  return lines.map((line, idx) => `${idx + 1}: ${line}`).join("\n");
}
