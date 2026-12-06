import type { Business } from "./business.ts";
import type { Alert } from "./desk.ts";

/**
 * Tells the team the moment something needs a person (a handoff, a guest writing into a conversation a
 * person has, a voice note), so a gas smell doesn't wait for someone to open the console. Posts {"text": ...} to ALERT_WEBHOOK_URL, the shape Slack and most chat tools
 * accept for incoming webhooks. Failures are logged, never thrown: an alert must not break a run.
 */
export function alertWebhook(
  url: string,
  biz: Business,
  fetchImpl: typeof fetch = fetch,
): (alert: Alert) => void {
  return (a) => {
    const conv = a.conversation;
    const channel = biz.config.channels[conv.channel]?.label ?? conv.channel;
    const text = `${a.urgency === "urgent" ? "URGENT · " : ""}${conv.guest} (${channel}) · ${a.title}\n${a.text}`;
    fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    })
      .then((res) => {
        if (!res.ok) console.error(`Alert webhook answered HTTP ${res.status} for ${conv.id}.`);
      })
      .catch((error: unknown) =>
        console.error(
          `Alert webhook failed for ${conv.id}: ${error instanceof Error ? error.message : error}`,
        ),
      );
  };
}
