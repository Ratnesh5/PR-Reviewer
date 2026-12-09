import { minimatch } from "minimatch";
import YAML from "yaml";
import {
  DEFAULT_BASE_URL_BY_PROVIDER,
  DEFAULT_MODEL_BY_PROVIDER,
  ReviewerConfigSchema,
  type LlmProvider,
  type ReviewerConfig,
  type ReviewerConfigInput,
} from "./schema.js";

export const CONFIG_FILE_CANDIDATES = [
  ".pr-reviewer.yml",
  ".pr-reviewer.yaml",
  ".github/pr-reviewer.yml",
  ".github/pr-reviewer.yaml",
];

export interface ConfigOverrides {
  provider?: LlmProvider;
  model?: string;
  baseUrl?: string;
  profile?: "chill" | "assertive";
  minSeverity?: "critical" | "major" | "minor" | "nitpick";
  maxComments?: number;
  requestChangesOnCritical?: boolean;
}

export function parseReviewerConfigYaml(rawYaml: string, overrides?: ConfigOverrides): ReviewerConfig {
  const parsed = rawYaml.trim().length > 0 ? (YAML.parse(rawYaml) as unknown) : {};
  const baseObj = (parsed && typeof parsed === "object" ? parsed : {}) as ReviewerConfigInput;
  return mergeConfigWithOverrides(baseObj, overrides);
}

export function mergeConfigWithOverrides(
  input: ReviewerConfigInput = {},
  overrides?: ConfigOverrides,
): ReviewerConfig {
  const config = ReviewerConfigSchema.parse(input);

  const yamlProvider = input.llm?.provider;
  if (overrides?.provider) {
    config.llm.provider = overrides.provider;
  }

  if (overrides?.model) {
    config.llm.model = overrides.model;
  } else if (
    !config.llm.model ||
    (overrides?.provider && yamlProvider && overrides.provider !== yamlProvider)
  ) {
    // If provider was overridden from the outside (e.g. Action input) and no model override was passed,
    // use the default model for the overridden provider rather than keeping an incompatible YAML model ID.
    config.llm.model = DEFAULT_MODEL_BY_PROVIDER[config.llm.provider];
  }

  if (overrides?.baseUrl) {
    config.llm.base_url = overrides.baseUrl;
  } else if (!config.llm.base_url) {
    config.llm.base_url = DEFAULT_BASE_URL_BY_PROVIDER[config.llm.provider];
  }

  const effectiveProfile = overrides?.profile ?? input.reviews?.profile;
  if (overrides?.profile) {
    config.reviews.profile = overrides.profile;
  }
  if (effectiveProfile === "chill") {
    if (!input.reviews?.min_severity && !overrides?.minSeverity) {
      config.reviews.min_severity = "major";
    }
    if (input.reviews?.min_confidence === undefined) {
      config.reviews.min_confidence = Math.max(config.reviews.min_confidence, 0.75);
    }
  }
  if (overrides?.minSeverity) {
    config.reviews.min_severity = overrides.minSeverity;
  }
  if (overrides?.maxComments !== undefined) {
    config.reviews.max_comments = overrides.maxComments;
  }
  if (overrides?.requestChangesOnCritical !== undefined) {
    config.reviews.request_changes_on_critical = overrides.requestChangesOnCritical;
  }

  return config;
}

/**
 * Evaluates CodeRabbit-style `path_filters` (supports inclusion globs and `!exclude` globs).
 * - If positive inclusion globs exist, file must match at least one positive glob.
 * - Any matching `!exclude` glob excludes the file unless re-included later in the list.
 */
export function shouldIncludePath(filePath: string, pathFilters: string[]): boolean {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  const positiveGlobs = pathFilters.filter((p) => !p.startsWith("!"));

  let included = positiveGlobs.length === 0;

  for (const rawPattern of pathFilters) {
    const isNegated = rawPattern.startsWith("!");
    const pattern = (isNegated ? rawPattern.slice(1) : rawPattern).replace(/^\.\//, "");
    if (!pattern) continue;

    if (minimatch(normalized, pattern, { dot: true, matchBase: false })) {
      included = !isNegated;
    }
  }

  return included;
}

/**
 * Returns all custom instructions whose path glob matches `filePath`.
 */
export function getPathInstructions(
  filePath: string,
  pathInstructions: Array<{ path: string; instructions: string }>,
): string[] {
  const normalized = filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  return pathInstructions
    .filter((entry) => minimatch(normalized, entry.path, { dot: true }))
    .map((entry) => entry.instructions);
}
