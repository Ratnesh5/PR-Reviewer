#!/usr/bin/env node
import "dotenv/config";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CONFIG_FILE_CANDIDATES,
  getPathInstructions,
  mergeConfigWithOverrides,
  parseReviewerConfigYaml,
  shouldIncludePath,
  type ConfigOverrides,
} from "../config/loader.js";
import { LlmProviderSchema, type LlmProvider, type ReviewerConfig, type Severity } from "../config/schema.js";
import { PullRequestReviewerEngine } from "../core/reviewer.js";
import type { ChangedFile, PullRequestMetadata } from "../core/types.js";
import { parseUnifiedDiff } from "../diff/parser.js";
import { createPublicGitHubClient, createTokenGitHubClient } from "../github/client.js";
import { createLlmClient } from "../llm/client.js";
import { PrReviewerAgent } from "../llm/reviewer-agent.js";
import { resolveLocalGitDiff } from "./git-local.js";
import { runInteractiveCliChat } from "./interactive-chat.js";
import { parsePrTarget, resolveOptionalGitHubToken, type PrTarget } from "./pr-target.js";
import { formatMarkdownReport, formatTerminalReport } from "./terminal-report.js";
import {
  getUserConfigPath,
  loadUserSavedConfig,
  maskSecret,
  resetUserSavedConfig,
  runSetupWizard,
} from "./user-config.js";

interface CliFlags {
  command: "local" | "pr" | "setup" | "config" | "help";
  subcommand?: string;
  prTarget?: PrTarget;
  base?: string;
  staged: boolean;
  repo?: string;
  pr?: number;
  post: boolean;
  full: boolean;
  summaryOnly: boolean;
  chat: boolean;
  json: boolean;
  outputPath?: string;
  provider?: LlmProvider;
  model?: string;
  baseUrl?: string;
  profile?: "chill" | "assertive";
  minSeverity?: Severity;
  configPath?: string;
}

function printHelp(): void {
  console.log(`pr-reviewer — AI Pull Request Reviewer for Open-Source Contributors & Maintainers

Usage:
  pr-reviewer                                  Review current local branch or uncommitted changes
  pr-reviewer <github-pr-url>                  Privately review any public GitHub PR (no token needed)
  pr-reviewer <owner/repo#number>              Shorthand to privately review a GitHub PR
  pr-reviewer setup                            One-time interactive setup (Ollama, Gemini, OpenRouter, etc.)
  pr-reviewer config [show|reset]              Inspect or clear saved configuration
  pr-reviewer local [options]                  Review local git changes explicitly
  pr-reviewer pr --repo o/r --pr 123 [options] Review a specific GitHub PR

Options:
  --base <ref>          Diff against git ref (auto-detects upstream/main or origin/main when clean)
  --staged              Review only staged changes (git diff --cached)
  --chat, -i            Start interactive follow-up Q&A chat after the review
  --output <file.md>    Export a CodeRabbit-style Markdown report to a file
  --post                Publish review comments directly to GitHub (maintainer mode; default is read-only)
  --dry-run             Explicit read-only preview (default)
  --full                Force full PR review (ignore incremental SHA state)
  --summary-only        Only generate walkthrough summary
  --provider <name>     ollama | gemini | openrouter | groq | openai | anthropic | openai-compatible
  --model <id>          Model ID override (e.g. qwen2.5-coder:7b, gemini-2.5-flash, openrouter/free)
  --base-url <url>      Custom OpenAI-compatible endpoint URL
  --profile <mode>      assertive | chill
  --min-severity <lvl>  critical | major | minor | nitpick
  --config <path>       Path to .pr-reviewer.yml
  --json                Output JSON report
`);
}

