import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI, Type, type Schema } from "@google/genai";
import OpenAI from "openai";
import type { LlmProvider, ReviewerConfig } from "../config/schema.js";
import type { TokenUsage } from "../core/types.js";
import { createLogger } from "../utils/logger.js";

const logger = createLogger("llm-client");

export interface LlmToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    [k: string]: unknown;
  };
}

export interface StructuredPromptParams {
  model: string;
  maxTokens: number;
  temperature: number;
  systemPrompt: string;
  cachedContext?: string;
  userPrompt: string;
  tool: LlmToolDefinition;
}

export interface TextPromptParams {
  model: string;
  maxTokens: number;
  temperature: number;
  systemPrompt: string;
  cachedContext?: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}

export interface LlmStructuredResponse<T = unknown> {
  input: T;
  usage: TokenUsage;
}

export interface LlmTextResponse {
  text: string;
  usage: TokenUsage;
}

export interface LlmClient {
  generateStructured<T = unknown>(params: StructuredPromptParams): Promise<LlmStructuredResponse<T>>;
  generateText(params: TextPromptParams): Promise<LlmTextResponse>;
}

export type LlmClientOrFactory = LlmClient | ((config: ReviewerConfig) => LlmClient);

export function resolveLlmClient(
  clientOrFactory: LlmClientOrFactory,
  config: ReviewerConfig,
): LlmClient {
  return typeof clientOrFactory === "function" ? clientOrFactory(config) : clientOrFactory;
}

export function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
  };
}

export function addUsage(acc: TokenUsage, next: TokenUsage): TokenUsage {
  return {
    inputTokens: acc.inputTokens + next.inputTokens,
    outputTokens: acc.outputTokens + next.outputTokens,
    cacheCreationInputTokens: acc.cacheCreationInputTokens + next.cacheCreationInputTokens,
    cacheReadInputTokens: acc.cacheReadInputTokens + next.cacheReadInputTokens,
  };
}

function isRetryableStatus(status: unknown): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 529;
}

async function withRetry<R>(label: string, fn: () => Promise<R>, maxAttempts = 3): Promise<R> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status =
        error && typeof error === "object"
          ? ((error as { status?: number; statusCode?: number }).status ??
            (error as { statusCode?: number }).statusCode)
          : undefined;
      if (!isRetryableStatus(status) || attempt === maxAttempts) {
        throw error;
      }
      const delayMs = Math.min(1000 * 2 ** (attempt - 1), 8000);
      logger.warn(`Transient ${label} API error; retrying`, {
        attempt,
        status,
        delayMs,
        error: error instanceof Error ? error.message : String(error),
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastError;
}

/**
 * Extracts a JSON object from raw LLM output, handling optional ```json fences or wrapper prose.
 */
export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Model returned an empty response when JSON was expected.");
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip markdown code fences if present
    const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/i.exec(trimmed);
    if (fenced && fenced[1]) {
      return JSON.parse(fenced[1].trim());
    }

    // Fallback: slice outermost { ... }
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }

    throw new Error(`Unable to parse JSON from model output: ${trimmed.slice(0, 200)}`);
  }
}

/**
 * Converts a standard JSON Schema object into a Gemini OpenAPI 3.0 Schema object.
 */
export function toGeminiSchema(rawSchema: Record<string, unknown>): Schema {
  const schemaType = rawSchema.type;
  let resolvedType: Type = Type.OBJECT;
  let nullable = false;

  if (Array.isArray(schemaType)) {
    nullable = schemaType.includes("null");
    const primary = schemaType.find((t) => t !== "null");
    resolvedType = mapPrimitiveType(primary);
  } else if (typeof schemaType === "string") {
    resolvedType = mapPrimitiveType(schemaType);
  }

  const out: Schema = {
    type: resolvedType,
    ...(nullable ? { nullable: true } : {}),
    ...(typeof rawSchema.description === "string" ? { description: rawSchema.description } : {}),
  };

  if (Array.isArray(rawSchema.enum)) {
    out.enum = rawSchema.enum.map(String);
  }
  if (typeof rawSchema.minimum === "number") {
    out.minimum = rawSchema.minimum;
  }
  if (typeof rawSchema.maximum === "number") {
    out.maximum = rawSchema.maximum;
  }
  if (Array.isArray(rawSchema.required)) {
    out.required = rawSchema.required.map(String);
  }
  if (rawSchema.items && typeof rawSchema.items === "object") {
    out.items = toGeminiSchema(rawSchema.items as Record<string, unknown>);
  }
  if (rawSchema.properties && typeof rawSchema.properties === "object") {
    const props: Record<string, Schema> = {};
    for (const [key, value] of Object.entries(rawSchema.properties as Record<string, unknown>)) {
      if (value && typeof value === "object") {
        props[key] = toGeminiSchema(value as Record<string, unknown>);
      }
    }
    out.properties = props;
  }

  return out;
}

