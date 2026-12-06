import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DayFile } from "./day.ts";
import type { Desk } from "./desk.ts";
import type { FrontdeskReport } from "./eval.ts";
import type { Message } from "./inbox.ts";
import { renderQuote, shortDate, type Quote } from "./rates.ts";
import { zonedInstant } from "./time.ts";

/**
 * Everything the console shows, as one JSON document: conversations, every message in and out, each
 * message's run step by step, the drafts and what happened to them, quotes and handoffs. `export`
 * writes it as a static file for GitHub Pages; `serve` builds the same shape live from the workspace.
 */

export interface ConsoleMeta {
  source: "test-model" | "recorded" | "live";
  /** One line for the header, e.g. "Sample data · recorded Claude run, replayed". */
  label: string;
  /** True when the console can send decisions to a server. */
  live: boolean;
}

const parse = (s: string | null): unknown => (s === null ? null : JSON.parse(s));

export async function consoleData(desk: Desk, day: DayFile | null, meta: ConsoleMeta) {
  const biz = desk.biz;
  const tz = biz.config.time_zone;
  const runs = desk.ledger.runs({ agent: "frontdesk" });
  const messages = desk.inbox.allMessages();

  const conversations = desk.inbox.conversations().map((c) => {
    const b = desk.bookingFor(
      c,
      new Date(messages.find((m) => m.conversation_id === c.id)?.at ?? desk.now()),
    );
    return {
      ...c,
      channel_label: biz.config.channels[c.channel]?.label ?? c.channel,
      booking: b
        ? {
            id: b.id,
            status: b.status,
            house: biz.property(b.property).name,
            stay: `${shortDate(b.check_in)} to ${shortDate(b.check_out)}`,
            guests: b.guests,
            pets: b.pets,
          }
        : null,
    };
  });

  const approvals = await Promise.all(
    desk.ledger.approvals().map(async (a) => {
      const input = JSON.parse(a.input) as {
        body: string;
        quote_id?: string;
        sources: string[];
        intent: string;
        language: string;
      };
      const final = a.final_input ? (JSON.parse(a.final_input) as typeof input) : null;
      const message = desk.inbox.messageForRun(a.run_id);
      const quote =
        input.quote_id && message
          ? (desk.inbox.quote(input.quote_id, message.conversation_id) ?? null)
          : null;
      const render = (body: string) => (quote ? body.replace("{{quote}}", renderQuote(quote)) : body);
      const blocked = a.status === "pending" ? await desk.blocked(a) : null;
      return {
        id: a.id,
        run_id: a.run_id,
        message_id: message?.id ?? null,
        conversation_id: message?.conversation_id ?? null,
        created_at: a.created_at,
        reason: a.reason,
        intent: input.intent,
        language: input.language,
        sources: input.sources,
        quote_id: input.quote_id ?? null,
        body: input.body,
        rendered: render(input.body),
        final_rendered: final ? render(final.body) : null,
        status: a.status,
        decided_by: a.decided_by,
        decided_at: a.decided_at,
        note: a.note,
        /** Why it can't be approved now (the guest opted out, the dates were booked), for waiting drafts. */
        blocked,
        /** When it went stale: the first thing after the draft that could have made it so. */
        blocked_since: blocked && message ? staleSince(desk, message, quote) : null,
      };
    }),
  );

  const quotes: Record<string, Quote> = {};
  for (const r of runs) for (const q of desk.inbox.quotesForRun(r.id)) quotes[q.id] = q;

  const handbook = Object.fromEntries(
    biz.handbook.sections.map((s) => [s.id, { title: s.title, text: s.text }]),
  );

  return {
    agent: "frontdesk",
    ...meta,
    generated_at: new Date().toISOString(),
    business: {
      name: biz.config.name,
      town: biz.config.town,
      time_zone: tz,
      staff: biz.config.staff,
      houses: biz.properties.map((p) => ({ id: p.id, name: p.name, sleeps: p.sleeps, pets: p.pets })),
    },
    day: day?.date ?? null,
    /** The day's staff actions and calendar changes, for the timeline. */
    events: (day?.events ?? [])
      .filter((e) => e.kind !== "guest")
      .map((e) => ({ ...e, at: zonedInstant(day!.date, e.at, tz).toISOString() })),
    conversations,
    status_log: desk.inbox.statusLog(),
    messages,
    runs: runs.map((run) => ({
      ...run,
      message_id: desk.inbox.messageForRun(run.id)?.id ?? run.label,
      steps: desk.ledger.steps(run.id).map((s) => ({ ...s, input: parse(s.input), output: parse(s.output) })),
    })),
    approvals,
    quotes,
    handoffs: desk.inbox.handoffs(),
    handbook,
  };
}

export type ConsoleData = Awaited<ReturnType<typeof consoleData>>;

/** The earliest of: the guest writing again, a team member replying, an opt-out, a booking over the quoted dates. */
function staleSince(desk: Desk, message: Message, quote: Quote | null): string | null {
  const later = desk.inbox.messages(message.conversation_id).filter((m) => m.at > message.at);
  const candidates = [
    later.find((m) => m.direction === "in")?.at,
    later.find((m) => m.direction === "staff")?.at,
    desk.inbox
      .statusLog()
      .find(
        (s) => s.conversation_id === message.conversation_id && s.status === "opted_out" && s.at > message.at,
      )?.at,
    quote
      ? desk.inbox
          .arrivals()
          .filter(
            (b) =>
              b.property === quote.property && b.check_in < quote.check_out && quote.check_in < b.check_out,
          )
          .map((b) => b.arrived_at)
          .find((at) => at > message.at)
      : undefined,
  ].filter((x): x is string => !!x);
  return candidates.sort()[0] ?? null;
}

export async function exportForConsole(
  desk: Desk,
  day: DayFile | null,
  out: string,
  meta: ConsoleMeta,
  report: FrontdeskReport,
): Promise<void> {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "day.json"), JSON.stringify(await consoleData(desk, day, meta)));
  writeFileSync(join(out, "eval.json"), JSON.stringify(report));
}
