import type { Severity } from "../config/schema.js";
import type { InlineFinding, PrWalkthroughSummary, TokenUsage } from "../core/types.js";

function supportsColor(): boolean {
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.FORCE_COLOR !== undefined) return true;
  return Boolean(process.stdout.isTTY);
}

function ansi(code: string, text: string, colorEnabled: boolean): string {
  return colorEnabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function severityColor(severity: Severity): string {
  switch (severity) {
    case "critical":
      return "1;31"; // bold red
    case "major":
      return "1;33"; // bold yellow
    case "minor":
      return "36"; // cyan
    case "nitpick":
      return "90"; // dim gray
  }
}

export interface ReportRenderInput {
  title: string;
  provider: string;
  model: string;
  reviewedFilesCount: number;
  ignoredFilesCount: number;
  summary?: PrWalkthroughSummary;
  findings: InlineFinding[];
  usage?: TokenUsage;
  postedToGitHub?: boolean;
}

export function formatTerminalReport(input: ReportRenderInput): string {
  const color = supportsColor();
  const lines: string[] = [];

  lines.push("");
  lines.push(ansi("1;35", `=== ${input.title} ===`, color));
  lines.push(
    ansi(
      "2",
      `Provider: ${input.provider} | Model: ${input.model} | Files reviewed: ${input.reviewedFilesCount} (ignored: ${input.ignoredFilesCount})${
        input.postedToGitHub ? " | Posted to GitHub" : " | Local preview (read-only)"
      }`,
      color,
    ),
  );

  if (input.summary) {
    const riskColor =
      input.summary.riskLevel === "high"
        ? "1;31"
        : input.summary.riskLevel === "medium"
          ? "1;33"
          : "1;32";
    lines.push("");
    lines.push(
      `${ansi("1", "Walkthrough", color)} (${ansi(riskColor, `${input.summary.riskLevel.toUpperCase()} RISK`, color)}): ${input.summary.riskReason}`,
    );
    lines.push(input.summary.tldr);

    if (input.summary.highlights.length > 0) {
      lines.push("");
      lines.push(ansi("1", "Key Changes:", color));
      for (const highlight of input.summary.highlights) {
        lines.push(`  • ${highlight}`);
      }
    }

    if (input.summary.fileChanges.length > 0) {
      lines.push("");
      lines.push(ansi("1", "Files:", color));
      for (const file of input.summary.fileChanges) {
        lines.push(`  • ${ansi("36", file.path, color)} (${file.changeType}): ${file.summary}`);
      }
    }
  }

  lines.push("");
  lines.push(ansi("1", `Findings (${input.findings.length})`, color));
  if (input.findings.length === 0) {
    lines.push(ansi("32", "  No actionable issues found.", color));
  } else {
    input.findings.forEach((finding, index) => {
      const lineRange = finding.startLine ? `${finding.startLine}-${finding.line}` : `${finding.line}`;
      const badge = ansi(
        severityColor(finding.severity),
        `[${finding.severity.toUpperCase()}]`,
        color,
      );
      lines.push("");
      lines.push(
        `${ansi("1", `#${index + 1}`, color)} ${badge} [${finding.category}] ${ansi("36", `${finding.path}:${lineRange}`, color)} — ${ansi("1", finding.title, color)}`,
      );
      lines.push(`   ${finding.body.replace(/\r?\n/g, "\n   ")}`);
      if (finding.suggestion) {
        lines.push(ansi("32", "   Suggested fix:", color));
        for (const sLine of finding.suggestion.split(/\r?\n/)) {
          lines.push(ansi("32", `   | ${sLine}`, color));
        }
      }
    });
  }

  if (input.usage && (input.usage.inputTokens > 0 || input.usage.outputTokens > 0)) {
    lines.push("");
    lines.push(
      ansi(
        "2",
        `Tokens: ${input.usage.inputTokens} in / ${input.usage.outputTokens} out`,
        color,
      ),
    );
  }

  return lines.join("\n");
}

export function formatMarkdownReport(input: ReportRenderInput): string {
  const lines: string[] = [
    `# ${input.title}`,
    "",
    `- **Provider:** \`${input.provider}\` | **Model:** \`${input.model}\``,
    `- **Files reviewed:** ${input.reviewedFilesCount} (ignored: ${input.ignoredFilesCount})`,
    "",
  ];

  if (input.summary) {
    lines.push(
      `## Summary (\`${input.summary.riskLevel.toUpperCase()} RISK\`)`,
      "",
      input.summary.tldr,
      "",
      `**Risk assessment:** ${input.summary.riskReason}`,
      "",
    );

    if (input.summary.highlights.length > 0) {
      lines.push("### Key Changes", ...input.summary.highlights.map((h) => `- ${h}`), "");
    }

    if (input.summary.sequenceDiagramMermaid) {
      lines.push("### Flow", "```mermaid", input.summary.sequenceDiagramMermaid, "```", "");
    }

    if (input.summary.fileChanges.length > 0) {
      lines.push(
        "### Walkthrough",
        "| File | Change | Summary |",
        "| --- | --- | --- |",
        ...input.summary.fileChanges.map(
          (f) =>
            `| \`${f.path.replace(/\|/g, "\\|")}\` | ${f.changeType} | ${f.summary.replace(/\|/g, "\\|")} |`,
        ),
        "",
      );
    }
  }

  lines.push(`## Findings (${input.findings.length})`, "");
  if (input.findings.length === 0) {
    lines.push("No actionable issues found.");
  } else {
    input.findings.forEach((finding, index) => {
      const lineRange = finding.startLine ? `${finding.startLine}-${finding.line}` : `${finding.line}`;
      lines.push(
        `### #${index + 1} [${finding.severity.toUpperCase()}] ${finding.category} — \`${finding.path}:${lineRange}\``,
        `**${finding.title}**`,
        "",
        finding.body,
        "",
      );
      if (finding.suggestion) {
        const fence = finding.suggestion.includes("```") ? "````" : "```";
        lines.push(`${fence}suggestion`, finding.suggestion, fence, "");
      }
    });
  }

  return lines.join("\n");
}
