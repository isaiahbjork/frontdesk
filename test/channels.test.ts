import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Beds24Client, sendBody, toBookings, toInbound } from "../src/channels/beds24.ts";
import { OutboxSender } from "../src/channels/outbox.ts";
import { senderFromEnv } from "../src/channels/send.ts";
import {
  parseWebhook,
  sign,
  verifyChallenge,
  verifySignature,
  WhatsAppSender,
  windowClosesAt,
} from "../src/channels/whatsapp.ts";
import type { Conversation } from "../src/inbox.ts";

/** A webhook body in the shape of Meta's documented examples (not captured from a live number). */
function webhook(messages: unknown[], statuses: unknown[] = []) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "102290129340398",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "12075550100", phone_number_id: "106540352242922" },
              contacts: [{ profile: { name: "Priya Raman" }, wa_id: "12075550134" }],
              messages,
              statuses,
            },
          },
        ],
      },
    ],
  };
}

const conv = (channel: Conversation["channel"], handle: string): Conversation => ({
  id: `${channel}:${handle}`,
  channel,
  guest: "Priya Raman",
  handle,
  booking_id: null,
  status: "ai",
  status_reason: null,
  status_at: null,
});

describe("WhatsApp webhook", () => {
  it("answers Meta's subscription handshake only with the right verify token", () => {
    const q = { "hub.mode": "subscribe", "hub.verify_token": "s3cret", "hub.challenge": "1158201444" };
    expect(verifyChallenge(q, "s3cret")).toBe("1158201444");
    expect(verifyChallenge(q, "other")).toBeNull();
    expect(verifyChallenge({ ...q, "hub.mode": "unsubscribe" }, "s3cret")).toBeNull();
  });

  it("checks X-Hub-Signature-256 over the exact bytes received", () => {
    const body = JSON.stringify(webhook([]));
    const header = sign(body, "app-secret");
    expect(header).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifySignature(body, header, "app-secret")).toBe(true);
    expect(verifySignature(body.replace("Priya", "Pria"), header, "app-secret")).toBe(false);
    expect(verifySignature(body, header, "another-secret")).toBe(false);
    expect(verifySignature(body, undefined, "app-secret")).toBe(false);
    expect(verifySignature(body, "sha256=00", "app-secret")).toBe(false);
  });

  it("turns text, captions and button replies into guest messages, and skips reactions", () => {
    const parsed = parseWebhook(
      webhook([
        {
          from: "12075550134",
          id: "wamid.A",
          timestamp: "1783771080",
          type: "text",
          text: { body: "Is Dune free?" },
        },
        {
          from: "12075550134",
          id: "wamid.B",
          timestamp: "1783771090",
          type: "image",
          image: { id: "m1", caption: "the stove" },
        },
        {
          from: "12075550134",
          id: "wamid.C",
          timestamp: "1783771100",
          type: "reaction",
          reaction: { message_id: "wamid.X", emoji: "👍" },
        },
        {
          from: "12075550134",
          id: "wamid.D",
          timestamp: "1783771110",
          type: "button",
          button: { text: "Yes, book it" },
        },
        {
          from: "12075550134",
          id: "wamid.E",
          timestamp: "1783771120",
          type: "audio",
          audio: { id: "m2", mime_type: "audio/ogg" },
        },
      ]),
    );
    expect(parsed.messages.map((m) => [m.channel_message_id, m.text, m.name])).toEqual([
      ["wamid.A", "Is Dune free?", "Priya Raman"],
      ["wamid.B", "[photo] the stove", "Priya Raman"],
      ["wamid.D", "Yes, book it", "Priya Raman"],
      ["wamid.E", "[voice message]", "Priya Raman"],
    ]);
    expect(parsed.messages[0]!.at.toISOString()).toBe("2026-07-11T11:58:00.000Z");
    expect(parsed.skipped).toEqual([{ id: "wamid.C", type: "reaction", reason: "reaction" }]);
  });

  it("reads delivery receipts, with Meta's error code when a send failed", () => {
    const parsed = parseWebhook(
      webhook(
        [],
        [
          { id: "wamid.out1", status: "read", timestamp: "1783771200", recipient_id: "12075550134" },
          {
            id: "wamid.out2",
            status: "failed",
            timestamp: "1783771200",
            recipient_id: "12075550134",
            errors: [{ code: 131047, title: "Re-engagement message" }],
          },
        ],
      ),
    );
    expect(parsed.statuses.map((s) => [s.channel_message_id, s.status, s.error])).toEqual([
      ["wamid.out1", "read", undefined],
      ["wamid.out2", "failed", "131047 Re-engagement message"],
    ]);
  });

  it("acknowledges other webhook fields without acting on them", () => {
    const parsed = parseWebhook({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "1",
          changes: [
            {
              field: "message_template_status_update",
              value: {
                event: "APPROVED",
                message_template_id: 12345678,
                message_template_name: "booking_reminder",
              },
            },
          ],
        },
      ],
    });
    expect(parsed).toEqual({
      messages: [],
      statuses: [],
      skipped: [],
      ignored: ["message_template_status_update"],
    });
  });

  it("refuses a body that isn't a WhatsApp webhook", () => {
    expect(() => parseWebhook({ object: "page", entry: [] })).toThrow();
  });

  it("keeps the free-form reply window at 24 hours from the guest's last message", () => {
    expect(windowClosesAt(new Date("2026-07-11T12:00:00Z")).toISOString()).toBe("2026-07-12T12:00:00.000Z");
  });

  it("sends through the Graph API and explains a closed window", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const ok = new WhatsAppSender({
      token: "t",
      phoneNumberId: "106540352242922",
      fetch: async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init!.body)) });
        return new Response(
          JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: "wamid.sent" }] }),
        );
      },
    });
    expect(await ok.send(conv("whatsapp", "12075550134"), "Hi Priya")).toEqual({
      channel_message_id: "wamid.sent",
      status: "sent",
    });
    expect(calls[0]).toEqual({
      url: "https://graph.facebook.com/v23.0/106540352242922/messages",
      body: {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: "12075550134",
        type: "text",
        text: { preview_url: false, body: "Hi Priya" },
      },
    });

    const closed = new WhatsAppSender({
      token: "t",
      phoneNumberId: "1",
      fetch: async () =>
        new Response(JSON.stringify({ error: { code: 131047, message: "Re-engagement message" } }), {
          status: 400,
        }),
    });
    await expect(closed.send(conv("whatsapp", "12075550134"), "late")).rejects.toThrow(
      "WhatsApp send failed (400, code 131047)",
    );
  });
});

