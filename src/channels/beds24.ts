import { z } from "zod";
import type { Booking, ChannelId } from "../business.ts";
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

const SendResult = z.array(
  z
    .object({
      success: z.boolean().optional(),
      id: z.union([z.number(), z.string()]).optional(),
      new: z
        .object({ id: z.union([z.number(), z.string()]) })
        .partial()
        .optional(),
      errors: z.unknown().optional(),
    })
    .passthrough(),
);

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

// ---------------------------------------------------------------- bookings (keeps availability current)
export const Beds24Booking = z
  .object({
    id: z.number(),
    roomId: z.number(),
    status: z.string(),
    arrival: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    departure: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    numAdult: z.number().optional(),
    numChild: z.number().optional(),
    firstName: z.string().optional(),
    lastName: z.string().optional(),
    mobile: z.string().optional(),
    phone: z.string().optional(),
    referer: z.string().optional(),
  })
  .passthrough();
export const BookingsPage = z.object({
  success: z.boolean(),
  data: z.array(Beds24Booking),
  pages: z.object({ nextPageExists: z.boolean(), nextPageLink: z.string().nullable() }).partial().optional(),
});

/**
 * Channel-manager bookings in the inbox's shape, so a booking made on Airbnb an hour ago blocks the
 * dates for the next quote and makes a waiting quote stale. `rooms` maps the channel manager's room id
 * to a house (room_id in business.yaml); bookings for other rooms are left out. The booking site comes
 * from `referer`; anything that doesn't name one counts as a direct booking.
 */
export function toBookings(page: unknown, rooms: Map<number, string>): Booking[] {
  const parsed = BookingsPage.parse(page);
  return parsed.data.flatMap((b): Booking[] => {
    const property = rooms.get(b.roomId);
    if (!property) return [];
    const site = (b.referer ?? "").toLowerCase();
    const channel: ChannelId = site.includes("airbnb")
      ? "airbnb"
      : site.includes("booking")
        ? "booking"
        : site.includes("vrbo") || site.includes("homeaway")
          ? "vrbo"
          : "whatsapp";
    const status = /cancel|black/.test(b.status)
      ? "cancelled"
      : /request|inquiry/.test(b.status)
        ? "inquiry"
        : "confirmed";
    return [
      {
        id: `CM-${b.id}`,
        property,
        check_in: b.arrival,
        check_out: b.departure,
        status,
        channel,
        channel_ref: String(b.id),
        guest: [b.firstName, b.lastName].filter(Boolean).join(" ") || `Booking ${b.id}`,
        phone: b.mobile || b.phone || "",
        guests: (b.numAdult ?? 0) + (b.numChild ?? 0),
        pets: 0,
      },
    ];
  });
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

  /**
   * Bookings, every page. `{ modifiedSince }` for the ones changed since the last poll (new, modified,
   * cancelled); `{ departingFrom }` for every stay that hasn't ended, to load the calendar at startup.
   */
  async pollBookings(
    filter: { modifiedSince: Date } | { departingFrom: string },
  ): Promise<z.infer<typeof BookingsPage>> {
    const query =
      "modifiedSince" in filter
        ? `modifiedFrom=${encodeURIComponent(filter.modifiedSince.toISOString())}`
        : `departureFrom=${filter.departingFrom}`;
    const data: Array<z.infer<typeof Beds24Booking>> = [];
    let next: string | null = this.url(`/bookings?${query}`);
    while (next) {
      const res = await (this.opts.fetch ?? fetch)(next, { headers: { token: this.opts.token } });
      if (!res.ok) throw new Error(`Channel manager bookings poll failed: HTTP ${res.status}`);
      const page = BookingsPage.parse(await res.json());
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
    // The API answers per item; a 200 can still carry a failed item.
    const items = SendResult.safeParse(await res.json().catch(() => null));
    const item = items.success ? items.data[0] : undefined;
    if (item?.success === false)
      throw new Error(
        `Channel manager refused the message: ${JSON.stringify(item.errors ?? item).slice(0, 200)}`,
      );
    const id = item?.new?.id ?? item?.id;
    return {
      channel_message_id: id !== undefined ? `cm-${id}` : `cm-out-${conversation.handle}-${Date.now()}`,
      status: "sent",
    };
  }
}
