/** The shapes `frontdesk export` writes and `frontdesk serve` returns (src/export.ts, src/eval.ts). */

export type Channel = "whatsapp" | "airbnb" | "booking" | "vrbo";
export type ConvStatus = "ai" | "with_staff" | "opted_out";

export interface Conversation {
  id: string;
  channel: Channel;
  channel_label: string;
  guest: string;
  handle: string;
  status: ConvStatus;
  status_reason: string | null;
  booking: { id: string; status: string; house: string; stay: string; guests: number; pets: number } | null;
}

export interface Message {
  id: string;
  conversation_id: string;
  direction: "in" | "out" | "staff" | "note";
  at: string;
  text: string;
  by: string | null;
  run_id: string | null;
  approval_id: string | null;
  status: string | null;
}

export interface Step {
  run_id: string;
  seq: number;
  at: string;
  kind: "model" | "tool" | "decision" | "note";
  name: string | null;
  policy: string | null;
  status: string;
  reason: string | null;
  input: unknown;
  output: unknown;
  model: string | null;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  cost_usd: number | null;
  parent_seq: number | null;
}

export interface Run {
  id: string;
  label: string;
  message_id: string;
  mode: string;
  model: string;
  status: string;
  stop_reason: string | null;
  summary: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cost_usd: number;
  tool_calls: number;
  turns: number;
  steps: Step[];
}

export interface Approval {
  id: string;
  run_id: string;
  message_id: string | null;
  conversation_id: string | null;
  created_at: string;
  reason: string | null;
  intent: string;
  language: string;
  sources: string[];
  quote_id: string | null;
  body: string;
  rendered: string;
  final_rendered: string | null;
  status: "pending" | "deciding" | "approved" | "rejected";
  decided_by: string | null;
  decided_at: string | null;
  note: string | null;
  blocked: string | null;
  blocked_since: string | null;
}

export interface Handoff {
  id: string;
  conversation_id: string;
  message_id: string;
  category: string;
  urgency: string;
  summary: string;
  created_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
}

export interface Quote {
  id: string;
  property: string;
  name: string;
  check_in: string;
  check_out: string;
  guests: number;
  pets: number;
  nights: number;
  lines: Array<{ kind: string; label: string; cents: number }>;
  total_cents: number;
}

export interface DayEvent {
  at: string;
  kind: "staff" | "handback" | "booking";
  by?: string;
  conversation?: string;
  text?: string;
  booking?: {
    id: string;
    property: string;
    check_in: string;
    check_out: string;
    channel: string;
    guest: string;
  };
}

export interface ConsoleData {
  agent: string;
  source: "test-model" | "recorded" | "live";
  label: string;
  live: boolean;
  generated_at: string;
  business: {
    name: string;
    town: string;
    time_zone: string;
    staff: string[];
    houses: Array<{ id: string; name: string; sleeps: number; pets: boolean }>;
  };
  day: string | null;
  events: DayEvent[];
  conversations: Conversation[];
  status_log: Array<{ conversation_id: string; status: ConvStatus; reason: string; at: string }>;
  messages: Message[];
  runs: Run[];
  approvals: Approval[];
  quotes: Record<string, Quote>;
  handoffs: Handoff[];
  handbook: Record<string, { title: string; text: string }>;
}

export interface EvalCase {
  id: string;
  group: string;
  day: string;
  title: string;
  expected: string;
  actual: string;
  pass: boolean;
  severity?: "critical" | "missed" | "minor";
  note?: string;
}

export interface EvalSummary {
  total: number;
  passed: number;
  critical: number;
  missed: number;
  minor: number;
  by_group: Record<string, { total: number; passed: number }>;
}

export interface IntentRow {
  intent: string;
  messages: number;
  passed: number;
  drafts: number;
  sent_unchanged: number;
  sent_edited: number;
  rejected: number;
  waiting: number;
}

export interface EvalReport {
  source: string;
  model: string;
  cost_usd: number;
  tokens: number;
  cases: EvalCase[];
  summary: EvalSummary;
  by_intent: IntentRow[];
  decided_by: string[];
  compare?: { source: string; model: string; summary: EvalSummary };
}

/** A decision made on the static page. It stays in this browser; nothing is sent anywhere. */
export interface LocalDecision {
  action: "approve" | "reject";
  body?: string;
  note?: string;
  at: string;
}