function mapPrimitiveType(value: unknown): Type {
  switch (value) {
    case "string":
      return Type.STRING;
    case "integer":
      return Type.INTEGER;
    case "number":
      return Type.NUMBER;
    case "boolean":
      return Type.BOOLEAN;
    case "array":
      return Type.ARRAY;
    case "object":
    default:
      return Type.OBJECT;
  }
}

export class GeminiLlmClient implements LlmClient {
  private readonly ai: GoogleGenAI;

  constructor(apiKey: string) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  async generateStructured<T = unknown>(
    params: StructuredPromptParams,
  ): Promise<LlmStructuredResponse<T>> {
    const systemInstruction = [params.systemPrompt, params.cachedContext].filter(Boolean).join("\n\n");
    const responseSchema = toGeminiSchema(params.tool.inputSchema);

    const response = await withRetry("Gemini", () =>
      this.ai.models.generateContent({
        model: params.model,
        contents: params.userPrompt,
        config: {
          systemInstruction,
          temperature: params.temperature,
          maxOutputTokens: params.maxTokens,
          responseMimeType: "application/json",
          responseSchema,
        },
      }),
    );

    const rawText = response.text ?? "";
    const parsed = extractJsonObject(rawText) as T;

    return {
      input: parsed,
      usage: {
        inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: response.usageMetadata?.cachedContentTokenCount ?? 0,
      },
    };
  }

  async generateText(params: TextPromptParams): Promise<LlmTextResponse> {
    const systemInstruction = [params.systemPrompt, params.cachedContext].filter(Boolean).join("\n\n");
    const contents = params.messages.map((m) => ({
      role: m.role === "assistant" ? ("model" as const) : ("user" as const),
      parts: [{ text: m.content }],
    }));

    const response = await withRetry("Gemini", () =>
      this.ai.models.generateContent({
        model: params.model,
        contents,
        config: {
          systemInstruction,
          temperature: params.temperature,
          maxOutputTokens: params.maxTokens,
        },
      }),
    );

    return {
      text: (response.text ?? "").trim(),
      usage: {
        inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: response.usageMetadata?.cachedContentTokenCount ?? 0,
      },
    };
  }
}

export class OpenAICompatibleLlmClient implements LlmClient {
  private readonly client: OpenAI;

  constructor(
    private readonly providerName: string,
    apiKey: string,
    baseURL?: string,
  ) {
    const defaultHeaders: Record<string, string> | undefined =
      providerName === "openrouter"
        ? {
            "HTTP-Referer": "https://github.com/pr-reviewer-bot",
            "X-Title": "PR Reviewer Bot",
          }
        : undefined;

    this.client = new OpenAI({
      apiKey,
      ...(baseURL ? { baseURL } : {}),
      ...(defaultHeaders ? { defaultHeaders } : {}),
    });
  }

  async generateStructured<T = unknown>(
    params: StructuredPromptParams,
  ): Promise<LlmStructuredResponse<T>> {
    const combinedSystem = [params.systemPrompt, params.cachedContext].filter(Boolean).join("\n\n");

    // First attempt: OpenAI function calling (`tool_choice`) for strict structured output
    try {
      const completion = await withRetry(this.providerName, () =>
        this.client.chat.completions.create({
          model: params.model,
          max_tokens: params.maxTokens,
          temperature: params.temperature,
          messages: [
            { role: "system", content: combinedSystem },
            { role: "user", content: params.userPrompt },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: params.tool.name,
                description: params.tool.description,
                parameters: params.tool.inputSchema,
              },
            },
          ],
          tool_choice: {
            type: "function",
            function: { name: params.tool.name },
          },
        }),
      );

