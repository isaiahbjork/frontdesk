import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { Booking, ChannelId } from "./business.ts";
import { toInbound } from "./channels/beds24.ts";
import type { Inbound } from "./channels/types.ts";
import { parseWebhook, sign, verifySignature } from "./channels/whatsapp.ts";
import type { Desk } from "./desk.ts";
import { noModel, type Model } from "./handrail/model.ts";
import { noTape, recordTape, replayTape, type Tape } from "./handrail/tape.ts";
import { zonedInstant } from "./time.ts";

/**
 * Runs the sample day: every event in day.yaml in time order, through the same Desk the webhook server
 * uses. Guest messages enter through the channel adapters (a signed WhatsApp webhook, a channel-manager
 * page). Drafts are decided four minutes later by operator.yaml (sample and record) or by the tape (replay).
 *
 * - test:   the deterministic test model. No key, no cost.
 * - record: Claude, every run written to a tape in recordings/.
 * - replay: model responses and decisions come from the tapes. No key.
 */
export type Mode = "test" | "record" | "replay";

/** The secret the sample signs its webhook payloads with. Only for the sample; live runs use WHATSAPP_APP_SECRET. */
export const SAMPLE_APP_SECRET = "sample-app-secret";
export const DECISION_DELAY_MS = 4 * 60_000;

const Hhmm = z.string().regex(/^\d{2}:\d{2}$/);
const GuestEvent = z.object({
  at: Hhmm,
  kind: z.literal("guest"),
  id: z.string().regex(/^[a-z0-9-]+$/),
  channel: ChannelId,
  from: z.string().optional(),
  name: z.string().optional(),
  booking: z.string().optional(),
  text: z.string().min(1),
});
const DayEvent = z.discriminatedUnion("kind", [
  GuestEvent,
  z.object({
    at: Hhmm,
    kind: z.literal("staff"),
    by: z.string(),
    conversation: z.string(),
    text: z.string(),
  }),
  z.object({ at: Hhmm, kind: z.literal("handback"), by: z.string(), conversation: z.string() }),
  z.object({ at: Hhmm, kind: z.literal("booking"), booking: Booking }),
]);
export type DayEvent = z.infer<typeof DayEvent>;
export type GuestEvent = z.infer<typeof GuestEvent>;

export const DayFile = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), events: z.array(DayEvent) });
export type DayFile = z.infer<typeof DayFile>;

export const Operator = z.object({
  decisions: z.record(
    z.string(),
    z.union([
      z.object({ append: z.string() }),
      z.object({ reject: z.string() }),
      z.object({ wait: z.literal(true) }),
    ]),
  ),
});
export type Operator = z.infer<typeof Operator>;