describe("channel manager (Beds24-shaped messages)", () => {
  const lookup = (ref: string) =>
    ({
      "77012295": { channel: "airbnb" as const, guest: "Lena Ortiz" },
      "77014401": { channel: "booking" as const, guest: "Henrik Dahl" },
    })[ref];

  it("keeps guest messages only, maps the booking to its site, drops ones already seen, oldest first", () => {
    const page = {
      success: true,
      data: [
        {
          id: 3,
          bookingId: 77012295,
          time: "2026-07-11T12:05:00Z",
          source: "guest",
          message: "Can we get something back?",
        },
        { id: 2, bookingId: 77012295, time: "2026-07-11T11:00:00Z", source: "host", message: "Welcome!" },
        { id: 1, bookingId: 77014401, time: "2026-07-11T11:12:00Z", source: "guest", message: "Guten Tag!" },
        {
          id: 4,
          bookingId: 77012295,
          time: "2026-07-11T12:06:00Z",
          source: "system",
          message: "Booking modified",
        },
        {
          id: 5,
          bookingId: 99999999,
          time: "2026-07-11T12:07:00Z",
          source: "guest",
          message: "Unknown booking",
        },
        { id: 6, bookingId: 77014401, time: "2026-07-11T10:00:00Z", source: "guest", message: "seen before" },
      ],
    };
    const inbound = toInbound(page, lookup, (id) => id === "cm-6");
    expect(inbound.map((m) => [m.channel, m.from, m.name, m.text])).toEqual([
      ["booking", "77014401", "Henrik Dahl", "Guten Tag!"],
      ["airbnb", "77012295", "Lena Ortiz", "Can we get something back?"],
    ]);
  });

  it("posts replies as a list of {bookingId, message}, and follows pages when polling", async () => {
    expect(sendBody("77012295", "Hi Lena")).toEqual([{ bookingId: 77012295, message: "Hi Lena" }]);
    const urls: string[] = [];
    const client = new Beds24Client({
      token: "t",
      fetch: async (url) => {
        urls.push(String(url));
        const first = urls.length === 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: [
              {
                id: urls.length,
                bookingId: 77012295,
                time: "2026-07-11T12:00:00Z",
                source: "guest",
                message: `page ${urls.length}`,
              },
            ],
            pages: {
              nextPageExists: first,
              nextPageLink: first ? "https://beds24.com/api/v2/bookings/messages?page=2" : null,
            },
          }),
        );
      },
    });
    const all = await client.poll(1);
    expect(all.data.map((m) => m.message)).toEqual(["page 1", "page 2"]);
    expect(urls).toEqual([
      "https://beds24.com/api/v2/bookings/messages?maxAge=1",
      "https://beds24.com/api/v2/bookings/messages?page=2",
    ]);
  });
});

