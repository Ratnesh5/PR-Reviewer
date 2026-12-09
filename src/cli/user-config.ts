import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { z } from "zod";
import {
  DEFAULT_BASE_URL_BY_PROVIDER,
  DEFAULT_MODEL_BY_PROVIDER,
  LlmProviderSchema,
  type LlmProvider,
} from "../config/schema.js";

export const UserSavedConfigSchema = z.object({
  provider: LlmProviderSchema.optional(),
  model: z.string().optional(),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().optional(),
  profile: z.enum(["assertive", "chill"]).optional(),
  githubToken: z.string().optional(),
});

export type UserSavedConfig = z.infer<typeof UserSavedConfigSchema>;

export function getUserConfigDir(): string {
  const override = process.env.PR_REVIEWER_CONFIG_HOME;
  if (override && override.trim().length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".pr-reviewer");
}

export function getUserConfigPath(): string {
  return path.join(getUserConfigDir(), "config.json");
}

export function loadUserSavedConfig(): UserSavedConfig {
  const filePath = getUserConfigPath();
  if (!existsSync(filePath)) {
    return {};
  }
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const validated = UserSavedConfigSchema.safeParse(parsed);
    return validated.success ? validated.data : {};
  } catch {
    return {};
  }
}

export function saveUserSavedConfig(config: UserSavedConfig): string {
  const dir = getUserConfigDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = getUserConfigPath();
  writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  return filePath;
}

export function resetUserSavedConfig(): boolean {
  const filePath = getUserConfigPath();
  if (!existsSync(filePath)) return false;
  rmSync(filePath, { force: true });
  return true;
}

