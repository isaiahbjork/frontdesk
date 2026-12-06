import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Conversation } from "../inbox.ts";
import { stableId } from "../inbox.ts";
import { sendBody } from "./beds24.ts";
import type { Sender } from "./types.ts";
import { textPayload } from "./whatsapp.ts";

/**
 * The default sender: writes the exact request each channel would receive (the Graph API body for
 * WhatsApp, the POST body for the channel manager) to a folder, one JSON file per message. Nothing
 * leaves the machine. Ids are derived from the content and time, so replays produce the same ones.
 */
export class OutboxSender implements Sender {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async send(conversation: Conversation, text: string, at: Date) {
    const id = stableId(
      conversation.channel === "whatsapp" ? "wamid.out" : "cm-out",
      conversation.id,
      text,
      at.toISOString(),
    );
    const request =
      conversation.channel === "whatsapp"
        ? { endpoint: "POST /{phone-number-id}/messages", body: textPayload(conversation.handle, text) }
        : { endpoint: "POST /bookings/messages", body: sendBody(conversation.handle, text) };
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(
      join(this.dir, `${id}.json`),
      `${JSON.stringify({ id, conversation: conversation.id, channel: conversation.channel, at: at.toISOString(), ...request }, null, 2)}\n`,
    );
    return { channel_message_id: id, status: "sent" };
  }
}
