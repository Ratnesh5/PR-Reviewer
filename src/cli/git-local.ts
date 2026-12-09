import { execFileSync } from "node:child_process";

export interface LocalDiffResolution {
  diffOutput: string;
  description: string;
  baseRef: string;
  headRef: string;
  headSha: string;
  untrackedFiles: string[];
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 25 * 1024 * 1024,
  });
}

function gitRefExists(cwd: string, ref: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", ref], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export function detectBaseBranchRef(cwd: string, currentBranch: string): string | null {
  const candidates = [
    "upstream/main",
    "upstream/master",
    "origin/main",
    "origin/master",
    "main",
    "master",
  ];

  for (const ref of candidates) {
    if (ref === currentBranch) continue;
    if (gitRefExists(cwd, ref)) {
      return ref;
    }
  }
  return null;
}

export function resolveLocalGitDiff(
  cwd: string,
  options: { base?: string; staged?: boolean },
): LocalDiffResolution {
  const currentBranch = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const headSha = runGit(cwd, ["rev-parse", "HEAD"]).trim();
  const untrackedOutput = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]).trim();
  const untrackedFiles = untrackedOutput ? untrackedOutput.split(/\r?\n/).filter(Boolean) : [];

  if (options.staged) {
    return {
      diffOutput: runGit(cwd, ["diff", "--cached", "--unified=3"]),
      description: "staged changes",
      baseRef: "HEAD",
      headRef: currentBranch,
      headSha,
      untrackedFiles,
    };
  }

  if (options.base) {
    // Diff against explicit base ref (includes both committed branch commits and working tree edits)
    let diffTarget = options.base;
    try {
      const mergeBase = runGit(cwd, ["merge-base", options.base, "HEAD"]).trim();
      if (mergeBase) {
        diffTarget = mergeBase;
      }
    } catch {
      // Non-branch ref or commit SHA; diff directly against options.base
    }
    return {
      diffOutput: runGit(cwd, ["diff", diffTarget, "--unified=3"]),
      description: `changes vs ${options.base}`,
      baseRef: options.base,
      headRef: currentBranch,
      headSha,
      untrackedFiles,
    };
  }

  // Auto mode for contributors:
  // 1. If there are uncommitted changes in working tree / index, review those first.
  const uncommitted = runGit(cwd, ["diff", "HEAD", "--unified=3"]);
  if (uncommitted.trim().length > 0) {
    return {
      diffOutput: uncommitted,
      description: "uncommitted local changes",
      baseRef: "HEAD",
      headRef: currentBranch,
      headSha,
      untrackedFiles,
    };
  }

  // 2. Otherwise, if working tree is clean on a feature branch, automatically diff against upstream/origin base!
  const detectedBase = detectBaseBranchRef(cwd, currentBranch);
  if (detectedBase) {
    const mergeBase = runGit(cwd, ["merge-base", detectedBase, "HEAD"]).trim();
    if (mergeBase && mergeBase !== headSha) {
      return {
        diffOutput: runGit(cwd, ["diff", `${mergeBase}..HEAD`, "--unified=3"]),
        description: `branch ${currentBranch} vs ${detectedBase}`,
        baseRef: detectedBase,
        headRef: currentBranch,
        headSha,
        untrackedFiles,
      };
    }
  }

  return {
    diffOutput: "",
    description: "local workspace",
    baseRef: "HEAD",
    headRef: currentBranch,
    headSha,
    untrackedFiles,
  };
}
