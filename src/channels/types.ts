import type { ChannelId } from "../business.ts";
import type { Conversation } from "../inbox.ts";

/** A guest message after the channel adapter has checked and normalized it. */
export interface Inbound {
  channel: ChannelId;
  /** The channel's own id: a WhatsApp wamid, or the channel manager's message id. Used to drop repeats. */
  channel_message_id: string;
  /** WhatsApp: the sender's wa_id (digits). Booking sites: the channel manager's booking id. */
  from: string;
  name: string | null;
  at: Date;
  text: string;
}

/** Sends an approved reply on the conversation's own channel. */
export interface Sender {
  send(
    conversation: Conversation,
    text: string,
    at: Date,
  ): Promise<{ channel_message_id: string; status: string }>;
}
