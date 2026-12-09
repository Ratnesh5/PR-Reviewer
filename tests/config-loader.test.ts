import { describe, expect, it } from "vitest";
import {
  getPathInstructions,
  parseReviewerConfigYaml,
  shouldIncludePath,
} from "../src/config/loader.js";
import { DEFAULT_EXCLUDED_PATTERNS } from "../src/config/schema.js";

describe("reviewer config loader", () => {
  it("applies defaults, multi-provider defaults, and overrides cleanly", () => {
    const config = parseReviewerConfigYaml(`
language: en-US
reviews:
  profile: chill
  max_comments: 8
  path_instructions:
    - path: "src/api/**"
      instructions: "Ensure authentication and input validation."
llm:
  provider: gemini
  model: gemini-2.5-flash
`);

    expect(config.reviews.profile).toBe("chill");
    expect(config.reviews.min_severity).toBe("major");
    expect(config.reviews.min_confidence).toBeGreaterThanOrEqual(0.75);
    expect(config.reviews.max_comments).toBe(8);
    expect(config.llm.provider).toBe("gemini");
    expect(config.llm.model).toBe("gemini-2.5-flash");
    expect(
      getPathInstructions("src/api/users.ts", config.reviews.path_instructions),
    ).toEqual(["Ensure authentication and input validation."]);
    expect(
      getPathInstructions("src/utils/hash.ts", config.reviews.path_instructions),
    ).toEqual([]);

    // Overriding provider switches default model and base_url when no model override is passed
    const overridden = parseReviewerConfigYaml(
      `llm:\n  provider: gemini\n  model: gemini-2.5-flash\n`,
      { provider: "openrouter" },
    );
    expect(overridden.llm.provider).toBe("openrouter");
    expect(overridden.llm.model).toBe("openrouter/free");
    expect(overridden.llm.base_url).toBe("https://openrouter.ai/api/v1");
  });

  it("evaluates default exclusion patterns and custom include/negate filters", () => {
    expect(shouldIncludePath("package-lock.json", DEFAULT_EXCLUDED_PATTERNS)).toBe(false);
    expect(shouldIncludePath("apps/web/pnpm-lock.yaml", DEFAULT_EXCLUDED_PATTERNS)).toBe(false);
    expect(shouldIncludePath("dist/action/index.cjs", DEFAULT_EXCLUDED_PATTERNS)).toBe(false);
    expect(shouldIncludePath("src/core/reviewer.ts", DEFAULT_EXCLUDED_PATTERNS)).toBe(true);

    const customFilters = ["src/**", "!src/generated/**", "src/generated/keep.ts"];
    expect(shouldIncludePath("src/index.ts", customFilters)).toBe(true);
    expect(shouldIncludePath("src/generated/schema.ts", customFilters)).toBe(false);
    expect(shouldIncludePath("src/generated/keep.ts", customFilters)).toBe(true);
    expect(shouldIncludePath("README.md", customFilters)).toBe(false);
  });
});
