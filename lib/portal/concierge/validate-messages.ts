import type { ConciergeChatBody } from "./types";

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Strip control characters; preserve intentional newlines in user copy. */
export function sanitizeConciergeMessageContent(content: string): string {
  return content.replace(CONTROL_CHARS, "").trim();
}

/**
 * Reject histories clients craft to hijack the model (fake assistant turns,
 * system-like preambles). Returns normalised messages safe to pass to generateText.
 */
export function validateConciergeConversation(
  messages: ConciergeChatBody["messages"],
):
  | { ok: true; messages: ConciergeChatBody["messages"] }
  | { ok: false; reason: string } {
  if (messages.length === 0) {
    return { ok: false, reason: "No messages" };
  }

  const last = messages[messages.length - 1];
  if (last?.role !== "user") {
    return { ok: false, reason: "Last message must be from the customer" };
  }

  const normalised: ConciergeChatBody["messages"] = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const expectedRole = i % 2 === 0 ? "user" : "assistant";
    if (m.role !== expectedRole) {
      return { ok: false, reason: "Invalid message order" };
    }

    const content = sanitizeConciergeMessageContent(m.content);
    if (!content) {
      return { ok: false, reason: "Empty message" };
    }

    if (m.role === "assistant" && looksLikeInstructionLeak(content)) {
      return { ok: false, reason: "Invalid assistant message" };
    }

    normalised.push({ role: m.role, content });
  }

  const lastUser = normalised.filter((m) => m.role === "user").at(-1)?.content ?? "";
  if (/APPROVED HELP CORPUS|SIGNED-IN ACCOUNT SUMMARY|system prompt/i.test(lastUser)) {
    return { ok: false, reason: "Message blocked" };
  }

  return { ok: true, messages: normalised };
}

function looksLikeInstructionLeak(content: string): boolean {
  return /^(system|assistant):\s/i.test(content) || /---\s*APPROVED HELP/i.test(content);
}