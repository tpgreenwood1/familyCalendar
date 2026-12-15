import Anthropic from "@anthropic-ai/sdk";

/**
 * Shared Anthropic client for the assistant. LLM_MODEL defaults to a fast, cheap model, per
 * the build spec -- interpreting a one-line family message doesn't need a frontier model,
 * and every inbound message pays for one call.
 */
export const DEFAULT_LLM_MODEL = "claude-haiku-5-5";

let client: Anthropic | null = null;

export function getLlmClient(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set");
  // Short timeout and few retries: this runs inside the webhook's 60s maxDuration.
  client ??= new Anthropic({ timeout: 40_000, maxRetries: 1 });
  return client;
}

export function getLlmModel(): string {
  return process.env.LLM_MODEL || DEFAULT_LLM_MODEL;
}

export function textOf(message: Anthropic.Message): string {
  return message.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}
