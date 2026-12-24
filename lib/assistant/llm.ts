import OpenAI from "openai";

/**
 * Shared OpenAI client for the assistant (Chat Completions with function tools). LLM_MODEL
 * defaults to a small, cheap model -- interpreting a one-line family message doesn't need
 * a frontier model, and every inbound message pays for one call.
 */
export const DEFAULT_LLM_MODEL = "gpt-5.4-mini";

let client: OpenAI | null = null;

export function llmConfigured(): boolean {
  return !!process.env.OPENAI_API_KEY;
}

export function getLlmClient(): OpenAI {
  if (!llmConfigured()) throw new Error("OPENAI_API_KEY is not set");
  // Short timeout and few retries: this runs inside the webhook's 60s maxDuration.
  client ??= new OpenAI({ timeout: 40_000, maxRetries: 1 });
  return client;
}

export function getLlmModel(): string {
  return process.env.LLM_MODEL || DEFAULT_LLM_MODEL;
}

/** Optional LLM_REASONING_EFFORT for reasoning models (e.g. "minimal" | "low" | "medium");
 * unset leaves the model's default. Not every model accepts it. */
export function getReasoningEffort(): OpenAI.ReasoningEffort | undefined {
  return (process.env.LLM_REASONING_EFFORT as OpenAI.ReasoningEffort | undefined) || undefined;
}

/** One plain-text completion (no tools); null if the model stopped early or refused. */
export async function completeText(system: string, user: string, maxTokens = 2000): Promise<string | null> {
  const response = await getLlmClient().chat.completions.create({
    model: getLlmModel(),
    max_completion_tokens: maxTokens,
    reasoning_effort: getReasoningEffort(),
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
  });
  const choice = response.choices[0];
  if (!choice || choice.finish_reason !== "stop" || choice.message.refusal) return null;
  return choice.message.content?.trim() ?? null;
}
