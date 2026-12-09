import { describe, expect, it } from "vitest";
import {
  formatAnnotatedPatch,
  parseFilePatch,
  parseUnifiedDiff,
  validateCommentTarget,
} from "../src/diff/parser.js";

describe("parseFilePatch", () => {
  const samplePatch = [
    "@@ -10,5 +10,7 @@ function greet(name: string) {",
    "   const clean = name.trim();",
    "-  return 'hi ' + clean;",
    "+  if (!clean) {",
    "+    return 'hello';",
    "+  }",
    "+  return `hello ${clean}`;",
    " }",
  ].join("\n");

  it("tracks valid LEFT/RIGHT lines and counts additions/deletions", () => {
    const parsed = parseFilePatch(samplePatch);

    expect(parsed.additions).toBe(4);
    expect(parsed.deletions).toBe(1);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.validLeftLines.has(10)).toBe(true);
    expect(parsed.validLeftLines.has(11)).toBe(true);
    expect(parsed.validRightLines.has(10)).toBe(true);
    expect(parsed.validRightLines.has(14)).toBe(true);
    expect(parsed.addedLines.has(11)).toBe(true);
    expect(parsed.addedLines.has(10)).toBe(false);
  });

  it("formats explicit line numbers for LLM prompts", () => {
    const parsed = parseFilePatch(samplePatch);
    const annotated = formatAnnotatedPatch(parsed);

    expect(annotated).toContain("[R10]     const clean = name.trim();");
    expect(annotated).toContain("[L11] -   return 'hi ' + clean;");
    expect(annotated).toContain("[R11] +   if (!clean) {");
    expect(annotated).toContain("[R14] +   return `hello ${clean}`;");
  });

  it("validates comment targets and handles multi-hunk boundaries", () => {
    const multiHunkPatch = [
      "@@ -1,3 +1,4 @@",
      " line1",
      "+addedA",
      " line2",
      "@@ -20,3 +21,4 @@",
      " line20",
      "+addedB",
      " line21",
    ].join("\n");

    const parsed = parseFilePatch(multiHunkPatch);

    expect(validateCommentTarget(parsed, { line: 2, side: "RIGHT" })).toEqual({
      valid: true,
      side: "RIGHT",
      line: 2,
    });

    // Multi-line within same hunk
    expect(validateCommentTarget(parsed, { startLine: 1, line: 3, side: "RIGHT" })).toEqual({
      valid: true,
      side: "RIGHT",
      startLine: 1,
      line: 3,
    });

    // Cross-hunk startLine collapses to single line on valid end line
    expect(validateCommentTarget(parsed, { startLine: 2, line: 22, side: "RIGHT" })).toEqual({
      valid: true,
      side: "RIGHT",
      line: 22,
    });

    // Outside any hunk
    expect(validateCommentTarget(parsed, { line: 10, side: "RIGHT" }).valid).toBe(false);
  });
});

describe("parseUnifiedDiff", () => {
  it("parses multiple files including added and renamed files", () => {
    const diff = [
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 90%",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "--- a/src/old.ts",
      "+++ b/src/new.ts",
      "@@ -1,2 +1,2 @@",
      "-export const a = 1;",
      "+export const a = 2;",
      " export const b = 3;",
      "diff --git a/src/added.ts b/src/added.ts",
      "new file mode 100644",
      "index 0000000..1234567",
      "--- /dev/null",
      "+++ b/src/added.ts",
      "@@ -0,0 +1,2 @@",
      "+export function ping() {",
      "+  return 'pong';",
      "+}",
    ].join("\n");

    const files = parseUnifiedDiff(diff);
    expect(files).toHaveLength(2);
    expect(files[0]?.status).toBe("renamed");
    expect(files[0]?.previousPath).toBe("src/old.ts");
    expect(files[0]?.path).toBe("src/new.ts");
    expect(files[1]?.status).toBe("added");
    expect(files[1]?.path).toBe("src/added.ts");
    expect(files[1]?.parsed.additions).toBe(3);
  });
});