      const message = completion.choices[0]?.message;
      const toolCall = message?.tool_calls?.find((c) => c.type === "function");
      const usage = extractOpenAIUsage(completion.usage);

      if (toolCall && toolCall.type === "function") {
        return {
          input: extractJsonObject(toolCall.function.arguments) as T,
          usage,
        };
      }

      if (message?.content) {
        return {
          input: extractJsonObject(message.content) as T,
          usage,
        };
      }
    } catch (error) {
      const status = (error as { status?: number }).status;
      // If provider/free model rejects tool_choice (400/404/422), fall back to JSON-mode prompt
      if (status !== 400 && status !== 404 && status !== 422) {
        throw error;
      }
      logger.warn(`${this.providerName} tool_choice rejected; falling back to JSON completion`, {
        model: params.model,
        status,
      });
    }

    const jsonSchemaHint = JSON.stringify(params.tool.inputSchema, null, 2);
    const jsonSystem = `${combinedSystem}\n\nYou MUST reply with ONLY a valid JSON object matching this schema (no markdown prose):\n${jsonSchemaHint}`;

    const runJsonCompletion = (useJsonResponseFormat: boolean) =>
      withRetry(this.providerName, () =>
        this.client.chat.completions.create({
          model: params.model,
          max_tokens: params.maxTokens,
          temperature: params.temperature,
          ...(useJsonResponseFormat ? { response_format: { type: "json_object" } } : {}),
          messages: [
            { role: "system", content: jsonSystem },
            { role: "user", content: params.userPrompt },
          ],
        }),
      );

    let completion;
    try {
      completion = await runJsonCompletion(true);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status !== 400 && status !== 404 && status !== 422) {
        throw err;
      }
      completion = await runJsonCompletion(false);
    }

    const content = completion.choices[0]?.message?.content ?? "";
    return {
      input: extractJsonObject(content) as T,
      usage: extractOpenAIUsage(completion.usage),
    };
  }

  async generateText(params: TextPromptParams): Promise<LlmTextResponse> {
    const combinedSystem = [params.systemPrompt, params.cachedContext].filter(Boolean).join("\n\n");
    const completion = await withRetry(this.providerName, () =>
      this.client.chat.completions.create({
        model: params.model,
        max_tokens: params.maxTokens,
        temperature: params.temperature,
        messages: [
          { role: "system", content: combinedSystem },
          ...params.messages.map((m) => ({ role: m.role, content: m.content })),
        ],
      }),
    );

    return {
      text: (completion.choices[0]?.message?.content ?? "").trim(),
      usage: extractOpenAIUsage(completion.usage),
    };
  }
}

function extractOpenAIUsage(usage?: OpenAI.Completions.CompletionUsage): TokenUsage {
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
  };
}

export class AnthropicLlmClient implements LlmClient {
  private readonly sdk: Anthropic;

  constructor(apiKey: string) {
    this.sdk = new Anthropic({ apiKey });
  }