function readYaml<T>(path: string, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(parseYaml(readFileSync(path, "utf8"), { schema: "core" }));
  if (!parsed.success)
    throw new Error(
      `${path}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
    );
  return parsed.data;
}

export function loadDay(dir: string): DayFile {
  const day = readYaml(join(dir, "day.yaml"), DayFile);
  const ids = new Set<string>();
  let last = "00:00";
  for (const e of day.events) {
    if (e.at < last) throw new Error(`day.yaml: events must be in time order (${e.at} comes after ${last})`);
    last = e.at;
    if (e.kind === "guest") {
      if (ids.has(e.id)) throw new Error(`day.yaml: duplicate message id ${e.id}`);
      ids.add(e.id);
      if (e.channel === "whatsapp" ? !e.from : !e.booking)
        throw new Error(
          `day.yaml: ${e.id} needs ${e.channel === "whatsapp" ? "from (a phone number)" : "booking (the channel manager's booking id)"}`,
        );
    }
  }
  return day;
}

export const loadOperator = (dir: string): Operator => readYaml(join(dir, "operator.yaml"), Operator);

/** Inserts a sentence before the sign-off, the way a person edits a draft before sending it. */
export function appendBeforeSignOff(body: string, sentence: string): string {
  const parts = body.trimEnd().split("\n\n");
  if (parts.length < 2) return `${body.trimEnd()}\n\n${sentence}`;
  return [...parts.slice(0, -1), sentence, parts.at(-1)!].join("\n\n");
}

// ---------------------------------------------------------------- guest messages through the channel adapters
/** A WhatsApp event becomes the webhook body Meta would POST, signed, then verified and parsed like a live one. */
export function whatsappDelivery(e: GuestEvent, at: Date): { body: string; signature: string } {
  const wa = e.from!.replace(/\D/g, "");
  const body = JSON.stringify({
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
              contacts: [{ profile: { name: e.name ?? wa }, wa_id: wa }],
              messages: [
                {
                  from: wa,
                  id: `wamid.sample.${e.id}`,
                  timestamp: String(Math.floor(at.getTime() / 1000)),
                  type: "text",
                  text: { body: e.text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  return { body, signature: sign(body, SAMPLE_APP_SECRET) };
}

function adapt(desk: Desk, e: GuestEvent, at: Date): Inbound {
  if (e.channel === "whatsapp") {
    const { body, signature } = whatsappDelivery(e, at);
    if (!verifySignature(body, signature, SAMPLE_APP_SECRET))
      throw new Error("Sample webhook signature did not verify.");
    const [inbound] = parseWebhook(JSON.parse(body)).messages;
    if (!inbound) throw new Error(`Webhook for ${e.id} had no message.`);
    return inbound;
  }
  // A one-message page in the channel manager's shape (GET /bookings/messages).
  const page = {
    success: true,
    data: [
      {
        id: 900000 + Number(e.id.replace(/\D/g, "")),
        bookingId: Number(e.booking),
        time: at.toISOString(),
        source: "guest",
        message: e.text,
        read: false,
      },
    ],
  };
  const all = [...desk.biz.bookings, ...desk.inbox.arrivals()];
  const lookup = (ref: string) => {
    const b = all.find((x) => x.channel_ref === ref);
    return b ? { channel: b.channel, guest: b.guest } : undefined;
  };
  const [inbound] = toInbound(page, lookup, () => false);
  if (!inbound) throw new Error(`${e.id}: no booking with channel reference ${e.booking} in bookings.csv.`);
  return inbound;
}

// ---------------------------------------------------------------- the day
export interface DayOptions {
  mode: Mode;
  model?: Model;
  /** The agent's model id. Replays use the one in each tape's header. */
  modelId: string;
  /** record: where tapes are written. replay: where they're read. test: where the sample's own tapes go. */
  tapes?: string;
  operator?: Operator;
  /** Stop after this message id. */
  through?: string;
  /** A clock the desk reads; the runner sets it to each event's time. */
  clock: { set(at: Date): void };
  onMessage?(id: string, line: string): void;
}

export interface DaySummary {
  messages: number;
  runs: number;
  drafts: number;
  decided: number;
  cost_usd: number;
}

export async function runDay(desk: Desk, day: DayFile, opts: DayOptions): Promise<DaySummary> {
  const tz = desk.biz.config.time_zone;
  const pending: Array<{ at: Date; apply: () => Promise<void> }> = [];
  const summary: DaySummary = { messages: 0, runs: 0, drafts: 0, decided: 0, cost_usd: 0 };

  const flush = async (until: Date) => {
    pending.sort((a, b) => a.at.getTime() - b.at.getTime());
    while (pending.length && pending[0]!.at <= until) {
      const job = pending.shift()!;
      opts.clock.set(job.at);
      await job.apply();
    }
  };

  for (const e of day.events) {
    const at = zonedInstant(day.date, e.at, tz);
    await flush(at);
    opts.clock.set(at);

    if (e.kind === "staff") desk.staffReply(e.conversation, e.by, e.text, at);
    else if (e.kind === "handback") desk.handBack(e.conversation, e.by, at);
    else if (e.kind === "booking") desk.addBooking(e.booking, at);
    else {
      const message = desk.ingest(adapt(desk, e, at), e.id);
      if (!message) throw new Error(`${e.id} was delivered twice.`);
      summary.messages++;

      let tape: Tape = noTape;
      const path = opts.tapes ? join(opts.tapes, `${e.id}.jsonl`) : null;
      let modelId = opts.modelId;
      const openTape = () => {
        if (opts.mode === "replay") {
          if (!path || !existsSync(path))
            throw new Error(
              `No tape for ${e.id} at ${path}. Record the day again (npm run record) or replay a different folder.`,
            );
          tape = replayTape(path);
          modelId = (tape.meta?.model as string | undefined) ?? modelId;
        } else if (path) {
          tape = recordTape(path, `frontdesk ${e.id}`, { model: opts.modelId, message: e.id });
        }
        return tape;
      };
      // The tape header names the model a replay must use, so open it before the run reads modelId.
      if (!desk.skipReason(message) && opts.mode === "replay") openTape();
      const result = await desk.answer(message, {
        model: opts.mode === "replay" ? noModel : opts.model!,
        modelId,
        mode: opts.mode,
        tape: opts.mode === "replay" ? () => tape : openTape,
      });
      if (!result.skipped) summary.runs++;
      summary.cost_usd += result.run.cost_usd;
      summary.drafts += result.approvals.length;
      opts.onMessage?.(
        e.id,
        `${e.at}  ${e.id}  ${(result.skipped ? "skipped" : result.run.status).padEnd(9)} ${String(result.run.turns).padStart(2)} turns  ${String(result.run.tool_calls).padStart(2)} tools  ${result.approvals.length ? "draft" : "     "}  $${result.run.cost_usd.toFixed(4)}`,
      );
      if (!result.skipped && result.run.status !== "completed")
        throw new Error(`${e.id}: run ${result.run.status}: ${result.run.stop_reason ?? ""}`);

      const approvalId = result.approvals[0];
      const decideAt = new Date(at.getTime() + DECISION_DELAY_MS);
      const t = tape;
      if (!approvalId) {
        t.close();
        continue;
      }
      if (opts.mode === "replay") {
        const d = t.decision();
        if (!d) {
          t.close();
          continue;
        }
        pending.push({
          at: decideAt,
          apply: async () => {
            const approval = desk.ledger.approvals({ runId: result.run.id }).find((a) => a.step === d.step);
            if (!approval)
              throw new Error(
                `The tape for ${e.id} has a decision for step ${d.step}, but nothing was queued there.`,
              );
            await desk.decide(approval.id, d, t);
            summary.decided++;
            t.close();
          },
        });
      } else {
        const rule = opts.operator?.decisions[e.id];
        if (!opts.operator || (rule && "wait" in rule)) {
          t.close();
          continue;
        }
        const by = "operator.yaml";
        pending.push({
          at: decideAt,
          apply: async () => {
            const input = JSON.parse(desk.ledger.approval(approvalId).input) as { body: string };
            const decision =
              rule && "reject" in rule
                ? { action: "reject" as const, by, note: rule.reject }
                : rule && "append" in rule
                  ? {
                      action: "approve" as const,
                      by,
                      input: { body: appendBeforeSignOff(input.body, rule.append) },
                    }
                  : { action: "approve" as const, by };
            try {
              await desk.decide(approvalId, decision, t);
              summary.decided++;
            } catch (error) {
              // A draft that went stale before the operator got to it stays in the queue, as it would for a person.
              opts.onMessage?.(
                e.id,
                `        ${e.id}  not approved: ${error instanceof Error ? error.message : error}`,
              );
            }
            t.close();
          },
        });
      }
    }
    if (e.kind === "guest" && opts.through && e.id === opts.through) break;
  }
  await flush(new Date(8.64e15));
  return summary;
}