describe("channel-manager bookings", () => {
  it("maps rooms to houses and referers to booking sites, and reads cancellations", () => {
    const rooms = new Map([[310202, "dune"]]);
    const out = toBookings(
      {
        success: true,
        data: [
          {
            id: 1,
            roomId: 310202,
            status: "confirmed",
            arrival: "2026-08-20",
            departure: "2026-08-23",
            numAdult: 2,
            numChild: 1,
            firstName: "Mia",
            lastName: "Lund",
            referer: "Booking.com",
          },
          {
            id: 2,
            roomId: 310202,
            status: "cancelled",
            arrival: "2026-09-01",
            departure: "2026-09-04",
            referer: "Airbnb",
          },
          { id: 3, roomId: 777, status: "confirmed", arrival: "2026-09-01", departure: "2026-09-04" },
        ],
      },
      rooms,
    );
    expect(out.map((b) => [b.id, b.property, b.channel, b.status, b.guest, b.guests])).toEqual([
      ["CM-1", "dune", "booking", "confirmed", "Mia Lund", 3],
      ["CM-2", "dune", "airbnb", "cancelled", "Booking 2", 0],
    ]);
  });

  it("refuses a reply the channel manager rejects, even with HTTP 200", async () => {
    const client = new Beds24Client({
      token: "t",
      fetch: async () =>
        new Response(
          JSON.stringify([{ success: false, errors: [{ field: "bookingId", message: "not found" }] }]),
        ),
    });
    await expect(client.send(conv("airbnb", "77012295"), "Hi")).rejects.toThrow(/refused the message/);
  });
});

describe("the local outbox", () => {
  it("writes the exact request each channel would receive, one file per message, with stable ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "frontdesk-outbox-"));
    const sender = new OutboxSender(dir);
    const at = new Date("2026-07-11T12:02:00Z");
    const a = await sender.send(conv("whatsapp", "12075550134"), "Hi Priya", at);
    const b = await sender.send(conv("airbnb", "77012295"), "Hi Lena", at);
    expect(a.channel_message_id).toBe(
      (await sender.send(conv("whatsapp", "12075550134"), "Hi Priya", at)).channel_message_id,
    );
    const files = readdirSync(dir).sort();
    expect(files).toHaveLength(2);
    const wa = JSON.parse(readFileSync(join(dir, `${a.channel_message_id}.json`), "utf8"));
    expect(wa).toMatchObject({
      endpoint: "POST /{phone-number-id}/messages",
      body: { to: "12075550134", text: { body: "Hi Priya" } },
    });
    const cm = JSON.parse(readFileSync(join(dir, `${b.channel_message_id}.json`), "utf8"));
    expect(cm).toMatchObject({
      endpoint: "POST /bookings/messages",
      body: [{ bookingId: 77012295, message: "Hi Lena" }],
    });
  });
});

describe("choosing where approved replies go", () => {
  it("writes to the local outbox unless SEND_MODE=live, and says what live mode is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "frontdesk-send-"));
    expect(senderFromEnv({}, dir)).toBeInstanceOf(OutboxSender);
    expect(() => senderFromEnv({ SEND_MODE: "live" }, dir)).toThrow(/needs WHATSAPP_TOKEN/);
    const waOnly = senderFromEnv(
      { SEND_MODE: "live", WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "1" },
      dir,
    );
    await expect(waOnly.send(conv("airbnb", "77012295"), "Hi", new Date())).rejects.toThrow(
      "No live sender for airbnb: set BEDS24_TOKEN.",
    );
  });
});
