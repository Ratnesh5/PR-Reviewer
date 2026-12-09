import type { ReviewCategory, Severity } from "../config/schema.js";
import type { DiffSide, ParsedPatch } from "../diff/parser.js";

export interface PullRequestMetadata {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  author: string;
  baseRef: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  draft: boolean;
  htmlUrl: string;
  labels: string[];
}

export interface ChangedFile {
  path: string;
  previousPath?: string;
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  patch: string;
  parsed: ParsedPatch;
  fullContent?: string;
  pathInstructions: string[];
}

export interface ExistingReviewComment {
  id: number;
  path: string;
  line: number | null;
  side: DiffSide;
  body: string;
  author: string;
  inReplyToId?: number;
  createdAt: string;
  isBot: boolean;
}

export interface PrFileWalkthroughEntry {
  path: string;
  changeType: "added" | "modified" | "removed" | "renamed" | "other";
  summary: string;
}

export interface PrWalkthroughSummary {
  tldr: string;
  riskLevel: "low" | "medium" | "high";
  riskReason: string;
  categories: string[];
  highlights: string[];
  fileChanges: PrFileWalkthroughEntry[];
  sequenceDiagramMermaid?: string;
}

export interface InlineFinding {
  path: string;
  line: number;
  startLine?: number;
  side: DiffSide;
  severity: Severity;
  category: ReviewCategory;
  confidence: number;
  title: string;
  body: string;
  suggestion?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

export interface ReviewResult {
  skipped: boolean;
  skipReason?: string;
  incrementalFromSha?: string;
  reviewedSha: string;
  provider?: string;
  model?: string;
  pr?: PullRequestMetadata;
  reviewedFiles?: ChangedFile[];
  repoInstructions?: string;
  summary?: PrWalkthroughSummary;
  findings: InlineFinding[];
  droppedFindingsCount: number;
  reviewedFilesCount: number;
  ignoredFilesCount: number;
  usage: TokenUsage;
}

export interface ReviewCommentThreadMessage {
  author: string;
  isBot: boolean;
  body: string;
  createdAt: string;
}

export interface ChatReplyRequest {
  pr: PullRequestMetadata;
  userPrompt: string;
  commentAuthor: string;
  file?: ChangedFile;
  targetLine?: number;
  diffHunk?: string;
  threadHistory: ReviewCommentThreadMessage[];
  repoInstructions?: string;
}

export interface ChatReplyResult {
  replyMarkdown: string;
  usage: TokenUsage;
}
