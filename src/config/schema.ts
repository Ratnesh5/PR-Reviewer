import { z } from "zod";

export const DEFAULT_EXCLUDED_PATTERNS = [
  "!**/package-lock.json",
  "!**/pnpm-lock.yaml",
  "!**/yarn.lock",
  "!**/bun.lockb",
  "!**/Cargo.lock",
  "!**/poetry.lock",
  "!**/Gemfile.lock",
  "!**/composer.lock",
  "!**/*.min.js",
  "!**/*.min.css",
  "!**/*.map",
  "!**/dist/**",
  "!**/build/**",
  "!**/.next/**",
  "!**/coverage/**",
  "!**/node_modules/**",
  "!**/*.snap",
  "!**/*.png",
  "!**/*.jpg",
  "!**/*.jpeg",
  "!**/*.gif",
  "!**/*.webp",
  "!**/*.ico",
  "!**/*.pdf",
  "!**/*.woff",
  "!**/*.woff2",
];

export const LlmProviderSchema = z.enum([
  "gemini",
  "openrouter",
  "groq",
  "openai",
  "ollama",
  "anthropic",
  "openai-compatible",
]);
export type LlmProvider = z.infer<typeof LlmProviderSchema>;

export const DEFAULT_MODEL_BY_PROVIDER: Record<LlmProvider, string> = {
  gemini: "gemini-2.5-flash",
  openrouter: "openrouter/free",
  groq: "openai/gpt-oss-120b",
  openai: "gpt-4o-mini",
  ollama: "qwen2.5-coder:7b",
  anthropic: "claude-sonnet-5-5",
  "openai-compatible": "gpt-4o-mini",
};

export const DEFAULT_BASE_URL_BY_PROVIDER: Partial<Record<LlmProvider, string>> = {
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  ollama: "http://localhost:11434/v1",
};

export const SeveritySchema = z.enum(["critical", "major", "minor", "nitpick"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const CategorySchema = z.enum([
  "bug",
  "security",
  "performance",
  "error_handling",
  "maintainability",
  "testing",
  "documentation",
  "style",
]);
export type ReviewCategory = z.infer<typeof CategorySchema>;

export const PathInstructionSchema = z.object({
  path: z.string().min(1),
  instructions: z.string().min(1),
});

export const ReviewerConfigSchema = z.object({
  enabled: z.boolean().default(true),
  language: z.string().default("en-US"),
  tone_instructions: z.string().optional(),
  reviews: z
    .object({
      profile: z.enum(["chill", "assertive"]).default("assertive"),
      auto_review: z
        .object({
          enabled: z.boolean().default(true),
          drafts: z.boolean().default(false),
          ignore_title_keywords: z
            .array(z.string())
            .default(["wip", "do not review", "[skip review]", "[skip ci]"]),
          base_branches: z.array(z.string()).default([]),
        })
        .default({}),
      incremental: z.boolean().default(true),
      summary: z.boolean().default(true),
      sequence_diagram: z.boolean().default(true),
      collapse_walkthrough: z.boolean().default(true),
      request_changes_on_critical: z.boolean().default(false),
      min_severity: SeveritySchema.default("minor"),
      min_confidence: z.number().min(0).max(1).default(0.65),
      max_comments: z.number().int().min(1).max(50).default(15),
      enable_suggestions: z.boolean().default(true),
      path_filters: z.array(z.string()).default(DEFAULT_EXCLUDED_PATTERNS),
      path_instructions: z.array(PathInstructionSchema).default([]),
      custom_guidelines: z.array(z.string()).default([]),
      include_repo_instructions: z.boolean().default(true),
    })
    .default({}),
  chat: z
    .object({
      auto_reply: z.boolean().default(true),
      bot_mentions: z.array(z.string()).default([]),
    })
    .default({}),
  llm: z
    .object({
      provider: LlmProviderSchema.default("gemini"),
      model: z.string().default(""),
      summary_model: z.string().optional(),
      base_url: z.string().url().optional(),
      max_tokens: z.number().int().min(512).max(32768).default(8192),
      temperature: z.number().min(0).max(1).default(0.1),
      max_files_per_batch: z.number().int().min(1).max(20).default(6),
      max_diff_bytes_per_file: z.number().int().min(2000).max(200000).default(45000),
      max_context_file_bytes: z.number().int().min(2000).max(200000).default(60000),
    })
    .default({}),
});

export type ReviewerConfig = z.infer<typeof ReviewerConfigSchema>;
export type ReviewerConfigInput = z.input<typeof ReviewerConfigSchema>;

export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  major: 3,
  minor: 2,
  nitpick: 1,
};
