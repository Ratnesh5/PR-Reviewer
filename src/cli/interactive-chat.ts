import { createInterface } from "node:readline/promises";
import type { ReviewerConfig } from "../config/schema.js";
import type {
  ChangedFile,
  InlineFinding,
  PullRequestMetadata,
  ReviewCommentThreadMessage,
} from "../core/types.js";
import type { PrReviewerAgent } from "../llm/reviewer-agent.js";

export interface InteractiveChatContext {
  pr: PullRequestMetadata;
  files: ChangedFile[];
  findings: InlineFinding[];
  config: ReviewerConfig;
  repoInstructions?: string;
}

function findReferencedFinding(
  question: string,
  findings: InlineFinding[],
): InlineFinding | undefined {
  const match = /#(\d+)/.exec(question);
  if (!match || !match[1]) return undefined;
  const idx = Number(match[1]) - 1;
  return idx >= 0 && idx < findings.length ? findings[idx] : undefined;
}

export async function runInteractiveCliChat(
  agent: PrReviewerAgent,
  context: InteractiveChatContext,
): Promise<void> {
  if (!process.stdin.isTTY) {
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const history: ReviewCommentThreadMessage[] = [];

  console.log('\n--- Interactive Q&A (type a question, e.g. "explain #1", or "exit") ---');

  try {
    while (true) {
      const answer = (await rl.question("\nYou> ")).trim();
      if (!answer) continue;
      if (answer.toLowerCase() === "exit" || answer.toLowerCase() === "quit") {
        break;
      }

      const finding = findReferencedFinding(answer, context.findings);
      const targetFile = finding
        ? context.files.find((f) => f.path === finding.path)
        : context.files[0];

      const diffContext = finding
        ? [
            `Referenced Finding: [${finding.severity.toUpperCase()}] ${finding.path}:${finding.line} — ${finding.title}`,
            finding.body,
            targetFile?.patch ? `Patch:\n${targetFile.patch.slice(0, 6000)}` : "",
          ]
            .filter(Boolean)
            .join("\n\n")
        : context.files
            .slice(0, 12)
            .map((f) => `### ${f.path} (${f.status})\n${f.patch.slice(0, 1500)}`)
            .join("\n\n");

      try {
        const reply = await agent.answerChatReply(
          {
            pr: context.pr,
            userPrompt: answer,
            commentAuthor: context.pr.author,
            file: finding ? targetFile : undefined,
            targetLine: finding?.line,
            diffHunk: diffContext,
            threadHistory: history,
            repoInstructions: context.repoInstructions,
          },
          context.config,
        );

        console.log(`\nReviewer> ${reply.replyMarkdown}`);

        history.push(
          {
            author: context.pr.author,
            isBot: false,
            body: answer,
            createdAt: new Date().toISOString(),
          },
          {
            author: "pr-reviewer",
            isBot: true,
            body: reply.replyMarkdown,
            createdAt: new Date().toISOString(),
          },
        );
      } catch (error) {
        console.error(
          `\nError: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } finally {
    rl.close();
  }
}
