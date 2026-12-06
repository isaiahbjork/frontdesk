import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Booking, ChannelId } from "./business.ts";
import type { Quote } from "./rates.ts";

/**
 * The inbox's own records, in the same SQLite file as handrail's ledger: conversations, every message
 * in and out, quotes, handoffs to a person, and bookings that arrived during the day. The ledger says
 * what the agent did; these tables say what the guest saw.
 */

/** ai: the assistant drafts. with_staff: a person took over (a direct reply or a handoff). opted_out: STOP. */
export type ConversationStatus = "ai" | "with_staff" | "opted_out";

export interface Conversation {
  id: string;
  channel: ChannelId;
  guest: string;
  /** Phone number (WhatsApp) or the channel manager's booking reference. */
  handle: string;
  booking_id: string | null;
  status: ConversationStatus;
  status_reason: string | null;
  status_at: string | null;
}

export type Direction = "in" | "out" | "staff" | "note";

export interface Message {
  id: string;
  conversation_id: string;
  direction: Direction;
  at: string;
  text: string;
  by: string | null;
  /** The channel's id (WhatsApp wamid, booking-site message id), for de-duplication and status updates. */
  channel_message_id: string | null;
  run_id: string | null;
  approval_id: string | null;
  status: string | null;
}

export interface Handoff {
  id: string;
  conversation_id: string;
  run_id: string;
  message_id: string;
  category: string;
  urgency: string;
  summary: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
}

const SCHEMA = `
create table if not exists conversations (
  id text primary key,
  channel text not null,
  guest text not null,
  handle text not null,
  booking_id text,
  status text not null check (status in ('ai', 'with_staff', 'opted_out')),
  status_reason text,
  status_at text
);
create table if not exists messages (
  id text primary key,
  conversation_id text not null references conversations(id),
  direction text not null check (direction in ('in', 'out', 'staff', 'note')),
  at text not null,
  text text not null,
  by text,
  channel_message_id text unique,
  run_id text,
  approval_id text,
  status text
);
create index if not exists messages_conversation on messages(conversation_id, at);
create table if not exists quotes (
  id text not null,
  conversation_id text not null,
  run_id text not null,
  quote text not null,
  created_at text not null,
  primary key (id, conversation_id)
);
create table if not exists handoffs (
  id text primary key,
  conversation_id text not null,
  run_id text not null,
  message_id text not null,
  category text not null,
  urgency text not null,
  summary text not null,
  created_at text not null,
  resolved_at text,
  resolved_by text
);
create table if not exists status_log (
  conversation_id text not null,
  status text not null,
  reason text not null,
  at text not null
);
create table if not exists arrivals (
  id text primary key,
  booking text not null,
  arrived_at text not null
);
`;

export const stableId = (prefix: string, ...parts: unknown[]) =>
  `${prefix}_${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12)}`;

