import { z } from "zod";
import {
  CategorySchema,
  SEVERITY_RANK,
  SeveritySchema,
  type ReviewerConfig,
} from "../config/schema.js";
import type {
  ChangedFile,
  ChatReplyRequest,
  ChatReplyResult,
  ExistingReviewComment,
  InlineFinding,
  PrWalkthroughSummary,
  PullRequestMetadata,
  TokenUsage,
} from "../core/types.js";
import { validateCommentTarget } from "../diff/parser.js";
import { createLogger } from "../utils/logger.js";
import {
  addUsage,
  emptyUsage,
  resolveLlmClient,
  type LlmClientOrFactory,
  type LlmToolDefinition,
} from "./client.js";
import {
  buildBatchReviewPrompt,
  buildCachedRepoContext,
  buildReviewSystemPrompt,
  buildWalkthroughPrompt,
  numberLines,
} from "./prompts.js";

const logger = createLogger("reviewer-agent");

const WalkthroughOutputSchema = z.object({
  tldr: z.string().min(1),
  risk_level: z.enum(["low", "medium", "high"]),
  risk_reason: z.string().min(1),
  categories: z.array(z.string()).default([]),
  highlights: z.array(z.string()).default([]),
  file_changes: z
    .array(
      z.object({
        path: z.string(),
        change_type: z.enum(["added", "modified", "removed", "renamed", "other"]).default("modified"),
        summary: z.string(),
      }),
    )
    .default([]),
  sequence_diagram_mermaid: z
    .string()
    .nullish()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined)),
});

const RawFindingSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
  start_line: z
    .number()
    .int()
    .positive()
    .nullish()
    .transform((v) => v ?? undefined),
  side: z.enum(["LEFT", "RIGHT"]).default("RIGHT"),
  severity: SeveritySchema,
  category: CategorySchema,
  confidence: z.number().min(0).max(1),
  title: z.string().min(1),
  body: z.string().min(1),
  suggestion: z
    .string()
    .nullish()
    .transform((v) => (v && v.trim().length > 0 ? stripFences(v) : undefined)),
});

const FindingsOutputSchema = z.object({
  findings: z.array(RawFindingSchema).default([]),
});

const WALKTHROUGH_TOOL: LlmToolDefinition = {
  name: "submit_pr_walkthrough",
  description: "Submit a structured summary and file-by-file walkthrough of the pull request.",
  inputSchema: {
    type: "object",
    properties: {
      tldr: { type: "string", description: "Concise 2-4 sentence summary of the PR purpose and changes." },
      risk_level: { type: "string", enum: ["low", "medium", "high"] },
      risk_reason: { type: "string", description: "One sentence explaining the risk assessment." },
      categories: {
        type: "array",
        items: { type: "string" },
        description: "Short tags like Feature, Bugfix, Security, Refactor, Tests, Docs.",
      },
      highlights: {
        type: "array",
        items: { type: "string" },
        description: "2-5 key behavioral or architectural takeaways.",
      },
      file_changes: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            change_type: { type: "string", enum: ["added", "modified", "removed", "renamed", "other"] },
            summary: { type: "string" },
          },
          required: ["path", "change_type", "summary"],
        },
      },
      sequence_diagram_mermaid: {
        type: ["string", "null"],
        description:
          "Optional Mermaid diagram (flowchart LR/TD or sequenceDiagram) without ```mermaid fences. Only include when multi-component interactions changed.",
      },
    },
    required: ["tldr", "risk_level", "risk_reason", "categories", "highlights", "file_changes"],
  },
};