function parseArgs(argv: string[]): CliFlags {
  const args = argv.slice(2);
  const flags: CliFlags = {
    command: "local",
    staged: false,
    post: false,
    full: false,
    summaryOnly: false,
    chat: false,
    json: false,
  };

  let idx = 0;
  const first = args[0];
  if (first && !first.startsWith("-")) {
    const maybePr = parsePrTarget(first);
    if (maybePr) {
      flags.command = "pr";
      flags.prTarget = maybePr;
      idx = 1;
    } else if (first === "local" || first === "pr" || first === "setup" || first === "config" || first === "help") {
      flags.command = first;
      idx = 1;
      if (first === "config" && args[1] && !args[1].startsWith("-")) {
        flags.subcommand = args[1];
        idx = 2;
      }
    } else {
      throw new Error(`Unknown command or PR target "${first}". Run with --help for usage.`);
    }
  }

  for (let i = idx; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      flags.command = "help";
      return flags;
    } else if (arg === "--staged") {
      flags.staged = true;
    } else if (arg === "--post") {
      flags.post = true;
    } else if (arg === "--dry-run") {
      flags.post = false;
    } else if (arg === "--full") {
      flags.full = true;
    } else if (arg === "--summary-only") {
      flags.summaryOnly = true;
    } else if (arg === "--chat" || arg === "-i") {
      flags.chat = true;
    } else if (arg === "--json") {
      flags.json = true;
    } else if ((arg === "--output" || arg === "-o") && args[i + 1]) {
      flags.outputPath = args[++i];
    } else if (arg === "--base" && args[i + 1]) {
      flags.base = args[++i];
    } else if (arg === "--repo" && args[i + 1]) {
      flags.repo = args[++i];
    } else if (arg === "--pr" && args[i + 1]) {
      flags.pr = Number(args[++i]);
    } else if (arg === "--provider" && args[i + 1]) {
      const val = args[++i]!.toLowerCase();
      const parsed = LlmProviderSchema.safeParse(val);
      if (!parsed.success) {
        throw new Error(
          `Invalid --provider "${val}". Expected one of: ${LlmProviderSchema.options.join(", ")}.`,
        );
      }
      flags.provider = parsed.data;
    } else if (arg === "--model" && args[i + 1]) {
      flags.model = args[++i];
    } else if (arg === "--base-url" && args[i + 1]) {
      flags.baseUrl = args[++i];
    } else if (arg === "--profile" && args[i + 1]) {
      const val = args[++i];
      if (val === "chill" || val === "assertive") flags.profile = val;
    } else if (arg === "--min-severity" && args[i + 1]) {
      const val = args[++i];
      if (val === "critical" || val === "major" || val === "minor" || val === "nitpick") {
        flags.minSeverity = val;
      }
    } else if (arg === "--config" && args[i + 1]) {
      flags.configPath = args[++i];
    } else if (arg && !arg.startsWith("-") && flags.command === "pr" && !flags.prTarget) {
      const parsed = parsePrTarget(arg);
      if (parsed) flags.prTarget = parsed;
    }
  }

  return flags;
}

function buildEffectiveOverrides(flags: CliFlags): {
  overrides: ConfigOverrides;
  savedApiKey?: string;
  savedGithubToken?: string;
} {
  const saved = loadUserSavedConfig();
  const provider = flags.provider ?? saved.provider;
  const model =
    flags.model ??
    (!flags.provider && saved.provider === provider ? saved.model : undefined);
  const baseUrl =
    flags.baseUrl ??
    (!flags.provider && saved.provider === provider ? saved.baseUrl : undefined);
  const profile = flags.profile ?? saved.profile;

  return {
    overrides: {
      provider,
      model,
      baseUrl,
      profile,
      minSeverity: flags.minSeverity,
    },
    savedApiKey:
      !flags.provider || flags.provider === saved.provider ? saved.apiKey : undefined,
    savedGithubToken: saved.githubToken,
  };
}

function loadLocalConfig(
  cwd: string,
  explicitPath?: string,
  overrides?: ConfigOverrides,
): ReviewerConfig {
  const candidates = explicitPath
    ? [explicitPath, ...CONFIG_FILE_CANDIDATES]
    : CONFIG_FILE_CANDIDATES;
  for (const rel of candidates) {
    const abs = path.resolve(cwd, rel);
    if (existsSync(abs)) {
      return parseReviewerConfigYaml(readFileSync(abs, "utf8"), overrides);
    }
  }
  return mergeConfigWithOverrides({}, overrides);
}

