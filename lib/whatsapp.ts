import { prisma } from "@/lib/prisma";
import { logError, logEvent, maskWaId } from "@/lib/log";

/**
 * Meta WhatsApp Cloud API client (docs/ASSISTANT.md §3). Free-form text and reply buttons
 * only work inside the 24-hour customer-service window that opens when a parent messages
 * the bot; anything proactive outside it must be a pre-approved template -- see
 * `sendReminder`, which picks between the two.
 */

const GRAPH_VERSION = process.env.WA_GRAPH_VERSION || "v23.0";
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type InboundMessage = {
  id: string;
  from: string;
  timestamp: number;
  /** Free text, or the title of a tapped reply button. */
  text: string | null;
  /** Reply-button id (e.g. "confirm:<uuid>") when the parent tapped a button. */
  buttonId: string | null;
  type: string;
  raw: unknown;
};

type WebhookMessage = {
  from?: string;
  id?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  interactive?: { type?: string; button_reply?: { id?: string; title?: string } };
  button?: { payload?: string; text?: string };
};

type WebhookPayload = {
  entry?: { changes?: { field?: string; value?: { messages?: WebhookMessage[] } }[] }[];
};

/** Extracts the inbound user messages from a webhook body, ignoring status callbacks
 * (sent/delivered/read), which arrive on the same endpoint. */
export function parseInboundMessages(payload: unknown): InboundMessage[] {
  const out: InboundMessage[] = [];
  for (const entry of (payload as WebhookPayload)?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;
      for (const m of change.value?.messages ?? []) {
        if (!m.id || !m.from) continue;
        let text: string | null = null;
        let buttonId: string | null = null;
        if (m.type === "text") text = m.text?.body ?? null;
        if (m.type === "interactive" && m.interactive?.type === "button_reply") {
          buttonId = m.interactive.button_reply?.id ?? null;
          text = m.interactive.button_reply?.title ?? null;
        }
        if (m.type === "button") {
          buttonId = m.button?.payload ?? null;
          text = m.button?.text ?? null;
        }
        out.push({
          id: m.id,
          from: m.from,
          timestamp: Number(m.timestamp ?? 0) * 1000,
          text,
          buttonId,
          type: m.type ?? "unknown",
          raw: m,
        });
      }
    }
  }
  return out;
}

function isConfigured(): boolean {
  return !!process.env.WA_PHONE_NUMBER_ID && !!process.env.WA_TOKEN;
}

async function postMessage(to: string, payload: Record<string, unknown>, logBody: string): Promise<string | null> {
  if (!isConfigured()) {
    logEvent("wa.send.skipped_unconfigured", { to: maskWaId(to) });
    return null;
  }
  const res = await fetch(
    `https://graph.facebook.com/${GRAPH_VERSION}/${process.env.WA_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.WA_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messaging_product: "whatsapp", recipient_type: "individual", to, ...payload }),
    }
  );
  const json = (await res.json().catch(() => ({}))) as {
    messages?: { id: string }[];
    error?: { code?: number; message?: string };
  };
  if (!res.ok) {
    // Meta's error message never contains the message body, so it's safe to log.
    throw new Error(`WhatsApp send failed (${res.status}, code ${json.error?.code ?? "?"}): ${json.error?.message ?? ""}`);
  }
  const id = json.messages?.[0]?.id ?? null;
  if (id) {
    await prisma.waMessage
      .create({ data: { id, waId: to, direction: "out", body: logBody, raw: payload as object } })
      .catch((error) => logError("wa.out.log_failed", error));
  }
  logEvent("wa.send.ok", { to: maskWaId(to), type: String(payload.type) });
  return id;
}

export function sendText(to: string, body: string): Promise<string | null> {
  return postMessage(to, { type: "text", text: { body: body.slice(0, 4096), preview_url: false } }, body);
}

/** Up to three quick-reply buttons (titles max 20 chars). Only valid inside the 24h window,
 * which is always open here because buttons are only ever sent in reply to the parent. */
export function sendButtons(
  to: string,
  body: string,
  buttons: { id: string; title: string }[]
): Promise<string | null> {
  return postMessage(
    to,
    {
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: body.slice(0, 1024) },
        action: {
          buttons: buttons.slice(0, 3).map((b) => ({
            type: "reply",
            reply: { id: b.id, title: b.title.slice(0, 20) },
          })),
        },
      },
    },
    body
  );
}

/** Template variables can't contain newlines/tabs or 4+ consecutive spaces (Meta rejects
 * them), so multi-line digests are flattened. */
export function toTemplateParam(text: string): string {
  return text
    .replace(/\s*\n+\s*/g, " | ")
    .replace(/\t/g, " ")
    .replace(/ {4,}/g, "   ")
    .slice(0, 1000);
}

export function sendTemplate(to: string, name: string, params: string[]): Promise<string | null> {
  return postMessage(
    to,
    {
      type: "template",
      template: {
        name,
        language: { code: process.env.WA_TEMPLATE_LANG || "en_GB" },
        components: [
          {
            type: "body",
            parameters: params.map((p) => ({ type: "text", text: toTemplateParam(p) || "-" })),
          },
        ],
      },
    },
    `[template ${name}] ${params.join(" / ")}`
  );
}

/** True when the parent has messaged the bot in the last 24h, i.e. free-form is allowed. */
export async function isInServiceWindow(waId: string): Promise<boolean> {
  const last = await prisma.waMessage.findFirst({
    where: { waId, direction: "in" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  // Small margin so a send that takes a moment doesn't land just outside the window.
  return !!last && Date.now() - last.createdAt.getTime() < SERVICE_WINDOW_MS - 5 * 60 * 1000;
}

/**
 * Proactive reminder delivery: free-form text inside the 24h window (nicer formatting),
 * otherwise the approved template with the same content flattened into its variables.
 */
export async function sendReminder(
  to: string,
  freeText: string,
  template: { name: string; params: string[] }
): Promise<void> {
  if (await isInServiceWindow(to)) {
    await sendText(to, freeText);
  } else {
    await sendTemplate(to, template.name, template.params);
  }
}