const FINDINGS_TOOL: LlmToolDefinition = {
  name: "submit_review_findings",
  description: "Submit verified inline code review findings anchored to exact diff lines.",
  inputSchema: {
    type: "object",
    properties: {
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string", description: "Exact file path from the changed_file tag." },
            line: { type: "integer", description: "Exact line number from [R<num>] or [L<num>] in annotated_diff." },
            start_line: {
              type: ["integer", "null"],
              description: "Optional start line <= line in the same diff hunk for multi-line comments.",
            },
            side: { type: "string", enum: ["RIGHT", "LEFT"], description: "RIGHT for [R<num>], LEFT for [L<num>]." },
            severity: { type: "string", enum: ["critical", "major", "minor", "nitpick"] },
            category: {
              type: "string",
              enum: [
                "bug",
                "security",
                "performance",
                "error_handling",
                "maintainability",
                "testing",
                "documentation",
                "style",
              ],
            },
            confidence: { type: "number", minimum: 0, maximum: 1 },
            title: { type: "string", description: "Short 4-10 word summary of the issue." },
            body: { type: "string", description: "Clear explanation of the problem, impact, and how to fix it." },
            suggestion: {
              type: ["string", "null"],
              description:
                "Optional exact replacement code for start_line..line when side=RIGHT. Raw code only, no markdown fences.",
            },
          },
          required: ["path", "line", "side", "severity", "category", "confidence", "title", "body"],
        },
      },
    },
    required: ["findings"],
  },
};

function stripFences(raw: string): string {
  const trimmed = raw.replace(/\r\n/g, "\n");
  const match = /^```[^\n]*\n([\s\S]*?)\n```$/.exec(trimmed.trim());
  if (match && match[1] !== undefined) {
    return match[1];
  }
  return trimmed;
}

export function chunkFilesForReview(
  files: ChangedFile[],
  maxFilesPerBatch: number,
  maxBytesPerBatch = 120_000,
): ChangedFile[][] {
  const batches: ChangedFile[][] = [];
  let current: ChangedFile[] = [];
  let currentBytes = 0;

  for (const file of files) {
    const approxBytes = file.patch.length + (file.fullContent?.length ?? 0);
    const exceedsCount = current.length >= maxFilesPerBatch;
    const exceedsBytes = current.length > 0 && currentBytes + approxBytes > maxBytesPerBatch;

    if (exceedsCount || exceedsBytes) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }

    current.push(file);
    currentBytes += approxBytes;
  }

  if (current.length > 0) {
    batches.push(current);
  }

  return batches;
}

export function filterAndValidateFindings(
  rawFindings: InlineFinding[],
  filesByPath: Map<string, ChangedFile>,
  existingComments: ExistingReviewComment[],
  config: ReviewerConfig,
): { accepted: InlineFinding[]; droppedCount: number } {
  const minRank = SEVERITY_RANK[config.reviews.min_severity];
  const accepted: InlineFinding[] = [];
  const seenKeys = new Set<string>();
  let droppedCount = 0;

  for (const finding of rawFindings) {
    if (SEVERITY_RANK[finding.severity] < minRank) {
      droppedCount += 1;
      continue;
    }
    if (finding.confidence < config.reviews.min_confidence) {
      droppedCount += 1;
      continue;
    }

    const file = filesByPath.get(finding.path);
    if (!file) {
      logger.debug("Dropping finding referencing unknown file", { path: finding.path });
      droppedCount += 1;
      continue;
    }

    const validated = validateCommentTarget(file.parsed, {
      line: finding.line,
      startLine: finding.startLine,
      side: finding.side,
    });

    if (!validated.valid) {
      logger.debug("Dropping finding outside diff hunks", {
        path: finding.path,
        line: finding.line,
        side: finding.side,
      });
      droppedCount += 1;
      continue;
    }

    const normalized: InlineFinding = {
      ...finding,
      line: validated.line,
      startLine: validated.startLine,
      side: validated.side,
      suggestion:
        config.reviews.enable_suggestions && validated.side === "RIGHT" ? finding.suggestion : undefined,
    };

    const dedupKey = `${normalized.path}:${normalized.side}:${normalized.line}:${normalized.title.toLowerCase()}`;
    if (seenKeys.has(dedupKey)) {
      droppedCount += 1;
      continue;
    }

    const alreadyPosted = existingComments.some(
      (existing) =>
        existing.path === normalized.path &&
        existing.line === normalized.line &&
        (existing.body.toLowerCase().includes(normalized.title.toLowerCase()) ||
          similarityOverlap(existing.body, normalized.body) > 0.72),
    );
    if (alreadyPosted) {
      droppedCount += 1;
      continue;
    }

    seenKeys.add(dedupKey);
    accepted.push(normalized);
  }

  accepted.sort((a, b) => {
    const severityDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (severityDiff !== 0) return severityDiff;
    return b.confidence - a.confidence;
  });

  if (accepted.length > config.reviews.max_comments) {
    droppedCount += accepted.length - config.reviews.max_comments;
    return {
      accepted: accepted.slice(0, config.reviews.max_comments),
      droppedCount,
    };
  }

  return { accepted, droppedCount };
}

