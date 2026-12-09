import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveLocalGitDiff } from "../src/cli/git-local.js";
import { parsePrTarget } from "../src/cli/pr-target.js";
import { formatMarkdownReport, formatTerminalReport } from "../src/cli/terminal-report.js";
import {
  getUserConfigPath,
  loadUserSavedConfig,
  maskSecret,
  resetUserSavedConfig,
  saveUserSavedConfig,
} from "../src/cli/user-config.js";

describe("parsePrTarget", () => {
  it("parses GitHub PR URLs and owner/repo#number shorthand", () => {
    expect(parsePrTarget("https://github.com/example-org/example-repo/pull/17500")).toEqual({
      owner: "example-org",
      repo: "example-repo",
      prNumber: 17500,
    });
    expect(parsePrTarget("https://github.com/org/my.repo/pull/42/files#diff-1")).toEqual({
      owner: "org",
      repo: "my.repo",
      prNumber: 42,
    });
    expect(parsePrTarget("example-org/example-repo#99")).toEqual({
      owner: "example-org",
      repo: "example-repo",
      prNumber: 99,
    });
    expect(parsePrTarget("local")).toBeNull();
    expect(parsePrTarget("https://github.com/example-org/example-repo/issues/10")).toBeNull();
  });
});

describe("user saved config store", () => {
  let tempDir: string | undefined;

  afterEach(() => {
    delete process.env.PR_REVIEWER_CONFIG_HOME;
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
  });

  it("saves, loads, masks, and resets user config", () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "pr-reviewer-cfg-"));
    process.env.PR_REVIEWER_CONFIG_HOME = tempDir;

    expect(loadUserSavedConfig()).toEqual({});
    const savedPath = saveUserSavedConfig({
      provider: "ollama",
      model: "qwen2.5-coder:7b",
      profile: "assertive",
      apiKey: "sk-1234567890abcd",
    });

    expect(savedPath).toBe(getUserConfigPath());
    expect(loadUserSavedConfig()).toEqual({
      provider: "ollama",
      model: "qwen2.5-coder:7b",
      profile: "assertive",
      apiKey: "sk-1234567890abcd",
    });
    expect(maskSecret("sk-1234567890abcd")).toBe("sk-1...abcd");
    expect(maskSecret(undefined)).toBe("(not set)");

    expect(resetUserSavedConfig()).toBe(true);
    expect(loadUserSavedConfig()).toEqual({});
  });
});

describe("resolveLocalGitDiff", () => {
  let repoDir: string | undefined;

  afterEach(() => {
    if (repoDir) {
      rmSync(repoDir, { recursive: true, force: true });
      repoDir = undefined;
    }
  });

  function git(cwd: string, args: string[]): string {
    return execFileSync("git", args, { cwd, encoding: "utf8" });
  }

  it("auto-detects committed feature branch diff vs main and uncommitted changes", () => {
    repoDir = mkdtempSync(path.join(os.tmpdir(), "pr-reviewer-git-"));
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "Test"]);
    git(repoDir, ["config", "user.email", "test@example.com"]);

    writeFileSync(path.join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    git(repoDir, ["add", "app.ts"]);
    git(repoDir, ["commit", "-m", "init"]);

    git(repoDir, ["checkout", "-b", "feat/fix-bug"]);
    writeFileSync(path.join(repoDir, "app.ts"), "export const v = 2;\n", "utf8");
    git(repoDir, ["add", "app.ts"]);
    git(repoDir, ["commit", "-m", "update v"]);

    // Clean working tree on feature branch -> auto diffs against main
    const branchResult = resolveLocalGitDiff(repoDir, {});
    expect(branchResult.description).toContain("feat/fix-bug");
    expect(branchResult.diffOutput).toContain("+export const v = 2;");

    // Uncommitted working tree change -> prioritizes uncommitted diff
    writeFileSync(path.join(repoDir, "app.ts"), "export const v = 3;\n", "utf8");
    const uncommittedResult = resolveLocalGitDiff(repoDir, {});
    expect(uncommittedResult.description).toBe("uncommitted local changes");
    expect(uncommittedResult.diffOutput).toContain("+export const v = 3;");
  }, 15_000);
});

describe("report formatters", () => {
  it("renders terminal and markdown reports with numbered findings and suggestions", () => {
    const input = {
      title: "PR #17500 — example-org/example-repo",
      provider: "ollama",
      model: "qwen2.5-coder:7b",
      reviewedFilesCount: 2,
      ignoredFilesCount: 1,
      summary: {
        tldr: "Fixes null pointer on empty list.",
        riskLevel: "low" as const,
        riskReason: "Isolated null check.",
        categories: ["Bugfix"],
        highlights: ["Added null check before accessing first item"],
        fileChanges: [{ path: "src/service.ts", changeType: "modified" as const, summary: "Null check" }],
      },
      findings: [
        {
          path: "src/service.ts",
          line: 42,
          side: "RIGHT" as const,
          severity: "major" as const,
          category: "bug" as const,
          confidence: 0.9,
          title: "Avoid error on empty list",
          body: "Guard against empty array before indexing.",
          suggestion: "const first = items[0]; if (!first) return;",
        },
      ],
      postedToGitHub: false,
    };

    const term = formatTerminalReport(input);
    expect(term).toContain("Local preview (read-only)");
    expect(term).toContain("#1 [MAJOR] [bug] src/service.ts:42");
    expect(term).toContain("const first = items[0]; if (!first) return;");

    const md = formatMarkdownReport(input);
    expect(md).toContain("# PR #17500");
    expect(md).toContain("```suggestion");
    expect(md).toContain("const first = items[0]; if (!first) return;");
  });
});
