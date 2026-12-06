import { z } from "zod";
import type { ChannelId } from "../business.ts";
import type { Conversation } from "../inbox.ts";
import type { Inbound, Sender } from "./types.ts";

/**
 * Booking-site messages (Airbnb, Booking.com, Vrbo) through a channel manager. The shapes follow
 * Beds24's API V2 messages endpoints as its public wiki describes them (GET and POST
 * /bookings/messages; guest, host, internalNote and system messages). They have not been run against
 * a live Beds24 account, so the mapping lives in this one file: `toInbound` is the place to adjust
 * field names, or to point the adapter at Guesty or Hostaway instead.
 */

export const Beds24Message = z
  .object({
    id: z.number(),
    bookingId: z.number(),
    time: z.string(),
    source: z.enum(["guest", "host", "internalNote", "system"]),
    message: z.string(),
    read: z.boolean().optional(),
  })
  .passthrough();
export type Beds24Message = z.infer<typeof Beds24Message>;

export const Beds24Page = z.object({
  success: z.boolean(),
  data: z.array(Beds24Message),
  pages: z.object({ nextPageExists: z.boolean(), nextPageLink: z.string().nullable() }).partial().optional(),
});
export type Beds24Page = z.infer<typeof Beds24Page>;

/** What the adapter needs to know about a booking: which site it came from and the guest's name. */
export interface BookingLookup {
  (channelRef: string): { channel: ChannelId; guest: string } | undefined;
}

/**
 * Guest messages from one page, oldest first. Host messages (ours), internal notes and system
 * messages ("booking confirmed") are not for the assistant; messages already seen are dropped.
 */
export function toInbound(page: unknown, lookup: BookingLookup, seen: (id: string) => boolean): Inbound[] {
  const parsed = Beds24Page.parse(page);
  if (!parsed.success) throw new Error("Channel manager returned success: false.");
  return parsed.data
    .filter((m) => m.source === "guest")
    .map((m): Inbound | null => {
      const ref = String(m.bookingId);
      const booking = lookup(ref);
      if (!booking) return null;
      return {
        channel: booking.channel,
        channel_message_id: `cm-${m.id}`,
        from: ref,
        name: booking.guest,
        at: new Date(m.time),
        text: m.message,
      };
    })
    .filter((m): m is Inbound => m !== null && !seen(m.channel_message_id))
    .sort((a, b) => a.at.getTime() - b.at.getTime());
}

/** The body POST /bookings/messages takes: a list of {bookingId, message}. */
export function sendBody(bookingId: string, message: string) {
  return [{ bookingId: Number(bookingId), message }];
}

/**
 * Polls and posts through the channel manager. Only used when BEDS24_TOKEN is set; the sample and the
 * tests feed `toInbound` pages built from the same shape instead.
 */
export class Beds24Client implements Sender {
  private readonly opts: { token: string; baseUrl?: string; fetch?: typeof fetch };

  constructor(opts: { token: string; baseUrl?: string; fetch?: typeof fetch }) {
    this.opts = opts;
  }

  private url(path: string) {
    return `${this.opts.baseUrl ?? "https://beds24.com/api/v2"}${path}`;
  }

  /** Messages from the last `maxAgeDays` days, every page. */
  async poll(maxAgeDays = 1): Promise<Beds24Page> {
    const data: Beds24Message[] = [];
    let next: string | null = this.url(`/bookings/messages?maxAge=${maxAgeDays}`);
    while (next) {
      const res = await (this.opts.fetch ?? fetch)(next, { headers: { token: this.opts.token } });
      if (!res.ok) throw new Error(`Channel manager poll failed: HTTP ${res.status}`);
      const page = Beds24Page.parse(await res.json());
      data.push(...page.data);
      next = page.pages?.nextPageExists ? (page.pages.nextPageLink ?? null) : null;
    }
    return { success: true, data };
  }

  async send(
    conversation: Conversation,
    text: string,
  ): Promise<{ channel_message_id: string; status: string }> {
    const res = await (this.opts.fetch ?? fetch)(this.url("/bookings/messages"), {
      method: "POST",
      headers: { token: this.opts.token, "content-type": "application/json" },
      body: JSON.stringify(sendBody(conversation.handle, text)),
    });
    if (!res.ok) throw new Error(`Channel manager send failed: HTTP ${res.status}`);
    return { channel_message_id: `cm-out-${conversation.handle}-${Date.now()}`, status: "sent" };
  }
}