function similarityOverlap(a: string, b: string): number {
  const wordsA = new Set(a.toLowerCase().match(/[a-z0-9_]{4,}/g) ?? []);
  const wordsB = new Set(b.toLowerCase().match(/[a-z0-9_]{4,}/g) ?? []);
  if (wordsA.size === 0 || wordsB.size === 0) return 0;
  let overlap = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) overlap += 1;
  }
  return overlap / Math.min(wordsA.size, wordsB.size);
}

export class PrReviewerAgent {
  constructor(private readonly clientOrFactory: LlmClientOrFactory) {}

  async generateWalkthrough(params: {
    pr: PullRequestMetadata;
    files: ChangedFile[];
    config: ReviewerConfig;
    repoInstructions?: string;
  }): Promise<{ summary: PrWalkthroughSummary; usage: TokenUsage }> {
    const client = resolveLlmClient(this.clientOrFactory, params.config);
    const systemPrompt = buildReviewSystemPrompt(params.config);
    const cachedContext = buildCachedRepoContext(params.pr, params.repoInstructions);
    const userPrompt = buildWalkthroughPrompt(params.files, params.config.reviews.sequence_diagram);

    const response = await client.generateStructured({
      model: params.config.llm.summary_model ?? params.config.llm.model,
      maxTokens: Math.min(params.config.llm.max_tokens, 4096),
      temperature: params.config.llm.temperature,
      systemPrompt,
      cachedContext,
      userPrompt,
      tool: WALKTHROUGH_TOOL,
    });

    const parsed = WalkthroughOutputSchema.parse(response.input);
    return {
      summary: {
        tldr: parsed.tldr,
        riskLevel: parsed.risk_level,
        riskReason: parsed.risk_reason,
        categories: parsed.categories,
        highlights: parsed.highlights,
        fileChanges: parsed.file_changes.map((fc) => ({
          path: fc.path,
          changeType: fc.change_type,
          summary: fc.summary,
        })),
        sequenceDiagramMermaid: parsed.sequence_diagram_mermaid,
      },
      usage: response.usage,
    };
  }

  async reviewFiles(params: {
    pr: PullRequestMetadata;
    files: ChangedFile[];
    existingComments: ExistingReviewComment[];
    config: ReviewerConfig;
    repoInstructions?: string;
  }): Promise<{ findings: InlineFinding[]; droppedCount: number; usage: TokenUsage }> {
    const reviewableFiles = params.files.filter((f) => f.parsed.hunks.length > 0);
    if (reviewableFiles.length === 0) {
      return { findings: [], droppedCount: 0, usage: emptyUsage() };
    }

    const client = resolveLlmClient(this.clientOrFactory, params.config);
    const systemPrompt = buildReviewSystemPrompt(params.config);
    const cachedContext = buildCachedRepoContext(params.pr, params.repoInstructions);
    const batches = chunkFilesForReview(reviewableFiles, params.config.llm.max_files_per_batch);

    let totalUsage = emptyUsage();
    const rawFindings: InlineFinding[] = [];

    for (const batch of batches) {
      const userPrompt = buildBatchReviewPrompt(batch, params.existingComments, params.config);
      const response = await client.generateStructured({
        model: params.config.llm.model,
        maxTokens: params.config.llm.max_tokens,
        temperature: params.config.llm.temperature,
        systemPrompt,
        cachedContext,
        userPrompt,
        tool: FINDINGS_TOOL,
      });

      totalUsage = addUsage(totalUsage, response.usage);
      const parsed = FindingsOutputSchema.parse(response.input);

      for (const item of parsed.findings) {
        rawFindings.push({
          path: item.path,
          line: item.line,
          startLine: item.start_line,
          side: item.side,
          severity: item.severity,
          category: item.category,
          confidence: item.confidence,
          title: item.title,
          body: item.body,
          suggestion: item.suggestion,
        });
      }
    }

    const filesByPath = new Map(reviewableFiles.map((f) => [f.path, f]));
    const { accepted, droppedCount } = filterAndValidateFindings(
      rawFindings,
      filesByPath,
      params.existingComments,
      params.config,
    );

    return {
      findings: accepted,
      droppedCount,
      usage: totalUsage,
    };
  }

