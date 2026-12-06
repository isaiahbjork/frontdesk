import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { z } from "zod";
import { toBookings, toInbound, type Beds24Client } from "./channels/beds24.ts";
import { parseWebhook, verifyChallenge, verifySignature } from "./channels/whatsapp.ts";
import type { DayFile } from "./day.ts";
import type { Desk } from "./desk.ts";
import type { FrontdeskReport } from "./eval.ts";
import { consoleData, type ConsoleMeta } from "./export.ts";
import type { Model } from "./handrail/model.ts";
import { createApp } from "./handrail/server.ts";
import { recordTape } from "./handrail/tape.ts";
import type { Message } from "./inbox.ts";
import { localDate } from "./time.ts";

/**
 * The live server: handrail's console API (bearer token, localhost only) plus the WhatsApp webhook.
 *
 * The webhook is a separate Hono app because Meta, not the console, calls it: it answers on any Host
 * (a tunnel or a reverse proxy forwards it), it has no bearer token, and it trusts a request only when
 * X-Hub-Signature-256 is a valid HMAC of the exact body under the app secret. Messages are stored
 * first and answered one at a time in the background, so Meta gets its 200 at once and a slow model
 * call never causes a redelivery. A redelivered message (same wamid) is dropped by the inbox.
 */
export interface ServeOptions {
  desk: Desk;
  port: number;
  model: Model;
  modelId: string;
  /** "live" or "test": stored on every run, so a test-model run is never mistaken for Claude. */
  mode: string;
  /** WHATSAPP_APP_SECRET. Without it the webhook refuses every POST. */
  appSecret?: string;
  /** WHATSAPP_VERIFY_TOKEN, for Meta's subscription handshake. */
  verifyToken?: string;
  staticDir?: string;
  token?: string;
  meta: ConsoleMeta;
  day: DayFile | null;
  report(): FrontdeskReport;
  /** BEDS24_TOKEN set: poll the channel manager for booking-site messages every minute. */
  channelManager?: Pick<Beds24Client, "poll" | "pollBookings">;
  /** Maps a WhatsApp timestamp onto the desk's clock (the sample workspaces run on the sample day's clock). */
  toDeskTime?: (at: Date) => Date;
}

export function webhookApp(
  opts: Pick<ServeOptions, "desk" | "appSecret" | "verifyToken" | "toDeskTime">,
  answer: (message: Message) => void,
): Hono {
  const { desk } = opts;
  const app = new Hono();

  app.get("/webhooks/whatsapp", (c) => {
    if (!opts.verifyToken) return c.text("Set WHATSAPP_VERIFY_TOKEN to subscribe this webhook.", 503);
    const challenge = verifyChallenge(c.req.query(), opts.verifyToken);
    return challenge === null ? c.text("Verification failed.", 403) : c.text(challenge);
  });

  app.post("/webhooks/whatsapp", async (c) => {
    if (!opts.appSecret) return c.text("Set WHATSAPP_APP_SECRET; unsigned webhooks are refused.", 503);
    const raw = await c.req.text();
    if (!verifySignature(raw, c.req.header("x-hub-signature-256"), opts.appSecret))
      return c.text("Bad signature.", 401);
    let parsed;
    try {
      parsed = parseWebhook(JSON.parse(raw));
    } catch (error) {
      return c.text(
        `Not a WhatsApp webhook: ${error instanceof Error ? error.message.slice(0, 200) : error}`,
        400,
      );
    }
    for (const s of parsed.statuses) desk.inbox.setDelivery(s.channel_message_id, s.status);
    let fresh = 0;
    for (const inbound of parsed.messages) {
      // Meta's timestamp is when the guest sent it, which is what the 24-hour window counts from.
      const message = desk.ingest({
        ...inbound,
        at: opts.toDeskTime ? opts.toDeskTime(inbound.at) : inbound.at,
      });
      if (!message) continue;
      fresh++;
      answer(message);
    }
    return c.json({
      received: parsed.messages.length,
      new: fresh,
      statuses: parsed.statuses.length,
      skipped: parsed.skipped.length,
    });
  });

  return app;
}

/**
 * Booking-site messages arrive by polling the channel manager (it has no message webhook). Messages
 * already in the inbox are skipped; ingest drops repeats too. Returns the new messages.
 */
/** What the poller remembers between polls: where the bookings feed is up to, and what it has warned about. */
export interface PollState {
  bookingsSince: Date | null;
  warned: Set<number>;
}
export const newPollState = (): PollState => ({ bookingsSince: null, warned: new Set() });

