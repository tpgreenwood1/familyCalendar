/**
 * Structured JSON logs for the assistant/reminder paths (docs/ASSISTANT.md "Hardening").
 * One line per event so Vercel's log search can filter on `event`. Never pass message
 * bodies, tokens or phone-number-free-text here -- callers log ids, counts and outcomes only.
 */
type LogFields = Record<string, string | number | boolean | null | undefined>;

export function logEvent(event: string, fields: LogFields = {}): void {
  console.log(JSON.stringify({ level: "info", event, at: new Date().toISOString(), ...fields }));
}

export function logError(event: string, error: unknown, fields: LogFields = {}): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    JSON.stringify({ level: "error", event, at: new Date().toISOString(), error: message, ...fields })
  );
}

/** Masks a WhatsApp id for logs: "447700900123" -> "44770…123". */
export function maskWaId(waId: string): string {
  return waId.length <= 6 ? "***" : `${waId.slice(0, 5)}…${waId.slice(-3)}`;
}
