import type {
  Approval,
  ConsoleData,
  ConvStatus,
  Conversation,
  LocalDecision,
  Message,
  Run,
} from "./types.ts";

/**
 * The inbox as it stood at one moment of the recorded day. Everything in the data carries a time,
 * so scrubbing the clock replays the day: messages arrive, drafts wait, people decide.
 */

export type DraftState =
  | { kind: "waiting"; blocked: string | null }
  | { kind: "approved"; by: string; at: string; edited: boolean; local?: boolean; body?: string }
  | { kind: "rejected"; by: string; at: string; note: string | null; local?: boolean };

export interface ConvView {
  conv: Conversation;
  status: ConvStatus;
  statusReason: string | null;
  messages: Message[];
  last: Message;
  drafts: Array<{ approval: Approval; state: DraftState }>;
  waiting: boolean;
}

export function dayBounds(data: ConsoleData): { start: string; end: string } {
  const times = [
    ...data.messages.map((m) => m.at),
    ...data.approvals.flatMap((a) => [a.created_at, a.decided_at ?? a.created_at]),
    ...data.events.map((e) => e.at),
  ].sort();
  const start = times[0] ?? new Date().toISOString();
  const end = new Date(Date.parse(times.at(-1) ?? start) + 10 * 60_000).toISOString();
  return { start: new Date(Date.parse(start) - 15 * 60_000).toISOString(), end };
}

export function draftState(
  a: Approval,
  t: string,
  local: Record<string, LocalDecision>,
  atEnd: boolean,
): DraftState {
  if (a.decided_at && a.decided_at <= t && (a.status === "approved" || a.status === "rejected")) {
    return a.status === "approved"
      ? { kind: "approved", by: a.decided_by ?? "someone", at: a.decided_at, edited: !!a.final_rendered }
      : { kind: "rejected", by: a.decided_by ?? "someone", at: a.decided_at, note: a.note };
  }
  const mine = atEnd ? local[a.id] : undefined;
  if (mine)
    return mine.action === "approve"
      ? { kind: "approved", by: "you", at: mine.at, edited: !!mine.body, local: true, body: mine.body }
      : { kind: "rejected", by: "you", at: mine.at, note: mine.note ?? null, local: true };
  const blocked = a.blocked && (!a.blocked_since || a.blocked_since <= t) ? a.blocked : null;
  return { kind: "waiting", blocked };
}

export function inboxAt(
  data: ConsoleData,
  t: string,
  local: Record<string, LocalDecision>,
  atEnd: boolean,
): ConvView[] {
  const views: ConvView[] = [];
  for (const conv of data.conversations) {
    const messages = data.messages.filter((m) => m.conversation_id === conv.id && m.at <= t);
    if (!messages.some((m) => m.direction === "in")) continue;
    const log = data.status_log.filter((s) => s.conversation_id === conv.id && s.at <= t).at(-1);
    const drafts = data.approvals
      .filter((a) => a.conversation_id === conv.id && a.created_at <= t)
      .map((approval) => ({ approval, state: draftState(approval, t, local, atEnd) }));
    views.push({
      conv,
      status: log?.status ?? "ai",
      statusReason: log?.reason ?? null,
      messages,
      last: messages.at(-1)!,
      drafts,
      waiting: drafts.some((d) => d.state.kind === "waiting"),
    });
  }
  return views.sort((a, b) => b.last.at.localeCompare(a.last.at));
}

export const runFor = (data: ConsoleData, messageId: string): Run | undefined =>
  data.runs.filter((r) => r.message_id === messageId).at(-1);
