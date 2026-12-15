import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { parseInboundMessages, toTemplateParam } from "@/lib/whatsapp";
import { verifyMetaSignature } from "@/lib/secrets";

function payload(messages: unknown[]) {
  return { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messages } }] }] };
}

describe("parseInboundMessages", () => {
  it("extracts text messages", () => {
    const [m] = parseInboundMessages(
      payload([{ from: "447700900123", id: "wamid.1", timestamp: "1700000000", type: "text", text: { body: "hi" } }])
    );
    expect(m).toMatchObject({ id: "wamid.1", from: "447700900123", text: "hi", buttonId: null });
  });

  it("extracts reply-button taps", () => {
    const [m] = parseInboundMessages(
      payload([
        {
          from: "447700900123",
          id: "wamid.2",
          type: "interactive",
          interactive: { type: "button_reply", button_reply: { id: "confirm:abc", title: "Yes" } },
        },
      ])
    );
    expect(m).toMatchObject({ buttonId: "confirm:abc", text: "Yes" });
  });

  it("ignores status callbacks", () => {
    const body = { entry: [{ changes: [{ field: "messages", value: { statuses: [{ id: "x" }] } }] }] };
    expect(parseInboundMessages(body)).toEqual([]);
  });
});

describe("verifyMetaSignature", () => {
  const body = '{"a":1}';
  const sig = "sha256=" + createHmac("sha256", "s3cret").update(body).digest("hex");

  it("accepts a valid signature", () => expect(verifyMetaSignature(body, sig, "s3cret")).toBe(true));
  it("rejects a wrong secret", () => expect(verifyMetaSignature(body, sig, "other")).toBe(false));
  it("rejects a tampered body", () => expect(verifyMetaSignature('{"a":2}', sig, "s3cret")).toBe(false));
  it("rejects a missing header", () => expect(verifyMetaSignature(body, null, "s3cret")).toBe(false));
});

describe("toTemplateParam", () => {
  it("flattens newlines, which Meta rejects in template variables", () => {
    expect(toTemplateParam("Today:\n• 08:00 Swim\n• 16:00 Football")).toBe("Today: | • 08:00 Swim | • 16:00 Football");
  });
});
