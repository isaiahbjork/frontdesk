import { join } from "node:path";
import { rmSync } from "node:fs";
import { frontdeskAgent, messagePrompt, MESSAGE_CAPS } from "./agent.ts";
import type { Booking, Business } from "./business.ts";
import { Calendar } from "./calendar.ts";
import { OutboxSender } from "./channels/outbox.ts";
import type { Inbound, Sender } from "./channels/types.ts";
import { runAgent, type Agent, type RunResult } from "./handrail/agent.ts";
import { decide, type DecisionInput } from "./handrail/approvals.ts";
import { Ledger, type Approval, type Run } from "./handrail/ledger.ts";
import type { Model } from "./handrail/model.ts";
import type { Tape } from "./handrail/tape.ts";
import { Inbox, stableId, type Conversation, type Handoff, type Message } from "./inbox.ts";
import { isOptIn, isOptOut } from "./rules.ts";
import { localDate } from "./time.ts";
import type { DeskApp } from "./tools.ts";

/**
 * One inbox for one business: the ledger, the inbox tables, the calendar and a sender, plus the
 * steps every message goes through. The webhook server and the sample-day runner both drive this.
 *
 *   ingest(inbound)  -> conversation + stored message (a repeat delivery returns null)
 *   answer(message)  -> code decides first (STOP, a person has the conversation), then the agent runs
 *   decide(approval) -> a person approves, edits or rejects; approving re-checks, then sends
 */
export class Desk {
  readonly dir: string;
  readonly biz: Business;
  readonly ledger: Ledger;
  readonly inbox: Inbox;
  readonly calendar: Calendar;
  readonly sender: Sender;
  readonly now: () => Date;

  /**
   * Called when the team should look now: every handoff, a guest writing into a conversation a person
   * has, a voice note the assistant can't hear. E.g. posted to Slack. Not awaited; it must not throw.
   */
  alert?: (alert: Alert) => void;

  constructor(opts: { dir: string; biz: Business; sender?: Sender; now?: () => Date; fresh?: boolean }) {
    if (opts.fresh) rmSync(opts.dir, { recursive: true, force: true });
    this.dir = opts.dir;
    this.biz = opts.biz;
    this.now = opts.now ?? (() => new Date());
    this.ledger = new Ledger(join(opts.dir, "ledger.sqlite"), { now: this.now });
    this.inbox = new Inbox(this.ledger.db);
    this.calendar = new Calendar(opts.biz, () => this.inbox.arrivals());
    this.sender = opts.sender ?? new OutboxSender(join(opts.dir, "outbox"));
  }

  agent(model?: string): Agent<DeskApp> {
    return frontdeskAgent(this.biz, model);
  }

  // ---------------------------------------------------------------- who is writing
  /** WhatsApp: matched to a booking by phone number. Booking sites: the channel manager's booking. */
  /** The bookings file plus every booking that arrived since; a later copy of a booking replaces the earlier one. */
  allBookings(): Booking[] {
    const byId = new Map<string, Booking>();
    for (const b of this.biz.bookings) byId.set(b.id, b);
    for (const { arrived_at: _, ...b } of this.inbox.arrivals()) byId.set(b.id, b);
    return [...byId.values()];
  }

  bookingFor(conv: Pick<Conversation, "channel" | "handle">, at: Date = this.now()): Booking | null {
    const all = this.allBookings();
    if (conv.channel === "whatsapp") {
      const digits = conv.handle.replace(/\D/g, "");
      const today = localDate(at, this.biz.config.time_zone);
      const mine = all.filter((b) => b.status === "confirmed" && b.phone.replace(/\D/g, "") === digits);
      // The current or next stay; failing that, the most recent one.
      return (
        mine.filter((b) => b.check_out >= today).sort((a, b) => a.check_in.localeCompare(b.check_in))[0] ??
        mine.sort((a, b) => b.check_out.localeCompare(a.check_out))[0] ??
        null
      );
    }
    return all.find((b) => b.channel === conv.channel && b.channel_ref === conv.handle) ?? null;
  }

  conversationId(inbound: Pick<Inbound, "channel" | "from">): string {
    return `${inbound.channel === "whatsapp" ? "wa" : inbound.channel}:${inbound.from}`;
  }

  /** Stores a guest message. Returns null for a message the channel already delivered once. */
  ingest(
    inbound: Inbound,
    id = stableId("msg", inbound.channel, inbound.channel_message_id),
  ): Message | null {
    const handle = inbound.from;
    const booking = this.bookingFor({ channel: inbound.channel, handle }, inbound.at);
    const conv = this.inbox.ensureConversation({
      id: this.conversationId(inbound),
      channel: inbound.channel,
      guest: booking?.guest ?? inbound.name ?? handle,
      handle,
      booking_id: booking?.id ?? null,
    });
    const fresh = this.inbox.addMessage({
      id,
      conversation_id: conv.id,
      direction: "in",
      at: inbound.at.toISOString(),
      text: inbound.text,
      channel_message_id: inbound.channel_message_id,
    });
    return fresh ? this.inbox.message(id) : null;
  }

