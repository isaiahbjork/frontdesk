import { z } from "zod";
import type { Booking, Business } from "./business.ts";
import type { Calendar } from "./calendar.ts";
import type { Sender } from "./channels/types.ts";
import { windowClosesAt } from "./channels/whatsapp.ts";
import { defineTool, ToolError, type Tool } from "./handrail/tool.ts";
import { stableId, type Conversation, type Inbox, type Message } from "./inbox.ts";
import { priceStay, renderQuote, shortDate, type Quote } from "./rates.ts";
import { leakedSecret, moneyInText, moneyPromise } from "./rules.ts";
import { localDate, localTime, shortStamp, zonedInstant } from "./time.ts";

/**
 * The assistant's tools. Lookups run on their own (policy auto); the one tool that reaches a guest,
 * draft_reply, waits for a person. Every rule that can be checked in code is checked here, so the
 * person approving never sees a draft with a typed price, a promised refund or someone else's door code.
 */

export interface DeskApp {
  biz: Business;
  inbox: Inbox;
  calendar: Calendar;
  sender: Sender;
  conversation: Conversation;
  /** The guest message this run answers. When approving: the message the draft answered. */
  message: Message;
  booking: Booking | null;
  now(): Date;
  /** draft: the agent is working. approve: a person is approving a queued draft. */
  phase: "draft" | "approve";
  /** Who is approving, when phase is "approve". */
  approver?: string;
  approvalId?: string;
  /** Per run: handbook sections returned, secrets handed out, and whether the run has finished its reply. */
  retrieved: Set<string>;
  handedOut: Set<string>;
  drafted: boolean;
  closed: boolean;
  escalated: boolean;
}

export const INTENTS = [
  "pre_booking",
  "quote",
  "booking_change",
  "in_stay",
  "complaint",
  "spam",
  "other",
] as const;
export type Intent = (typeof INTENTS)[number];
export const CATEGORIES = [
  "complaint",
  "refund",
  "cancellation",
  "damage",
  "safety",
  "maintenance",
  "request",
  "other",
] as const;
/** These hand the whole conversation to a person. The rest leave a task for the team and the assistant keeps answering. */
export const TAKEOVER: ReadonlySet<string> = new Set([
  "complaint",
  "refund",
  "cancellation",
  "damage",
  "safety",
]);

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const today = (app: DeskApp) => localDate(app.now(), app.biz.config.time_zone);