  async answerChatReply(
    request: ChatReplyRequest,
    config: ReviewerConfig,
  ): Promise<ChatReplyResult> {
    const client = resolveLlmClient(this.clientOrFactory, config);
    const systemPrompt = [
      `You are an expert AI Pull Request assistant replying to @${request.commentAuthor} on GitHub. Respond in ${config.language}.`,
      "Be direct, helpful, and concise. Only cite code, lines, and symbols visible in the provided context.",
      "If proposing an exact single-file code replacement for the discussed lines, you may include a GitHub ```suggestion block.",
    ].join("\n");

    const cachedContext = buildCachedRepoContext(request.pr, request.repoInstructions);

    const contextSections: string[] = [];
    if (request.file) {
      contextSections.push(`File: ${request.file.path} (status: ${request.file.status})`);
      if (request.targetLine) {
        contextSections.push(`Target line: ${request.targetLine}`);
      }
      if (request.diffHunk) {
        contextSections.push(`Diff hunk:\n\`\`\`diff\n${request.diffHunk}\n\`\`\``);
      } else if (request.file.patch) {
        contextSections.push(`Patch:\n\`\`\`diff\n${request.file.patch.slice(0, 8000)}\n\`\`\``);
      }
      if (request.file.fullContent) {
        contextSections.push(
          `File content:\n\`\`\`\n${numberLines(request.file.fullContent).slice(0, 20000)}\n\`\`\``,
        );
      }
    } else if (request.diffHunk) {
      contextSections.push(`Diff context:\n\`\`\`diff\n${request.diffHunk}\n\`\`\``);
    }

    const messages: Array<{ role: "user" | "assistant"; content: string }> = [];
    if (request.threadHistory.length > 0) {
      for (const msg of request.threadHistory) {
        const role = msg.isBot ? "assistant" : "user";
        const content = msg.isBot ? msg.body : `@${msg.author}: ${msg.body}`;
        const prev = messages[messages.length - 1];
        if (prev && prev.role === role) {
          prev.content += `\n\n${content}`;
        } else {
          messages.push({ role, content });
        }
      }
    }

    const finalUserContent = [
      contextSections.join("\n\n"),
      `Latest message from @${request.commentAuthor}:\n${request.userPrompt}`,
    ]
      .filter(Boolean)
      .join("\n\n---\n\n");

    const lastMsg = messages[messages.length - 1];
    if (lastMsg && lastMsg.role === "user") {
      lastMsg.content += `\n\n${finalUserContent}`;
    } else {
      messages.push({ role: "user", content: finalUserContent });
    }

    if (messages[0]?.role === "assistant") {
      messages.unshift({ role: "user", content: "Review thread context started." });
    }

    const response = await client.generateText({
      model: config.llm.model,
      maxTokens: Math.min(config.llm.max_tokens, 4096),
      temperature: config.llm.temperature,
      systemPrompt,
      cachedContext,
      messages,
    });

    return {
      replyMarkdown: response.text || "I reviewed the context, please clarify what change you'd like me to inspect.",
      usage: response.usage,
    };
  }
}