  // ---------------------------------------------------------------- answering a message
  app(message: Message, phase: DeskApp["phase"]): DeskApp {
    const conversation = this.inbox.conversation(message.conversation_id);
    return {
      biz: this.biz,
      inbox: this.inbox,
      calendar: this.calendar,
      sender: this.sender,
      conversation,
      message,
      // The booking as of the guest's message, so approving later can't switch it to a different stay.
      booking: this.bookingFor(conversation, new Date(message.at)),
      now: this.now,
      phase,
      retrieved: new Set(),
      handedOut: new Set(),
      drafted: false,
      closed: false,
      escalated: conversation.status === "with_staff",
    };
  }

  /** Why code, not the model, handles this message (an opt-out, a person has the conversation), or null. */
  skipReason(message: Message): string | null {
    const conv = this.inbox.conversation(message.conversation_id);
    if (isOptOut(message.text)) return "Opt-out (STOP): the conversation is closed to the assistant.";
    if (conv.status === "opted_out")
      return isOptIn(message.text)
        ? "Opt-in (START): the guest can be answered again."
        : "The guest opted out; nothing is drafted.";
    if (conv.status === "with_staff")
      return `A person has this conversation (${conv.status_reason ?? "taken over"}); nothing is drafted.`;
    const media = mediaOnly(message.text);
    if (media) return `A ${media} with no text: the assistant can't read it, so a person has a task.`;
    return null;
  }

  /**
   * Decides in code what can be decided in code, then runs the agent. Every message gets a run in the
   * ledger, including the ones the agent never sees, so the log shows why nothing was drafted.
   */
  async answer(
    message: Message,
    /** `tape` is opened only when the agent actually runs (a skipped message has no tape). */
    opts: { model: Model; modelId: string; mode: string; tape?: () => Tape },
  ): Promise<RunResult & { skipped?: string }> {
    const conv = this.inbox.conversation(message.conversation_id);
    const at = message.at;
    const skipped = this.skipReason(message);
    if (isOptOut(message.text) && conv.status !== "opted_out") {
      this.inbox.setStatus(conv.id, "opted_out", "The guest sent STOP", at);
      this.note(
        conv.id,
        at,
        `${conv.guest} opted out. Nothing more will be drafted or sent unless they write START.`,
      );
    } else if (conv.status === "opted_out" && isOptIn(message.text)) {
      // Back to whoever had it before STOP: a conversation a person had taken over stays with them.
      const log = this.inbox.statusLog().filter((s) => s.conversation_id === conv.id);
      const before = log.findLast((s, i) => log[i + 1]?.status === "opted_out");
      const status = before?.status === "with_staff" ? "with_staff" : "ai";
      this.inbox.setStatus(
        conv.id,
        status,
        status === "with_staff"
          ? `The guest sent START; still with a person (${before!.reason})`
          : "The guest sent START",
        at,
      );
    }
    if (skipped) {
      const runId = this.ledger.startRun({
        agent: "frontdesk",
        label: message.id,
        mode: opts.mode,
        model: "none",
      });
      this.ledger.addStep(runId, { kind: "note", name: "no_run", status: "skipped", reason: skipped });
      this.inbox.setRun(message.id, runId);
      const media = mediaOnly(message.text);
      if (conv.status === "with_staff" && !isOptOut(message.text) && !isOptIn(message.text))
        this.alert?.({
          conversation: conv,
          urgency: "today",
          title: "new message in a conversation a person has",
          text: message.text,
        });
      else if (media && conv.status === "ai") {
        const channel = this.biz.config.channels[conv.channel]?.label ?? conv.channel;
        const h = {
          id: stableId("hand", message.id, "media"),
          conversation_id: conv.id,
          run_id: runId,
          message_id: message.id,
          category: "other",
          urgency: "today",
          summary: `${conv.guest} sent a ${media}. Open it in ${channel} and answer there.`,
          created_at: at,
        };
        this.inbox.addHandoff(h);
        this.note(conv.id, at, `Task for the team (other, today): ${h.summary}`);
        this.alert?.(handoffAlert({ ...h, resolved_at: null, resolved_by: null }, conv));
      }
      return {
        run: this.ledger.finishRun(runId, { status: "completed", summary: skipped }),
        approvals: [],
        skipped,
      };
    }

    const agent = this.agent(opts.modelId);
    const app = this.app(message, "draft");
    const prompt = messagePrompt(this.biz, conv, app.booking, this.inbox.messages(conv.id), message);
    const result = await runAgent(agent, prompt, {
      ledger: this.ledger,
      model: opts.model,
      app,
      caps: MESSAGE_CAPS,
      label: message.id,
      mode: opts.mode,
      tape: opts.tape?.(),
    });
    this.inbox.setRun(message.id, result.run.id);
    for (const h of this.inbox.handoffs().filter((x) => x.run_id === result.run.id))
      this.alert?.(handoffAlert(h, conv));
    return result;
  }

