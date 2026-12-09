import { execFileSync } from "node:child_process";

export interface PrTarget {
  owner: string;
  repo: string;
  prNumber: number;
}

const PR_URL_RE =
  /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i;
const PR_SHORTHAND_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;

/**
 * Parses a GitHub PR URL (`https://github.com/owner/repo/pull/123`)
 * or shorthand (`owner/repo#123`).
 */
export function parsePrTarget(input: string): PrTarget | null {
  const trimmed = input.trim();
  const urlMatch = PR_URL_RE.exec(trimmed);
  if (urlMatch && urlMatch[1] && urlMatch[2] && urlMatch[3]) {
    const prNumber = Number(urlMatch[3]);
    if (Number.isInteger(prNumber) && prNumber > 0) {
      return { owner: urlMatch[1], repo: urlMatch[2], prNumber };
    }
  }

  const shortMatch = PR_SHORTHAND_RE.exec(trimmed);
  if (shortMatch && shortMatch[1] && shortMatch[2] && shortMatch[3]) {
    const prNumber = Number(shortMatch[3]);
    if (Number.isInteger(prNumber) && prNumber > 0) {
      return { owner: shortMatch[1], repo: shortMatch[2], prNumber };
    }
  }

  return null;
}

/**
 * Resolves a GitHub token from environment variables, saved user config,
 * or the GitHub CLI (`gh auth token`), returning undefined if none is available.
 * Public repositories can still be reviewed without a token (60 req/hr limit).
 */
export function resolveOptionalGitHubToken(savedToken?: string): string | undefined {
  const envToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (envToken && envToken.trim().length > 0) {
    return envToken.trim();
  }
  if (savedToken && savedToken.trim().length > 0) {
    return savedToken.trim();
  }

  try {
    const ghToken = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    }).trim();
    if (ghToken.length > 0) {
      return ghToken;
    }
  } catch {
    // GitHub CLI not installed or not authenticated; unauthenticated public access remains available
  }

  return undefined;
}
