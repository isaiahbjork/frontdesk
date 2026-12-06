import type { Business } from "./business.ts";
import type { Conversation, Handoff } from "./inbox.ts";

/**
 * Tells the team about a handoff the moment it happens, so a gas smell doesn't wait for someone to
 * open the console. Posts {"text": ...} to ALERT_WEBHOOK_URL, the shape Slack and most chat tools
 * accept for incoming webhooks. Failures are logged, never thrown: an alert must not break a run.
 */
export function alertWebhook(
  url: string,
  biz: Business,
  fetchImpl: typeof fetch = fetch,
): (handoff: Handoff, conversation: Conversation) => void {
  return (h, conv) => {
    const channel = biz.config.channels[conv.channel]?.label ?? conv.channel;
    const text = `${h.urgency === "urgent" ? "URGENT · " : ""}${conv.guest} (${channel}) · ${h.category}, ${h.urgency}\n${h.summary}`;
    fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    })
      .then((res) => {
        if (!res.ok) console.error(`Alert webhook answered HTTP ${res.status} for handoff ${h.id}.`);
      })
      .catch((error: unknown) =>
        console.error(
          `Alert webhook failed for handoff ${h.id}: ${error instanceof Error ? error.message : error}`,
        ),
      );
  };
}