export function maskSecret(secret?: string): string {
  if (!secret) return "(not set)";
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

async function detectLocalOllamaModels(baseUrl = "http://localhost:11434"): Promise<string[]> {
  try {
    const cleanBase = baseUrl.replace(/\/v1\/?$/, "").replace(/\/$/, "");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetch(`${cleanBase}/api/tags`, { signal: controller.signal });
      if (!res.ok) return [];
      const data = (await res.json()) as { models?: Array<{ name?: string }> };
      return (data.models ?? []).map((m) => m.name ?? "").filter(Boolean);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return [];
  }
}

const SETUP_PROVIDERS: Array<{
  key: string;
  provider: LlmProvider;
  label: string;
  needsApiKey: boolean;
  keyHint: string;
}> = [
  {
    key: "1",
    provider: "ollama",
    label: "Ollama (Local & 100% free — no API key needed)",
    needsApiKey: false,
    keyHint: "",
  },
  {
    key: "2",
    provider: "gemini",
    label: "Google Gemini (Free tier via Google AI Studio, no credit card)",
    needsApiKey: true,
    keyHint: "Get a free key at https://aistudio.google.com/apikey",
  },
  {
    key: "3",
    provider: "openrouter",
    label: "OpenRouter (Free `:free` models like openrouter/free, no credit card)",
    needsApiKey: true,
    keyHint: "Get a key at https://openrouter.ai/keys",
  },
  {
    key: "4",
    provider: "groq",
    label: "Groq (Fast free-tier inference)",
    needsApiKey: true,
    keyHint: "Get a key at https://console.groq.com/keys",
  },
  {
    key: "5",
    provider: "openai",
    label: "OpenAI (Paid API key)",
    needsApiKey: true,
    keyHint: "https://platform.openai.com/api-keys",
  },
  {
    key: "6",
    provider: "anthropic",
    label: "Anthropic Claude (Paid API key)",
    needsApiKey: true,
    keyHint: "https://console.anthropic.com/",
  },
  {
    key: "7",
    provider: "openai-compatible",
    label: "Custom OpenAI-compatible server (LM Studio, vLLM, etc.)",
    needsApiKey: false,
    keyHint: "Optional API key if your server requires bearer auth",
  },
];

export async function runSetupWizard(): Promise<void> {
  const existing = loadUserSavedConfig();
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  try {
    console.log("\n=== PR Reviewer Setup Wizard ===");
    console.log(`Config will be saved to: ${getUserConfigPath()}\n`);
    console.log("Choose your default AI provider:");
    for (const option of SETUP_PROVIDERS) {
      console.log(`  [${option.key}] ${option.label}`);
    }

    const defaultIdx = existing.provider
      ? SETUP_PROVIDERS.find((p) => p.provider === existing.provider)?.key ?? "1"
      : "1";
    const providerAnswer = (await rl.question(`\nSelect [1-7] (default ${defaultIdx}): `)).trim();
    const chosen =
      SETUP_PROVIDERS.find((p) => p.key === (providerAnswer || defaultIdx)) ?? SETUP_PROVIDERS[0]!;

    let baseUrl = DEFAULT_BASE_URL_BY_PROVIDER[chosen.provider];
    if (chosen.provider === "ollama" || chosen.provider === "openai-compatible") {
      const currentBase = existing.baseUrl ?? baseUrl ?? "http://localhost:1234/v1";
      const customBase = (
        await rl.question(`Endpoint base URL (default ${currentBase}): `)
      ).trim();
      baseUrl = customBase || currentBase;
    }

    let suggestedModel = DEFAULT_MODEL_BY_PROVIDER[chosen.provider];
    if (chosen.provider === "ollama") {
      const installed = await detectLocalOllamaModels(baseUrl);
      if (installed.length > 0) {
        console.log(`\nDetected local Ollama models: ${installed.join(", ")}`);
        if (!installed.includes(suggestedModel)) {
          suggestedModel = installed[0]!;
        }
      } else {
        console.log(
          `\nNote: Could not reach local Ollama at ${baseUrl}. Make sure Ollama is running and pull a model (e.g. \`ollama pull ${suggestedModel}\`).`,
        );
      }
    }

    const defaultModel =
      existing.provider === chosen.provider && existing.model ? existing.model : suggestedModel;
    const modelAnswer = (await rl.question(`Model ID (default ${defaultModel}): `)).trim();
    const model = modelAnswer || defaultModel;

    let apiKey: string | undefined;
    if (chosen.needsApiKey || chosen.provider === "openai-compatible") {
      if (chosen.keyHint) {
        console.log(`\n${chosen.keyHint}`);
      }
      const existingHint = existing.apiKey ? ` (Enter to keep ${maskSecret(existing.apiKey)})` : "";
      const keyAnswer = (
        await rl.question(
          `${chosen.needsApiKey ? "API key" : "Optional API key"}${existingHint}: `,
        )
      ).trim();
      apiKey = keyAnswer || (existing.provider === chosen.provider ? existing.apiKey : undefined);
    }

    const defaultProfile = existing.profile ?? "assertive";
    const profileAnswer = (
      await rl.question(`Review strictness [assertive/chill] (default ${defaultProfile}): `)
    )
      .trim()
      .toLowerCase();
    const profile: "assertive" | "chill" =
      profileAnswer === "chill" || profileAnswer === "assertive" ? profileAnswer : defaultProfile;

    console.log(
      "\nGitHub token is OPTIONAL for public open-source PRs (60 req/hr unauthenticated, or auto-read from `gh` CLI).",
    );
    const ghHint = existing.githubToken
      ? ` (Enter to keep ${maskSecret(existing.githubToken)})`
      : " (press Enter to skip)";
    const ghAnswer = (await rl.question(`Optional GitHub token${ghHint}: `)).trim();
    const githubToken = ghAnswer || existing.githubToken;

    const saved: UserSavedConfig = {
      provider: chosen.provider,
      model,
      ...(baseUrl ? { baseUrl } : {}),
      ...(apiKey ? { apiKey } : {}),
      profile,
      ...(githubToken ? { githubToken } : {}),
    };

    const savedPath = saveUserSavedConfig(saved);
    console.log(`\nSaved configuration to ${savedPath}`);
    console.log("You can now run:");
    console.log("  pr-reviewer                                    # review your local branch");
    console.log("  pr-reviewer https://github.com/org/repo/pull/1 # review any public GitHub PR");
  } finally {
    rl.close();
  }
}