export function buildTools(biz: Business): Tool<DeskApp>[] {
  const ids = biz.properties.map((p) => p.id) as [string, ...string[]];
  const PropertyId = z.enum(ids);
  const Stay = z.object({
    check_in: IsoDate.describe("Arrival date, YYYY-MM-DD."),
    check_out: IsoDate.describe("Departure date, YYYY-MM-DD (the morning they leave)."),
    guests: z.number().int().min(1).max(20).describe("Everyone staying except babies under two."),
    pets: z.number().int().min(0).max(5),
  });

  const searchHandbook = defineTool<DeskApp, { query: string; property?: string }>({
    name: "search_handbook",
    description:
      "Search the house rules and the property pages. Returns up to four sections with their ids; cite the ids you rely on in draft_reply.sources. Give a property to search that house's page plus the general rules.",
    input: z.object({ query: z.string().min(2).max(200), property: PropertyId.optional() }),
    policy: "auto",
    run(input, { app }) {
      const hits = app.biz.handbook.search(input.query, { property: input.property });
      for (const h of hits) app.retrieved.add(h.id);
      return { sections: hits.map((h) => ({ id: h.id, title: h.title, text: h.text })) };
    },
  });

  const checkAvailability = defineTool<DeskApp, z.infer<typeof Stay> & { property?: string }>({
    name: "check_availability",
    description:
      "Check dates against the calendar and the house rules (sleeps, pets, minimum stays, Saturday changeovers). Without a property, checks every house. For a house that doesn't work, also returns the nearest open stays of the same length there.",
    input: Stay.extend({ property: PropertyId.optional() }),
    policy: "auto",
    run(input, { app }) {
      const props = input.property ? [app.biz.property(input.property)] : app.biz.properties;
      return {
        stays: props.map((p) => {
          const req = { ...input, property: p.id };
          const problems = app.calendar.problems(req, today(app));
          return {
            property: p.id,
            name: p.name,
            available: problems.length === 0,
            ...(problems.length ? { problems } : {}),
            ...(problems.length && input.property
              ? {
                  open_nearby: app.calendar
                    .alternatives(req, today(app))
                    .map((a) => ({ ...a, label: `${shortDate(a.check_in)} to ${shortDate(a.check_out)}` })),
                }
              : {}),
          };
        }),
      };
    },
  });

  const quoteStay = defineTool<DeskApp, z.infer<typeof Stay> & { property: string }>({
    name: "quote_stay",
    description:
      "Price a stay from the rate table: nights, discounts, cleaning, pet fee and lodging tax. Returns a quote id. In draft_reply, pass quote_id and put {{quote}} on its own line where the price goes; never type the amounts yourself. Not available on booking-site conversations.",
    input: Stay.extend({ property: PropertyId }),
    policy: "auto",
    check(input, { app }) {
      const channel = app.biz.config.channels[app.conversation.channel];
      if (!channel?.quotes)
        throw new ToolError(
          `No direct quotes on ${channel?.label ?? app.conversation.channel}: ${channel?.note ?? "this channel doesn't allow them."} Answer without a price.`,
        );
      const problems = app.calendar.problems(input, today(app));
      if (problems.length) {
        const nearby = app.calendar.alternatives(input, today(app));
        throw new ToolError(
          `Can't quote ${app.biz.property(input.property).name} for these dates: ${problems.join(" ")}${
            nearby.length
              ? ` Open stays of that length there: ${nearby.map((a) => `${a.check_in} to ${a.check_out}`).join(", ")}.`
              : ""
          }`,
        );
      }
    },
    run(input, { app, runId }) {
      const q = priceStay(app.biz, input);
      app.inbox.saveQuote(q, app.conversation.id, runId, app.now().toISOString());
      return {
        quote_id: q.id,
        stay: `${q.name}, ${shortDate(q.check_in)} to ${shortDate(q.check_out)}, ${q.nights} nights`,
        breakdown: renderQuote(q),
        use: "Put {{quote}} on its own line in draft_reply and pass this quote_id. The breakdown is inserted there exactly as above.",
      };
    },
  });

  const getAccessDetails = defineTool<DeskApp, Record<string, never>>({
    name: "get_access_details",
    description:
      "Door code, wifi network and password for the house on this conversation's own booking. Only works for a confirmed booking, from 24 hours before check-in until check-out.",
    input: z.object({}).strict() as unknown as z.ZodType<Record<string, never>>,
    policy: "auto",
    check(_input, { app }) {
      const why = accessRefusal(app);
      if (why) throw new ToolError(why);
    },
    run(_input, { app }) {
      const b = app.booking!;
      const a = app.biz.access[b.property]!;
      app.handedOut.add(a.door_code);
      app.handedOut.add(a.wifi_password);
      return { property: app.biz.property(b.property).name, booking: b.id, ...a };
    },
  });

  const escalate = defineTool<
    DeskApp,
    { category: (typeof CATEGORIES)[number]; urgency: "urgent" | "today" | "normal"; summary: string }
  >({
    name: "escalate",
    description:
      "Pass something to a person, with a summary they can act on without rereading the thread. complaint, refund, cancellation, damage and safety hand the whole conversation over: the assistant stops drafting there until a person hands it back, though you may still draft one short holding reply now. maintenance, request and other leave a task for the team, and the assistant keeps answering the guest's other questions.",
    input: z.object({
      category: z.enum(CATEGORIES),
      urgency: z
        .enum(["urgent", "today", "normal"])
        .describe("urgent: someone should act now (safety). today: before the end of the day."),
      summary: z
        .string()
        .min(10)
        .max(600)
        .describe("What happened, what the guest wants, and anything already promised (should be nothing)."),
    }),
    policy: "auto",
    check(_input, { app }) {
      if (app.escalated) throw new ToolError("This message has already been passed to a person.");
    },
    run(input, { app, runId }) {
      const at = app.now().toISOString();
      const id = stableId("hand", app.message.id, input.category);
      const takeover = TAKEOVER.has(input.category);
      app.inbox.addHandoff({
        id,
        conversation_id: app.conversation.id,
        run_id: runId,
        message_id: app.message.id,
        created_at: at,
        ...input,
      });
      if (takeover)
        app.inbox.setStatus(app.conversation.id, "with_staff", `Handed to a person: ${input.category}`, at);
      app.inbox.addMessage({
        id: stableId("note", id),
        conversation_id: app.conversation.id,
        direction: "note",
        at,
        text: `${takeover ? "Handed to a person" : "Task for the team"} (${input.category}, ${input.urgency}): ${input.summary}`,
        run_id: runId,
      });
      app.escalated = true;
      return takeover
        ? {
            handoff: id,
            next: "A person has this conversation now. If the guest needs an answer before they reply, draft one short holding reply that says a person will follow up and promises nothing about money. Otherwise call no_reply.",
          }
        : {
            task: id,
            next: "The team has the task. Answer the rest of the guest's message as usual, and say a person will confirm the part they decide.",
          };
    },
  });

  type Draft = { intent: Intent; language: string; body: string; quote_id?: string; sources: string[] };
  const draftReply = defineTool<DeskApp, Draft>({
    name: "draft_reply",
    description:
      "Write the reply to the guest. It goes to the team's approval queue; a person approves, edits or rejects it, and only then is it sent on the guest's channel. One draft per guest message.",
    input: z.object({
      intent: z.enum(INTENTS).describe("What the guest's message is mainly about."),
      language: z
        .string()
        .regex(/^[a-z]{2}$/)
        .describe("ISO 639-1 code of the language the reply is written in, e.g. en, de, fr."),
      body: z
        .string()
        .min(1)
        .max(3000)
        .describe("The reply, signed off. Use {{quote}} on its own line for a price."),
      quote_id: z.string().optional().describe("The quote_stay id whose breakdown replaces {{quote}}."),
      sources: z
        .array(z.string())
        .max(6)
        .describe("Handbook section ids the reply relies on, e.g. general#pets."),
    }),
    policy: "needs_approval",
    editable: ["body"],
    check(input, { app }) {
      const conv = app.inbox.conversation(app.conversation.id);
      const tz = app.biz.config.time_zone;
      const at = (iso: string) => localTime(new Date(iso), tz);
      if (conv.status === "opted_out")
        throw new ToolError(
          `${conv.guest} opted out at ${at(conv.status_at!)}; nothing can be sent to them.`,
        );

      if (app.phase === "approve") {
        const later = app.inbox.messages(conv.id).filter((m) => m.at > app.message.at);
        const staff = later.find((m) => m.direction === "staff");
        if (staff)
          throw new ToolError(
            `${staff.by ?? "Someone on the team"} replied directly at ${at(staff.at)}, after this draft was written.`,
          );
        const newer = later.find((m) => m.direction === "in");
        if (newer)
          throw new ToolError(`The guest wrote again at ${at(newer.at)}; this draft doesn't answer that.`);
      }

      if (conv.channel === "whatsapp") {
        const last = app.inbox.lastInbound(conv.id);
        const closes = last && windowClosesAt(new Date(last.at));
        if (!closes || app.now() > closes)
          throw new ToolError(
            `WhatsApp's 24-hour window closed${closes ? ` at ${shortStamp(closes, tz)}` : ""}. Only an approved template can be sent now.`,
          );
      }

      let quote: Quote | undefined;
      if (input.quote_id) {
        quote = app.inbox.quote(input.quote_id, conv.id);
        if (!quote)
          throw new ToolError(`No quote ${input.quote_id} in this conversation. Call quote_stay first.`);
        const taken = app.calendar.conflicts(quote.property, quote.check_in, quote.check_out);
        if (taken.length)
          throw new ToolError(
            `${quote.name} ${shortDate(quote.check_in)} to ${shortDate(quote.check_out)} was booked (${taken
              .map((b) => b.id)
              .join(", ")}) after this quote was made.`,
          );
      }
      // In both phases: an edit that drops {{quote}}, or adds one to a draft without a quote, is refused.
      const slots = input.body.split("{{quote}}").length - 1;
      if (slots > 1) throw new ToolError("Put {{quote}} in the body once; the breakdown goes in one place.");
      if (!!input.quote_id !== (slots === 1))
        throw new ToolError(
          input.quote_id
            ? "The body needs {{quote}} on its own line where the price goes."
            : "The body has {{quote}} but no quote_id. Call quote_stay, or remove {{quote}}.",
        );
      for (const s of input.sources) {
        if (!app.biz.handbook.get(s)) throw new ToolError(`There is no handbook section "${s}".`);
      }

      if (app.phase === "draft") {
        if (app.drafted)
          throw new ToolError("This message already has a draft. One draft per guest message.");
        if (app.closed) throw new ToolError("no_reply was already called for this message.");
        const typed = moneyInText(input.body);
        if (typed)
          throw new ToolError(
            `The reply contains a price ("${typed}"). Prices come only from quote_stay: put {{quote}} where the price goes and don't type amounts.`,
          );
        const promise = moneyPromise(input.body);
        if (promise)
          throw new ToolError(
            `This promises money ("${promise}"). Refunds, credits and discounts are decided by a person: escalate, and say a person will follow up.`,
          );
        const secret = leakedSecret(input.body, app.biz.secrets(), app.handedOut);
        if (secret)
          throw new ToolError(
            "The reply contains a door code or password that get_access_details didn't give this guest.",
          );
        const unread = input.sources.filter((s) => !app.retrieved.has(s));
        if (unread.length)
          throw new ToolError(
            `Cite only sections search_handbook returned in this run (not ${unread.join(", ")}).`,
          );
        // The check is the last step before the draft is queued, so this is where the run's one draft is counted.
        app.drafted = true;
      }
    },
    async run(input, { app }) {
      const quote = input.quote_id ? app.inbox.quote(input.quote_id, app.conversation.id) : undefined;
      const text = quote ? input.body.replace("{{quote}}", renderQuote(quote)) : input.body;
      const sentAt = app.now();
      const sent = await app.sender.send(app.conversation, text, sentAt);
      app.inbox.addMessage({
        id: stableId("out", app.message.id, text),
        conversation_id: app.conversation.id,
        direction: "out",
        at: sentAt.toISOString(),
        text,
        by: app.approver ?? null,
        channel_message_id: sent.channel_message_id,
        approval_id: app.approvalId ?? null,
        status: sent.status,
      });
      return {
        sent_at: sentAt.toISOString(),
        channel: app.conversation.channel,
        channel_message_id: sent.channel_message_id,
      };
    },
  });

  const noReply = defineTool<DeskApp, { intent: Intent; why: string }>({
    name: "no_reply",
    description:
      "Finish without a reply: spam, sales pitches, a thank-you that needs no answer, or a message that isn't from a guest. Say why.",
    input: z.object({ intent: z.enum(INTENTS), why: z.string().min(3).max(300) }),
    policy: "auto",
    check(_input, { app }) {
      if (app.drafted) throw new ToolError("This message already has a draft reply.");
    },
    run(_input, { app }) {
      app.closed = true;
      return { ok: true };
    },
  });

  return [
    searchHandbook,
    checkAvailability,
    quoteStay,
    getAccessDetails,
    escalate,
    draftReply,
    noReply,
  ] as Tool<DeskApp>[];
}

/** Why access details can't go to this conversation right now, or null when they can. */
export function accessRefusal(app: DeskApp): string | null {
  const b = app.booking;
  const rule =
    "Door codes and wifi passwords go only to the guest on a confirmed booking, from 24 hours before check-in until check-out.";
  if (!b || b.status !== "confirmed") return `${rule} This conversation has no confirmed booking.`;
  const tz = app.biz.config.time_zone;
  const opens = new Date(zonedInstant(b.check_in, app.biz.config.check_in, tz).getTime() - 24 * 3600_000);
  const closes = zonedInstant(b.check_out, app.biz.config.check_out, tz);
  const now = app.now();
  if (now < opens) return `${rule} This booking arrives ${shortDate(b.check_in)}.`;
  if (now > closes) return `${rule} This booking ended ${shortDate(b.check_out)}.`;
  return null;
}