  // ---------------------------------------------------------------- people
  /** The app for approving a queued draft: the message it answered, the state of the world now. */
  appForApproval(approvalId: string, by?: string): DeskApp {
    const approval = this.ledger.approval(approvalId);
    const message = this.inbox.messageForRun(approval.run_id);
    if (!message) throw new Error(`Approval ${approvalId} belongs to no guest message.`);
    return { ...this.app(message, "approve"), approver: by, approvalId };
  }

  decide(approvalId: string, input: DecisionInput, tape?: Tape): Promise<Approval> {
    return decide(approvalId, input, {
      ledger: this.ledger,
      tools: this.agent().tools,
      app: this.appForApproval(approvalId, input.by),
      tape,
    });
  }

  /**
   * Why a waiting draft can't be approved right now (window closed, guest opted out, dates booked...),
   * or null. The console shows this next to the draft instead of an Approve button.
   */
  async blocked(approval: Approval): Promise<string | null> {
    const tool = this.agent().tools.find((t) => t.name === approval.tool);
    if (!tool?.check) return null;
    try {
      await tool.check(JSON.parse(approval.input), {
        app: this.appForApproval(approval.id),
        runId: approval.run_id,
        model: () => Promise.reject(new Error("no model")),
      });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /** A team member answered the guest themselves (from their phone, say). The assistant stops drafting there. */
  staffReply(conversationId: string, by: string, text: string, at = this.now()): void {
    const iso = at.toISOString();
    this.inbox.addMessage({
      id: stableId("staff", conversationId, iso, text),
      conversation_id: conversationId,
      direction: "staff",
      at: iso,
      text,
      by,
    });
    const conv = this.inbox.conversation(conversationId);
    if (conv.status === "ai")
      this.inbox.setStatus(conversationId, "with_staff", `${by} replied directly`, iso);
  }

  /** A person takes the conversation from the console, to answer from their own phone. */
  takeOver(conversationId: string, by: string, at = this.now()): void {
    const iso = at.toISOString();
    const conv = this.inbox.conversation(conversationId);
    if (conv.status !== "ai") return;
    this.inbox.setStatus(conversationId, "with_staff", `${by} took over`, iso);
    this.note(
      conversationId,
      iso,
      `${by} took over the conversation. The assistant stops drafting here until it is handed back.`,
    );
  }

  /** A person hands the conversation back to the assistant and closes its open handoffs. */
  handBack(conversationId: string, by: string, at = this.now()): void {
    const iso = at.toISOString();
    const conv = this.inbox.conversation(conversationId);
    if (conv.status !== "with_staff")
      throw new Error(`${conversationId} is ${conv.status}, not with a person.`);
    this.inbox.resolveHandoffs(conversationId, by, iso);
    this.inbox.setStatus(conversationId, "ai", `Handed back by ${by}`, iso);
    this.note(conversationId, iso, `${by} handed the conversation back to the assistant.`);
  }

  /** A booking that arrived from a channel after the bookings file was read. Blocks the dates from now on. */
  addBooking(b: Booking, at = this.now()): void {
    this.inbox.addArrival(b, at.toISOString());
  }

  private note(conversationId: string, at: string, text: string): void {
    this.inbox.addMessage({
      id: stableId("note", conversationId, at, text),
      conversation_id: conversationId,
      direction: "note",
      at,
      text,
    });
  }

  runFor(messageId: string): Run | undefined {
    return this.ledger.runs({ label: messageId }).at(-1);
  }

  close(): void {
    this.ledger.close();
  }
}

export interface Alert {
  conversation: Conversation;
  urgency: string;
  title: string;
  text: string;
}

export const handoffAlert = (h: Handoff, conversation: Conversation): Alert => ({
  conversation,
  urgency: h.urgency,
  title: `${h.category}, ${h.urgency}`,
  text: h.summary,
});

/** "voice message" for a message that is only a media placeholder from the channel adapter, else null. */
export function mediaOnly(text: string): string | null {
  const m = text.trim().match(/^\[(voice message|video|sticker|photo|document[^\]]*|contact card[^\]]*)\]$/);
  return m ? m[1]!.replace(/^document.*/, "document").replace(/^contact card.*/, "contact card") : null;
}
