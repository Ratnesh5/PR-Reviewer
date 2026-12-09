export type DiffSide = "LEFT" | "RIGHT";
export type DiffLineType = "context" | "add" | "del";

export interface DiffLine {
  type: DiffLineType;
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
  validRightLines: Set<number>;
  validLeftLines: Set<number>;
  addedLines: Set<number>;
}

export interface ParsedPatch {
  hunks: DiffHunk[];
  validRightLines: Set<number>;
  validLeftLines: Set<number>;
  addedLines: Set<number>;
  additions: number;
  deletions: number;
}

export interface UnifiedDiffFile {
  path: string;
  previousPath?: string;
  status: "added" | "modified" | "removed" | "renamed";
  patch: string;
  parsed: ParsedPatch;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parses a GitHub `file.patch` (single-file unified diff without `diff --git` header)
 * into structured hunks and exact valid LEFT/RIGHT line sets.
 */
export function parseFilePatch(patch: string): ParsedPatch {
  const hunks: DiffHunk[] = [];
  const validRightLines = new Set<number>();
  const validLeftLines = new Set<number>();
  const addedLines = new Set<number>();
  let additions = 0;
  let deletions = 0;

  if (!patch.trim()) {
    return { hunks, validRightLines, validLeftLines, addedLines, additions, deletions };
  }

  const rawLines = patch.split(/\r?\n/);
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const rawLine of rawLines) {
    const headerMatch = HUNK_HEADER_RE.exec(rawLine);
    if (headerMatch) {
      const oldStart = Number(headerMatch[1]);
      const oldCount = headerMatch[2] !== undefined ? Number(headerMatch[2]) : 1;
      const newStart = Number(headerMatch[3]);
      const newCount = headerMatch[4] !== undefined ? Number(headerMatch[4]) : 1;

      currentHunk = {
        header: rawLine,
        oldStart,
        oldLines: oldCount,
        newStart,
        newLines: newCount,
        lines: [],
        validRightLines: new Set<number>(),
        validLeftLines: new Set<number>(),
        addedLines: new Set<number>(),
      };
      hunks.push(currentHunk);
      oldLine = oldStart;
      newLine = newStart;
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    if (rawLine.startsWith("\\ No newline at end of file")) {
      continue;
    }

    const prefix = rawLine[0];
    const content = rawLine.slice(1);

    if (prefix === "+") {
      currentHunk.lines.push({
        type: "add",
        oldLine: null,
        newLine,
        content,
      });
      currentHunk.validRightLines.add(newLine);
      currentHunk.addedLines.add(newLine);
      validRightLines.add(newLine);
      addedLines.add(newLine);
      additions += 1;
      newLine += 1;
    } else if (prefix === "-") {
      currentHunk.lines.push({
        type: "del",
        oldLine,
        newLine: null,
        content,
      });
      currentHunk.validLeftLines.add(oldLine);
      validLeftLines.add(oldLine);
      deletions += 1;
      oldLine += 1;
    } else if (prefix === " " || rawLine === "") {
      // GitHub sometimes trims trailing space on empty context lines
      const actualContent = prefix === " " ? content : "";
      currentHunk.lines.push({
        type: "context",
        oldLine,
        newLine,
        content: actualContent,
      });
      currentHunk.validRightLines.add(newLine);
      currentHunk.validLeftLines.add(oldLine);
      validRightLines.add(newLine);
      validLeftLines.add(oldLine);
      oldLine += 1;
      newLine += 1;
    }
  }

  return {
    hunks,
    validRightLines,
    validLeftLines,
    addedLines,
    additions,
    deletions,
  };
}

/**
 * Formats a parsed patch with explicit line-number annotations so LLMs can
 * cite exact line numbers without counting hunk offsets.
 */
export function formatAnnotatedPatch(parsed: ParsedPatch): string {
  if (parsed.hunks.length === 0) {
    return "(No textual diff available — binary file or empty diff)";
  }

  const out: string[] = [];
  for (const hunk of parsed.hunks) {
    out.push(hunk.header);
    for (const line of hunk.lines) {
      if (line.type === "add") {
        out.push(`[R${line.newLine}] + ${line.content}`);
      } else if (line.type === "del") {
        out.push(`[L${line.oldLine}] - ${line.content}`);
      } else {
        out.push(`[R${line.newLine}]   ${line.content}`);
      }
    }
  }
  return out.join("\n");
}

export interface ValidatedLineRange {
  valid: boolean;
  side: DiffSide;
  line: number;
  startLine?: number;
  reason?: string;
}

/**
 * Validates whether a comment target (`line`, optional `startLine`, `side`) falls inside
 * a GitHub diff hunk. If `startLine` is out-of-hunk or crosses hunks while `line` is valid,
 * collapses to a single-line comment so GitHub's Review API will accept it.
 */
export function validateCommentTarget(
  parsed: ParsedPatch,
  target: { line: number; startLine?: number; side?: DiffSide },
): ValidatedLineRange {
  const side: DiffSide = target.side ?? "RIGHT";
  const lineSet = side === "RIGHT" ? parsed.validRightLines : parsed.validLeftLines;

  if (!Number.isInteger(target.line) || target.line <= 0 || !lineSet.has(target.line)) {
    return {
      valid: false,
      side,
      line: target.line,
      reason: `Line ${target.line} (${side}) is not within any diff hunk`,
    };
  }

  if (target.startLine !== undefined && target.startLine !== target.line) {
    const start = target.startLine;
    if (!Number.isInteger(start) || start <= 0 || start > target.line) {
      return { valid: true, side, line: target.line };
    }

    const endHunk = parsed.hunks.find((h) =>
      side === "RIGHT" ? h.validRightLines.has(target.line) : h.validLeftLines.has(target.line),
    );
    const startInSameHunk =
      endHunk !== undefined &&
      (side === "RIGHT" ? endHunk.validRightLines.has(start) : endHunk.validLeftLines.has(start));

    if (startInSameHunk) {
      return {
        valid: true,
        side,
        startLine: start,
        line: target.line,
      };
    }

    // Fall back to single-line comment on `line` if `startLine` is outside the same hunk
    return {
      valid: true,
      side,
      line: target.line,
    };
  }

  return {
    valid: true,
    side,
    line: target.line,
  };
}

/**
 * Parses a full multi-file `git diff` output (for local CLI review mode).
 */
export function parseUnifiedDiff(fullDiff: string): UnifiedDiffFile[] {
  const files: UnifiedDiffFile[] = [];
  if (!fullDiff.trim()) return files;

  const sections = fullDiff.split(/^diff --git /m).filter((s) => s.trim().length > 0);

  for (const section of sections) {
    const lines = section.split(/\r?\n/);
    const header = lines[0] ?? "";
    const match = /^a\/(.+?) b\/(.+)$/.exec(header);

    let previousPath = match?.[1];
    let filePath = match?.[2] ?? "";
    let status: UnifiedDiffFile["status"] = "modified";
    let hunkStartIdx = -1;

    for (let i = 1; i < lines.length; i += 1) {
      const l = lines[i] ?? "";
      if (l.startsWith("new file mode")) {
        status = "added";
      } else if (l.startsWith("deleted file mode")) {
        status = "removed";
      } else if (l.startsWith("rename from ")) {
        status = "renamed";
        previousPath = l.slice("rename from ".length).trim();
      } else if (l.startsWith("rename to ")) {
        filePath = l.slice("rename to ".length).trim();
      } else if (l.startsWith("--- a/")) {
        previousPath = l.slice("--- a/".length).trim();
      } else if (l.startsWith("+++ b/")) {
        filePath = l.slice("+++ b/".length).trim();
      } else if (l.startsWith("@@ ")) {
        hunkStartIdx = i;
        break;
      }
    }

    const patch = hunkStartIdx >= 0 ? lines.slice(hunkStartIdx).join("\n") : "";
    if (!filePath && previousPath) {
      filePath = previousPath;
    }
    if (!filePath) continue;

    files.push({
      path: filePath,
      previousPath: previousPath && previousPath !== filePath ? previousPath : undefined,
      status,
      patch,
      parsed: parseFilePatch(patch),
    });
  }

  return files;
}