export async function pollChannelManager(
  desk: Desk,
  client: Pick<Beds24Client, "poll" | "pollBookings">,
  answer: (message: Message) => void,
  state: PollState = newPollState(),
): Promise<Message[]> {
  // Bookings first, so a message from a booking made a minute ago finds it, and new bookings block their dates.
  // The first poll loads every stay that hasn't ended; after that, only what changed since the last poll.
  const started = desk.now();
  const feed = await client.pollBookings(
    state.bookingsSince
      ? { modifiedSince: new Date(state.bookingsSince.getTime() - 5 * 60_000) }
      : { departingFrom: localDate(started, desk.biz.config.time_zone) },
  );
  const rooms = new Map(desk.biz.properties.flatMap((p) => (p.room_id ? [[p.room_id, p.id] as const] : [])));
  const known = desk.allBookings();
  for (const polled of toBookings(feed, rooms)) {
    // The same booking may already be in bookings.csv under its own id: match it by the channel manager's reference.
    const same = known.find((x) => x.channel !== "whatsapp" && x.channel_ref === polled.channel_ref);
    const b = same ? { ...polled, id: same.id } : polled;
    if (!same || JSON.stringify(same) !== JSON.stringify(b)) desk.addBooking(b);
  }
  state.bookingsSince = started;

  const page = await client.poll(1);
  const bookings = desk.allBookings();
  const lookup = (ref: string) => {
    const b = bookings.find((x) => x.channel !== "whatsapp" && x.channel_ref === ref);
    return b ? { channel: b.channel, guest: b.guest } : undefined;
  };
  const unknown = [
    ...new Set(
      page.data
        .filter((m) => m.source === "guest" && !lookup(String(m.bookingId)) && !state.warned.has(m.bookingId))
        .map((m) => m.bookingId),
    ),
  ];
  for (const id of unknown) state.warned.add(id);
  if (unknown.length)
    console.warn(
      `Channel manager: guest messages for bookings not in the calendar, not answered: ${unknown.join(", ")}`,
    );
  const seen = new Set(desk.inbox.allMessages().map((m) => m.channel_message_id));
  const fresh: Message[] = [];
  for (const inbound of toInbound(page, lookup, (id) => seen.has(id))) {
    const message = desk.ingest(inbound);
    if (!message) continue;
    fresh.push(message);
    answer(message);
  }
  return fresh;
}

const ByWhom = z.object({ by: z.string().trim().min(1, "say who (by)").max(80) });

export function serveDesk(opts: ServeOptions): {
  url: string;
  token: string;
  close(): void;
  idle(): Promise<void>;
} {
  const { desk } = opts;

  // One run at a time, in arrival order: a guest's second message is answered after their first.
  let chain: Promise<void> = Promise.resolve();
  const answer = (message: Message) => {
    chain = chain
      .then(async () => {
        await desk.answer(message, {
          model: opts.model,
          modelId: opts.modelId,
          mode: opts.mode,
          tape: () =>
            recordTape(join(desk.dir, "tapes", `${message.id}.jsonl`), `frontdesk ${message.id}`, {
              model: opts.modelId,
            }),
        });
      })
      .catch((error: unknown) =>
        console.error(`Answering ${message.id} failed: ${error instanceof Error ? error.message : error}`),
      );
  };

  const hooks = webhookApp(opts, answer);
  const { app: consoleApp, token } = createApp({
    ledger: desk.ledger,
    token: opts.token,
    staticDir: opts.staticDir,
    decide: (id, input) => desk.decide(id, input),
    routes(app) {
      app.get("/data/day.json", async (c) => c.json(await consoleData(desk, opts.day, opts.meta)));
      app.get("/data/eval.json", (c) => c.json(opts.report()));
      app.post("/api/conversations/:id/takeover", async (c) => {
        const body = ByWhom.safeParse(await c.req.json().catch(() => null));
        if (!body.success) return c.json({ error: body.error.issues[0]!.message }, 400);
        desk.takeOver(c.req.param("id"), body.data.by);
        return c.json(desk.inbox.conversation(c.req.param("id")));
      });
      app.post("/api/conversations/:id/handback", async (c) => {
        const body = ByWhom.safeParse(await c.req.json().catch(() => null));
        if (!body.success) return c.json({ error: body.error.issues[0]!.message }, 400);
        try {
          desk.handBack(c.req.param("id"), body.data.by);
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
        }
        return c.json(desk.inbox.conversation(c.req.param("id")));
      });
    },
  });

  const pollState = newPollState();
  const poll = () =>
    opts.channelManager &&
    pollChannelManager(desk, opts.channelManager, answer, pollState).catch((error: unknown) =>
      console.error(`Channel manager poll failed: ${error instanceof Error ? error.message : error}`),
    );
  if (opts.channelManager) void poll();
  const poller = opts.channelManager
    ? setInterval(() => {
        void poll();
      }, 60_000)
    : null;

  const server = serve({
    port: opts.port,
    hostname: "127.0.0.1",
    fetch: (req) =>
      new URL(req.url).pathname.startsWith("/webhooks/") ? hooks.fetch(req) : consoleApp.fetch(req),
  });
  return {
    url: `http://127.0.0.1:${opts.port}`,
    token,
    close: () => (poller && clearInterval(poller), server.close()),
    idle: () => chain,
  };
}