function loadLocalRepoInstructions(cwd: string, config: ReviewerConfig): string | undefined {
  if (!config.reviews.include_repo_instructions) return undefined;
  const candidates = ["CLAUDE.md", ".github/copilot-instructions.md", "CONTRIBUTING.md"];
  const parts: string[] = [];
  for (const rel of candidates) {
    const abs = path.resolve(cwd, rel);
    if (existsSync(abs)) {
      const content = readFileSync(abs, "utf8").trim();
      if (content) parts.push(`## ${rel}\n${content}`);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function runConfigCommand(subcommand?: string): void {
  if (subcommand === "reset") {
    const removed = resetUserSavedConfig();
    console.log(removed ? `Removed ${getUserConfigPath()}` : "No saved configuration found.");
    return;
  }

  const saved = loadUserSavedConfig();
  console.log(`Config file: ${getUserConfigPath()}`);
  console.log(
    JSON.stringify(
      {
        provider: saved.provider ?? "(not set — defaults to gemini or repo .pr-reviewer.yml)",
        model: saved.model ?? "(provider default)",
        baseUrl: saved.baseUrl ?? "(provider default)",
        profile: saved.profile ?? "assertive",
        apiKey: maskSecret(saved.apiKey),
        githubToken: maskSecret(saved.githubToken),
      },
      null,
      2,
    ),
  );
}

async function runLocalReview(flags: CliFlags): Promise<void> {
  const cwd = process.cwd();
  const { overrides, savedApiKey } = buildEffectiveOverrides(flags);
  const config = loadLocalConfig(cwd, flags.configPath, overrides);
  const repoInstructions = loadLocalRepoInstructions(cwd, config);

  const localDiff = resolveLocalGitDiff(cwd, {
    base: flags.base,
    staged: flags.staged,
  });

  const parsedFiles = parseUnifiedDiff(localDiff.diffOutput);
  const reviewFiles: ChangedFile[] = [];
  let ignoredCount = 0;

  for (const file of parsedFiles) {
    if (!shouldIncludePath(file.path, config.reviews.path_filters)) {
      ignoredCount += 1;
      continue;
    }

    let fullContent: string | undefined;
    const absPath = path.resolve(cwd, file.path);
    if (file.status !== "removed" && existsSync(absPath)) {
      try {
        fullContent = readFileSync(absPath, "utf8");
      } catch {
        fullContent = undefined;
      }
    }

    reviewFiles.push({
      path: file.path,
      previousPath: file.previousPath,
      status: file.status,
      additions: file.parsed.additions,
      deletions: file.parsed.deletions,
      patch: file.patch,
      parsed: file.parsed,
      fullContent,
      pathInstructions: getPathInstructions(file.path, config.reviews.path_instructions),
    });
  }

  if (reviewFiles.length === 0) {
    const untrackedHint =
      localDiff.untrackedFiles.length > 0
        ? ` Found ${localDiff.untrackedFiles.length} untracked file(s) — stage them with \`git add -N\` or \`git add\` to include them in the diff.`
        : "";
    console.log(
      flags.json
        ? JSON.stringify({ skipped: true, reason: "No reviewable diff found.", findings: [] }, null, 2)
        : `No reviewable changes found for ${localDiff.description} (ignored ${ignoredCount} file(s)).${untrackedHint}`,
    );
    return;
  }

  const prMetadata: PullRequestMetadata = {
    owner: "local",
    repo: path.basename(cwd),
    number: 0,
    title: `Local review (${localDiff.description})`,
    body: "",
    author: "contributor",
    baseRef: localDiff.baseRef,
    headRef: localDiff.headRef,
    baseSha: localDiff.baseRef,
    headSha: localDiff.headSha,
    draft: false,
    htmlUrl: "",
    labels: [],
  };

  const agent = new PrReviewerAgent((cfg) =>
    createLlmClient({
      provider: cfg.llm.provider,
      apiKey: savedApiKey,
      baseUrl: cfg.llm.base_url,
    }),
  );

  const walkthrough = config.reviews.summary
    ? await agent.generateWalkthrough({
        pr: prMetadata,
        files: reviewFiles,
        config,
        repoInstructions,
      })
    : undefined;

  const review = flags.summaryOnly
    ? {
        findings: [],
        droppedCount: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 },
      }
    : await agent.reviewFiles({
        pr: prMetadata,
        files: reviewFiles,
        existingComments: [],
        config,
        repoInstructions,
      });

  const totalUsage = {
    inputTokens: (walkthrough?.usage.inputTokens ?? 0) + review.usage.inputTokens,
    outputTokens: (walkthrough?.usage.outputTokens ?? 0) + review.usage.outputTokens,
    cacheCreationInputTokens:
      (walkthrough?.usage.cacheCreationInputTokens ?? 0) + review.usage.cacheCreationInputTokens,
    cacheReadInputTokens:
      (walkthrough?.usage.cacheReadInputTokens ?? 0) + review.usage.cacheReadInputTokens,
  };

  const reportInput = {
    title: `Local Review — ${path.basename(cwd)} (${localDiff.description})`,
    provider: config.llm.provider,
    model: config.llm.model,
    reviewedFilesCount: reviewFiles.length,
    ignoredFilesCount: ignoredCount,
    summary: walkthrough?.summary,
    findings: review.findings,
    usage: totalUsage,
    postedToGitHub: false,
  };

  if (flags.outputPath) {
    writeFileSync(path.resolve(cwd, flags.outputPath), formatMarkdownReport(reportInput), "utf8");
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          provider: config.llm.provider,
          model: config.llm.model,
          description: localDiff.description,
          summary: walkthrough?.summary,
          findings: review.findings,
          droppedFindingsCount: review.droppedCount,
          reviewedFilesCount: reviewFiles.length,
          ignoredFilesCount: ignoredCount,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(formatTerminalReport(reportInput));
    if (flags.outputPath) {
      console.log(`\nSaved Markdown report to ${flags.outputPath}`);
    }
  }

  if (flags.chat && !flags.json) {
    await runInteractiveCliChat(agent, {
      pr: prMetadata,
      files: reviewFiles,
      findings: review.findings,
      config,
      repoInstructions,
    });
  }
}

async function runPrReview(flags: CliFlags): Promise<void> {
  const target: PrTarget | undefined =
    flags.prTarget ??
    (flags.repo && flags.repo.includes("/") && flags.pr && Number.isInteger(flags.pr)
      ? {
          owner: flags.repo.split("/")[0]!,
          repo: flags.repo.split("/")[1]!,
          prNumber: flags.pr,
        }
      : undefined);

  if (!target) {
    throw new Error(
      "Specify a PR URL (`pr-reviewer https://github.com/owner/repo/pull/123`), shorthand (`owner/repo#123`), or `--repo owner/name --pr <number>`.",
    );
  }

  const { overrides, savedApiKey, savedGithubToken } = buildEffectiveOverrides(flags);
  const githubToken = resolveOptionalGitHubToken(savedGithubToken);

  if (flags.post && !githubToken) {
    throw new Error("Posting comments to GitHub with `--post` requires a GITHUB_TOKEN.");
  }

  const ghClient = githubToken
    ? createTokenGitHubClient(githubToken)
    : createPublicGitHubClient();

  const agent = new PrReviewerAgent((cfg) =>
    createLlmClient({
      provider: cfg.llm.provider,
      apiKey: savedApiKey,
      baseUrl: cfg.llm.base_url,
    }),
  );

  const engine = new PullRequestReviewerEngine(ghClient, agent);
  const dryRun = !flags.post;

  const result = await engine.reviewPullRequest({
    owner: target.owner,
    repo: target.repo,
    prNumber: target.prNumber,
    trigger: "cli",
    forceFullReview: flags.full || dryRun,
    summaryOnly: flags.summaryOnly,
    dryRun,
    configPath: flags.configPath,
    configOverrides: overrides,
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (result.skipped) {
    console.log(`Skipped: ${result.skipReason}`);
    return;
  }

  const prMeta = result.pr;
  const effectiveConfig = mergeConfigWithOverrides(
    { llm: { provider: result.provider as LlmProvider | undefined, model: result.model } },
    overrides,
  );
  const reportInput = {
    title: `PR #${target.prNumber} — ${target.owner}/${target.repo}: ${prMeta?.title ?? ""}`.trim(),
    provider: result.provider ?? effectiveConfig.llm.provider,
    model: result.model ?? effectiveConfig.llm.model,
    reviewedFilesCount: result.reviewedFilesCount,
    ignoredFilesCount: result.ignoredFilesCount,
    summary: result.summary,
    findings: result.findings,
    usage: result.usage,
    postedToGitHub: flags.post,
  };

  if (flags.outputPath) {
    writeFileSync(
      path.resolve(process.cwd(), flags.outputPath),
      formatMarkdownReport(reportInput),
      "utf8",
    );
  }

  console.log(formatTerminalReport(reportInput));
  if (flags.outputPath) {
    console.log(`\nSaved Markdown report to ${flags.outputPath}`);
  }

  if (flags.chat && prMeta) {
    await runInteractiveCliChat(agent, {
      pr: prMeta,
      files: result.reviewedFiles ?? [],
      findings: result.findings,
      config: effectiveConfig,
      repoInstructions: result.repoInstructions,
    });
  }
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv);
  switch (flags.command) {
    case "help":
      printHelp();
      return;
    case "setup":
      await runSetupWizard();
      return;
    case "config":
      runConfigCommand(flags.subcommand);
      return;
    case "pr":
      await runPrReview(flags);
      return;
    case "local":
      await runLocalReview(flags);
      return;
  }
}

main().catch((error) => {
  console.error("Error:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
