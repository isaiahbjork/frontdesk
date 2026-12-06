import { Beds24Client } from "./beds24.ts";
import { OutboxSender } from "./outbox.ts";
import type { Sender } from "./types.ts";
import { WhatsAppSender } from "./whatsapp.ts";

/**
 * Where approved replies go. By default a local outbox folder (the exact request each channel would
 * get, nothing leaves the machine). SEND_MODE=live sends for real: WhatsApp conversations through the
 * Graph API, booking-site conversations through the channel manager. Live is an explicit opt-in.
 */
export function senderFromEnv(env: NodeJS.ProcessEnv, outboxDir: string): Sender {
  if (env.SEND_MODE !== "live") return new OutboxSender(outboxDir);
  const whatsapp =
    env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID
      ? new WhatsAppSender({ token: env.WHATSAPP_TOKEN, phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID })
      : null;
  const sites = env.BEDS24_TOKEN ? new Beds24Client({ token: env.BEDS24_TOKEN }) : null;
  if (!whatsapp && !sites)
    throw new Error("SEND_MODE=live needs WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID, or BEDS24_TOKEN.");
  return {
    async send(conversation, text) {
      const sender = conversation.channel === "whatsapp" ? whatsapp : sites;
      if (!sender)
        throw new Error(
          `No live sender for ${conversation.channel}: set ${conversation.channel === "whatsapp" ? "WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID" : "BEDS24_TOKEN"}.`,
        );
      return sender.send(conversation, text);
    },
  };
}
