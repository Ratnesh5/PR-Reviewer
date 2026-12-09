import {
  CONFIG_FILE_CANDIDATES,
  getPathInstructions,
  mergeConfigWithOverrides,
  parseReviewerConfigYaml,
  shouldIncludePath,
  type ConfigOverrides,
} from "../config/loader.js";
import type { ReviewerConfig } from "../config/schema.js";
import type { ChangedFile, PullRequestMetadata } from "../core/types.js";
import { parseFilePatch } from "../diff/parser.js";
import type { GitHubPlatformClient, GitHubPrFile } from "../github/client.js";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("repo-context");

const REPO_INSTRUCTION_FILES = [
  "CLAUDE.md",
  ".github/copilot-instructions.md",
  "CONTRIBUTING.md",
];

export async function loadRepoReviewerConfig(
  github: GitHubPlatformClient,
  pr: PullRequestMetadata,
  explicitConfigPath?: string,
  overrides?: ConfigOverrides,
): Promise<ReviewerConfig> {
  const candidates = explicitConfigPath
    ? [explicitConfigPath, ...CONFIG_FILE_CANDIDATES]
    : CONFIG_FILE_CANDIDATES;

  for (const candidate of candidates) {
    const raw = await github.getFileContent(pr.owner, pr.repo, candidate, pr.headSha);
    if (raw !== undefined) {
      logger.debug("Loaded repository config", { path: candidate });
      return parseReviewerConfigYaml(raw, overrides);
    }
  }

  return mergeConfigWithOverrides({}, overrides);
}

export async function loadRepoInstructions(
  github: GitHubPlatformClient,
  pr: PullRequestMetadata,
  config: ReviewerConfig,
): Promise<string | undefined> {
  if (!config.reviews.include_repo_instructions) {
    return undefined;
  }

  const sections: string[] = [];
  for (const filePath of REPO_INSTRUCTION_FILES) {
    const content = await github.getFileContent(pr.owner, pr.repo, filePath, pr.baseSha);
    if (content && content.trim().length > 0) {
      sections.push(`## ${filePath}\n${content.trim()}`);
    }
  }

  return sections.length > 0 ? sections.join("\n\n") : undefined;
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;

  async function runWorker() {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await worker(items[idx]!);
    }
  }

  const workerCount = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function enrichChangedFiles(params: {
  github: GitHubPlatformClient;
  pr: PullRequestMetadata;
  rawFiles: GitHubPrFile[];
  config: ReviewerConfig;
}): Promise<{ reviewFiles: ChangedFile[]; ignoredFilesCount: number }> {
  const included: GitHubPrFile[] = [];
  let ignoredFilesCount = 0;

  for (const file of params.rawFiles) {
    if (shouldIncludePath(file.filename, params.config.reviews.path_filters)) {
      included.push(file);
    } else {
      ignoredFilesCount += 1;
    }
  }

  const reviewFiles = await mapWithConcurrency(included, 5, async (file): Promise<ChangedFile> => {
    const parsed = parseFilePatch(file.patch);
    let fullContent: string | undefined;

    if (file.status !== "removed" && parsed.hunks.length > 0) {
      fullContent = await params.github.getFileContent(
        params.pr.owner,
        params.pr.repo,
        file.filename,
        params.pr.headSha,
      );
    }

    return {
      path: file.filename,
      previousPath: file.previousFilename,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      patch: file.patch,
      parsed,
      fullContent,
      pathInstructions: getPathInstructions(file.filename, params.config.reviews.path_instructions),
    };
  });

  return { reviewFiles, ignoredFilesCount };
}