export class Inbox {
  readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
    if (!db.readonly) db.exec(SCHEMA);
  }

  // ---------------------------------------------------------------- conversations
  ensureConversation(c: Omit<Conversation, "status" | "status_reason" | "status_at">): Conversation {
    this.db
      .prepare(
        `insert into conversations (id, channel, guest, handle, booking_id, status) values (@id, @channel, @guest, @handle, @booking_id, 'ai')
         on conflict(id) do update set guest = excluded.guest, booking_id = coalesce(excluded.booking_id, conversations.booking_id)`,
      )
      .run(c);
    return this.conversation(c.id);
  }

  conversation(id: string): Conversation {
    const row = this.db.prepare(`select * from conversations where id = ?`).get(id) as
      Conversation | undefined;
    if (!row) throw new Error(`No conversation ${id}.`);
    return row;
  }

  conversations(): Conversation[] {
    return this.db.prepare(`select * from conversations order by rowid`).all() as Conversation[];
  }

  setStatus(id: string, status: ConversationStatus, reason: string, at: string): void {
    this.db
      .prepare(`update conversations set status = ?, status_reason = ?, status_at = ? where id = ?`)
      .run(status, reason, at, id);
    this.db
      .prepare(`insert into status_log (conversation_id, status, reason, at) values (?, ?, ?, ?)`)
      .run(id, status, reason, at);
  }

  /** Every status change, oldest first: who had each conversation when. */
  statusLog(): Array<{ conversation_id: string; status: ConversationStatus; reason: string; at: string }> {
    return this.db.prepare(`select * from status_log order by at, rowid`).all() as Array<{
      conversation_id: string;
      status: ConversationStatus;
      reason: string;
      at: string;
    }>;
  }

  // ---------------------------------------------------------------- messages
  /** Adds a message. Returns false when the channel already delivered it (webhooks can repeat). */
  addMessage(
    m: Omit<Message, "by" | "channel_message_id" | "run_id" | "approval_id" | "status"> & Partial<Message>,
  ): boolean {
    const info = this.db
      .prepare(
        `insert or ignore into messages (id, conversation_id, direction, at, text, by, channel_message_id, run_id, approval_id, status)
         values (@id, @conversation_id, @direction, @at, @text, @by, @channel_message_id, @run_id, @approval_id, @status)`,
      )
      .run({
        by: null,
        channel_message_id: null,
        run_id: null,
        approval_id: null,
        status: null,
        ...m,
      });
    return info.changes === 1;
  }

  message(id: string): Message {
    const row = this.db.prepare(`select * from messages where id = ?`).get(id) as Message | undefined;
    if (!row) throw new Error(`No message ${id}.`);
    return row;
  }

  messages(conversationId: string): Message[] {
    return this.db
      .prepare(`select * from messages where conversation_id = ? order by at, rowid`)
      .all(conversationId) as Message[];
  }

  allMessages(): Message[] {
    return this.db.prepare(`select * from messages order by at, rowid`).all() as Message[];
  }

  setRun(messageId: string, runId: string): void {
    this.db.prepare(`update messages set run_id = ? where id = ?`).run(runId, messageId);
  }

  /** The inbound message a run answered. */
  messageForRun(runId: string): Message | undefined {
    return this.db.prepare(`select * from messages where run_id = ? and direction = 'in'`).get(runId) as
      Message | undefined;
  }

  /** Delivery receipts (WhatsApp statuses) for messages we sent. */
  setDelivery(channelMessageId: string, status: string): boolean {
    return (
      this.db
        .prepare(`update messages set status = ? where channel_message_id = ? and direction = 'out'`)
        .run(status, channelMessageId).changes === 1
    );
  }

  lastInbound(conversationId: string): Message | undefined {
    return this.db
      .prepare(
        `select * from messages where conversation_id = ? and direction = 'in' order by at desc, rowid desc limit 1`,
      )
      .get(conversationId) as Message | undefined;
  }

  // ---------------------------------------------------------------- quotes
  saveQuote(q: Quote, conversationId: string, runId: string, at: string): void {
    this.db
      .prepare(
        `insert into quotes (id, conversation_id, run_id, quote, created_at) values (?, ?, ?, ?, ?)
         on conflict(id, conversation_id) do update set run_id = excluded.run_id`,
      )
      .run(q.id, conversationId, runId, JSON.stringify(q), at);
  }

  quote(id: string, conversationId: string): Quote | undefined {
    const row = this.db
      .prepare(`select quote from quotes where id = ? and conversation_id = ?`)
      .get(id, conversationId) as { quote: string } | undefined;
    return row ? (JSON.parse(row.quote) as Quote) : undefined;
  }

  quotesForRun(runId: string): Quote[] {
    return (
      this.db.prepare(`select quote from quotes where run_id = ?`).all(runId) as Array<{ quote: string }>
    ).map((r) => JSON.parse(r.quote) as Quote);
  }

  // ---------------------------------------------------------------- handoffs
  addHandoff(h: Omit<Handoff, "resolved_at" | "resolved_by">): void {
    this.db
      .prepare(
        `insert into handoffs (id, conversation_id, run_id, message_id, category, urgency, summary, created_at)
         values (@id, @conversation_id, @run_id, @message_id, @category, @urgency, @summary, @created_at)`,
      )
      .run(h);
  }

  handoffs(conversationId?: string): Handoff[] {
    return this.db
      .prepare(`select * from handoffs where (@c is null or conversation_id = @c) order by created_at, rowid`)
      .all({ c: conversationId ?? null }) as Handoff[];
  }

  resolveHandoffs(conversationId: string, by: string, at: string): void {
    this.db
      .prepare(
        `update handoffs set resolved_at = ?, resolved_by = ? where conversation_id = ? and resolved_at is null`,
      )
      .run(at, by, conversationId);
  }

  // ---------------------------------------------------------------- bookings that arrived after the bookings file
  addArrival(b: Booking, at: string): void {
    this.db
      .prepare(`insert or replace into arrivals (id, booking, arrived_at) values (?, ?, ?)`)
      .run(b.id, JSON.stringify(b), at);
  }

  arrivals(): Array<Booking & { arrived_at: string }> {
    return (
      this.db.prepare(`select booking, arrived_at from arrivals order by arrived_at, rowid`).all() as Array<{
        booking: string;
        arrived_at: string;
      }>
    ).map((r) => ({ ...(JSON.parse(r.booking) as Booking), arrived_at: r.arrived_at }));
  }
}
