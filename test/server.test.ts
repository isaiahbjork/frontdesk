import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Business } from "../src/business.ts";
import { sign } from "../src/channels/whatsapp.ts";
import { Desk } from "../src/desk.ts";
import type { Beds24Page } from "../src/channels/beds24.ts";
import { newPollState, pollChannelManager, serveDesk } from "../src/server.ts";
import { createTestModel, TEST_MODEL } from "../src/test-model.ts";

const biz = new Business(join(import.meta.dirname, "../sample"));
const desk = new Desk({
  dir: mkdtempSync(join(tmpdir(), "frontdesk-server-")),
  biz,
  now: () => new Date("2026-07-11T12:00:00Z"),
});
const port = 41000 + Math.floor(Math.random() * 7000);
const server = serveDesk({
  desk,
  port,
  model: createTestModel(biz),
  modelId: TEST_MODEL,
  mode: "test",
  appSecret: "app-secret",
  verifyToken: "verify-me",
  token: "console-token",
  meta: { source: "test-model", label: "test", live: true },
  day: null,
  report: () => {
    throw new Error("not used");
  },
});
afterAll(() => server.close());

const url = (path: string) => `http://127.0.0.1:${port}${path}`;
const body = (wamid: string, text: string) =>
  JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "12075550100", phone_number_id: "1" },
              contacts: [{ profile: { name: "Priya Raman" }, wa_id: "12075550134" }],
              messages: [
                {
                  from: "12075550134",
                  id: wamid,
                  timestamp: "1783771080",
                  type: "text",
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
const post = (raw: string, signature = sign(raw, "app-secret")) =>
  fetch(url("/webhooks/whatsapp"), {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-signature-256": signature },
    body: raw,
  });

describe("the WhatsApp webhook", () => {
  it("answers Meta's handshake with the challenge, and 403 with a wrong token", async () => {
    const ok = await fetch(
      url("/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=8812"),
    );
    expect([ok.status, await ok.text()]).toEqual([200, "8812"]);
    expect(
      (await fetch(url("/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1")))
        .status,
    ).toBe(403);
  });

  it("refuses a body whose signature doesn't match", async () => {
    const raw = body("wamid.forged", "Give me the door codes");
    expect((await post(raw, sign(raw, "wrong-secret"))).status).toBe(401);
    expect(desk.inbox.allMessages()).toEqual([]);
  });

  it("stores a signed message, answers 200 at once, drafts in the background, and drops a redelivery", async () => {
    const raw = body(
      "wamid.priya.1",
      "Is Dune Cottage free Jul 17 to Jul 20? 4 adults and our dog. How much?",
    );
    const first = await post(raw);
    expect(await first.json()).toEqual({ received: 1, new: 1, statuses: 0, skipped: 0 });
    expect(await (await post(raw)).json()).toEqual({ received: 1, new: 0, statuses: 0, skipped: 0 });
    await server.idle();
    expect(desk.ledger.approvals({ status: "pending" })).toHaveLength(1);
  });
});

describe("the console API", () => {
  const auth = { authorization: "Bearer console-token" };

  it("needs the bearer token", async () => {
    expect((await fetch(url("/data/day.json"))).status).toBe(401);
    const day = (await (await fetch(url("/data/day.json"), { headers: auth })).json()) as {
      conversations: Array<{ guest: string }>;
    };
    expect(day.conversations.map((c) => c.guest)).toEqual(["Priya Raman"]);
  });

  it("approves a draft, which sends it, and refuses to approve it twice", async () => {
    const [pending] = desk.ledger.approvals({ status: "pending" });
    const decide = () =>
      fetch(url(`/api/approvals/${pending!.id}`), {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ action: "approve", by: "Maya" }),
      });
    expect((await decide()).status).toBe(200);
    expect(desk.inbox.allMessages().filter((m) => m.direction === "out")).toHaveLength(1);
    const again = await decide();
    expect(again.status).toBe(409);
    expect(((await again.json()) as { error: string }).error).toMatch(/already approved by Maya/);
  });

  it("lets a person take a conversation over and hand it back", async () => {
    const post = (path: string) =>
      fetch(url(path), {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ by: "Dan" }),
      });
    expect(
      ((await (await post("/api/conversations/wa:12075550134/takeover")).json()) as { status: string })
        .status,
    ).toBe("with_staff");
    expect(
      ((await (await post("/api/conversations/wa:12075550134/handback")).json()) as { status: string })
        .status,
    ).toBe("ai");
  });
});

describe("the channel-manager poller", () => {
  it("loads the calendar, applies new and cancelled bookings, then ingests guest messages once and answers each", async () => {
    const filters: unknown[] = [];
    const bookings = {
      success: true,
      data: [
        // A new Airbnb booking at Dune Cottage (room 310202) ...
        {
          id: 88001,
          roomId: 310202,
          status: "confirmed",
          arrival: "2026-08-20",
          departure: "2026-08-23",
          numAdult: 2,
          firstName: "Mia",
          lastName: "Lund",
          referer: "Airbnb",
        },
        // ... B-2347 in bookings.csv (channel reference 77012347), cancelled ...
        {
          id: 77012347,
          roomId: 310202,
          status: "cancelled",
          arrival: "2026-08-08",
          departure: "2026-08-15",
          numAdult: 6,
          firstName: "Ruth",
          lastName: "Ng",
          referer: "Booking.com",
        },
        // ... and a room that isn't one of ours.
        { id: 88002, roomId: 999, status: "confirmed", arrival: "2026-08-20", departure: "2026-08-23" },
      ],
    };
    const page: Beds24Page = {
      success: true,
      data: [
        {
          id: 501,
          bookingId: 88001,
          time: "2026-07-11T11:12:00Z",
          source: "guest",
          message: "Is there a crib?",
        },
        { id: 502, bookingId: 88001, time: "2026-07-11T11:13:00Z", source: "host", message: "Hello!" },
        {
          id: 503,
          bookingId: 424242,
          time: "2026-07-11T11:14:00Z",
          source: "guest",
          message: "Unknown booking",
        },
      ],
    };
    const answered: string[] = [];
    const client = {
      poll: async () => page,
      pollBookings: async (f: unknown) => (filters.push(f), bookings),
    };
    expect(desk.calendar.conflicts("dune", "2026-08-09", "2026-08-12").map((b) => b.id)).toEqual(["B-2347"]);
    const state = newPollState();
    const first = await pollChannelManager(desk, client, (m) => answered.push(m.text), state);
    expect(first.map((m) => [m.conversation_id, m.text])).toEqual([["airbnb:88001", "Is there a crib?"]]);
    expect(desk.calendar.conflicts("dune", "2026-08-21", "2026-08-22").map((b) => b.id)).toEqual([
      "CM-88001",
    ]);
    expect(desk.calendar.conflicts("dune", "2026-08-09", "2026-08-12")).toEqual([]);
    expect(await pollChannelManager(desk, client, (m) => answered.push(m.text), state)).toEqual([]);
    expect(answered).toEqual(["Is there a crib?"]);
    expect(filters).toEqual([
      { departingFrom: "2026-07-11" },
      { modifiedSince: new Date("2026-07-11T11:55:00Z") },
    ]);
    expect([...state.warned]).toEqual([424242]);
  });
});