  async generateStructured<T = unknown>(
    params: StructuredPromptParams,
  ): Promise<LlmStructuredResponse<T>> {
    const systemBlocks: Array<{ type: "text"; text: string; cache_control?: { type: "ephemeral" } }> = [
      {
        type: "text",
        text: params.systemPrompt,
        cache_control: { type: "ephemeral" },
      },
    ];
    if (params.cachedContext && params.cachedContext.trim().length > 0) {
      systemBlocks.push({
        type: "text",
        text: params.cachedContext,
        cache_control: { type: "ephemeral" },
      });
    }

    const message = await withRetry("Anthropic", () =>
      this.sdk.messages.create({
        model: params.model,
        max_tokens: params.maxTokens,
        temperature: params.temperature,
        system: systemBlocks,
        messages: [{ role: "user", content: params.userPrompt }],
        tools: [
          {
            name: params.tool.name,
            description: params.tool.description,
            input_schema: params.tool.inputSchema,
          },
        ],
        tool_choice: {
          type: "tool",
          name: params.tool.name,
          disable_parallel_tool_use: true,
        },
      }),
    );

    const toolBlock = message.content.find(
      (block) => block.type === "tool_use" && block.name === params.tool.name,
    );

    if (!toolBlock || toolBlock.type !== "tool_use") {
      throw new Error(
        `Anthropic did not return expected tool_use block '${params.tool.name}' (stop_reason=${message.stop_reason ?? "unknown"}).`,
      );
    }

    return {
      input: toolBlock.input as T,
      usage: {
        inputTokens: message.usage.input_tokens ?? 0,
        outputTokens: message.usage.output_tokens ?? 0,
        cacheCreationInputTokens: message.usage.cache_creation_input_tokens ?? 0,
        cacheReadInputTokens: message.usage.cache_read_input_tokens ?? 0,
      },
    };
  }

  async generateText(params: TextPromptParams): Promise<LlmTextResponse> {
    const systemBlocks: Array<{ type: "text"; text: string; cache_control?: { type: "ephemeral" } }> = [
      {
        type: "text",
        text: params.systemPrompt,
        cache_control: { type: "ephemeral" },
      },
    ];
    if (params.cachedContext && params.cachedContext.trim().length > 0) {
      systemBlocks.push({
        type: "text",
        text: params.cachedContext,
        cache_control: { type: "ephemeral" },
      });
    }

    const message = await withRetry("Anthropic", () =>
      this.sdk.messages.create({
        model: params.model,
        max_tokens: params.maxTokens,
        temperature: params.temperature,
        system: systemBlocks,
        messages: params.messages,
      }),
    );

    const text = message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trim();

    return {
      text,
      usage: {
        inputTokens: message.usage.input_tokens ?? 0,
        outputTokens: message.usage.output_tokens ?? 0,
        cacheCreationInputTokens: message.usage.cache_creation_input_tokens ?? 0,
        cacheReadInputTokens: message.usage.cache_read_input_tokens ?? 0,
      },
    };
  }
}

export function resolveApiKeyForProvider(provider: LlmProvider, explicitKey?: string): string {
  if (explicitKey && explicitKey.trim().length > 0) {
    return explicitKey.trim();
  }

  const candidatesByProvider: Record<LlmProvider, string[]> = {
    gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "LLM_API_KEY"],
    openrouter: ["OPENROUTER_API_KEY", "LLM_API_KEY"],
    groq: ["GROQ_API_KEY", "LLM_API_KEY"],
    openai: ["OPENAI_API_KEY", "LLM_API_KEY"],
    anthropic: ["ANTHROPIC_API_KEY", "LLM_API_KEY"],
    "openai-compatible": ["LLM_API_KEY", "OPENAI_API_KEY"],
    ollama: ["OLLAMA_API_KEY", "LLM_API_KEY"],
  };

  for (const envName of candidatesByProvider[provider]) {
    const val = process.env[envName];
    if (val && val.trim().length > 0) {
      return val.trim();
    }
  }

  if (provider === "ollama") {
    return "ollama";
  }

  const expectedVars = candidatesByProvider[provider].join(" or ");
  throw new Error(
    `Missing API key for provider "${provider}". Provide \`api-key\` input or set ${expectedVars}.`,
  );
}

export function createLlmClient(params: {
  provider: LlmProvider;
  apiKey?: string;
  baseUrl?: string;
}): LlmClient {
  const apiKey = resolveApiKeyForProvider(params.provider, params.apiKey);

  switch (params.provider) {
    case "gemini":
      return new GeminiLlmClient(apiKey);
    case "anthropic":
      return new AnthropicLlmClient(apiKey);
    case "openrouter":
    case "groq":
    case "openai":
    case "ollama":
    case "openai-compatible":
      return new OpenAICompatibleLlmClient(params.provider, apiKey, params.baseUrl);
  }
}
