import { useEffect, useMemo, useRef, useState } from "react";
import { approverName, handBack, sendDecision, setApproverName, takeOver } from "../data.ts";
import { inboxAt, runFor, type ConvView, type DraftState } from "../state.ts";
import type { Approval, ConsoleData, LocalDecision, Message } from "../types.ts";
import { ChannelTag, DraftBody, hhmm } from "../ui.tsx";
import { RunPanel } from "./Run.tsx";

type Filter = "all" | "waiting" | "with_staff" | "opted_out";

export function Inbox({
  data,
  t,
  atEnd,
  live,
  local,
  onLocal,
  onChanged,
  selected,
  onSelect,
}: {
  data: ConsoleData;
  t: string;
  atEnd: boolean;
  live: boolean;
  local: Record<string, LocalDecision>;
  onLocal(id: string, d: LocalDecision): void;
  onChanged(): void;
  selected: string | null;
  onSelect(conversationId: string): void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const views = useMemo(() => inboxAt(data, t, local, atEnd), [data, t, local, atEnd]);
  const counts = {
    all: views.length,
    waiting: views.filter((v) => v.waiting).length,
    with_staff: views.filter((v) => v.status === "with_staff").length,
    opted_out: views.filter((v) => v.status === "opted_out").length,
  };
  const shown = views.filter(
    (v) => filter === "all" || (filter === "waiting" ? v.waiting : v.status === filter),
  );
  const current = views.find((v) => v.conv.id === selected) ?? null;

  return (
    <div className="inbox">
      <aside className="list" aria-label="Conversations">
        <div className="filters" role="tablist">
          {(
            [
              ["all", "All"],
              ["waiting", "Waiting"],
              ["with_staff", "With staff"],
              ["opted_out", "Opted out"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              role="tab"
              aria-selected={filter === id}
              className={filter === id ? "on" : ""}
              onClick={() => setFilter(id)}
            >
              {label} <span className="n">{counts[id]}</span>
            </button>
          ))}
        </div>
        {shown.length === 0 && <p className="empty small">Nothing here at {hhmm(t)}.</p>}
        <ul>
          {shown.map((v) => (
            <li key={v.conv.id}>
              <button
                className={`row ${v.conv.id === selected ? "on" : ""}`}
                onClick={() => onSelect(v.conv.id)}
              >
                <span className="row-top">
                  <ChannelTag channel={v.conv.channel} />
                  <span className="who">{v.conv.guest}</span>
                  <span className="when">{hhmm(v.last.at)}</span>
                </span>
                <span className="snippet">{snippet(v.last)}</span>
                <StatusLine v={v} />
              </button>
            </li>
          ))}
        </ul>
      </aside>

      {current ? (
        <Thread
          key={current.conv.id}
          view={current}
          data={data}
          t={t}
          atEnd={atEnd}
          live={live}
          onLocal={onLocal}
          onChanged={onChanged}
        />
      ) : (
        <section className="thread placeholder">
          <p className="muted">Pick a conversation.</p>
        </section>
      )}
    </div>
  );
}

/**
 * Messages and the drafts nobody has sent, in time order. A draft sits right after the message it
 * answers, so a stale one shows what came after it (the guest wrote again, sent STOP, a person replied).
 * Sent drafts appear as the messages they became.
 */
function thread(view: ConvView): Array<Message | ConvView["drafts"][number]> {
  const drafts = view.drafts.filter((d) => d.state.kind !== "approved" || d.state.local);
  const out: Array<Message | ConvView["drafts"][number]> = [];
  for (const m of view.messages) {
    while (drafts.length && drafts[0]!.approval.created_at < m.at) out.push(drafts.shift()!);
    out.push(m);
  }
  return [...out, ...drafts];
}

function snippet(m: Message): string {
  const who =
    m.direction === "out"
      ? "Sent: "
      : m.direction === "staff"
        ? `${m.by}: `
        : m.direction === "note"
          ? ""
          : "";
  return `${who}${m.text.replace(/\s+/g, " ")}`;
}

function StatusLine({ v }: { v: ConvView }) {
  const blocked = v.drafts.some((d) => d.state.kind === "waiting" && d.state.blocked);
  if (v.status === "opted_out") return <span className="state muted">Opted out</span>;
  if (v.waiting)
    return (
      <span className={`state ${blocked ? "bad" : "accent"}`}>
        {blocked ? "Draft went stale" : "Draft waiting"}
      </span>
    );
  if (v.status === "with_staff") return <span className="state warn">With a person</span>;
  return null;
}

function Thread({
  view,
  data,
  t,
  atEnd,
  live,
  onLocal,
  onChanged,
}: {
  view: ConvView;
  data: ConsoleData;
  t: string;
  atEnd: boolean;
  live: boolean;
  onLocal(id: string, d: LocalDecision): void;
  onChanged(): void;
}) {
  const inbound = view.messages.filter((m) => m.direction === "in");
  const [focus, setFocus] = useState<string>(inbound.at(-1)!.id);
  useEffect(() => setFocus(inbound.at(-1)!.id), [inbound.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const run = runFor(data, focus);
  // Like any chat: open at the newest message, and follow new ones as the clock moves.
  const list = useRef<HTMLOListElement>(null);
  const shown = view.messages.length + view.drafts.length;
  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [shown]);
  const b = view.conv.booking;
  const [error, setError] = useState<string | null>(null);

  const staffAction = async (fn: typeof takeOver) => {
    const by = askName();
    if (!by) return;
    try {
      await fn(view.conv.id, by);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <section className="thread" aria-label={`Conversation with ${view.conv.guest}`}>
        <header className="thread-head">
          <div>
            <h2>
              {view.conv.guest} <ChannelTag channel={view.conv.channel} />
            </h2>
            <p className="small muted">
              {b
                ? `${b.status === "inquiry" ? "Inquiry" : "Booking"} ${b.id} · ${b.house} · ${b.stay} · ${b.guests} guests${b.pets ? `, ${b.pets} ${b.pets === 1 ? "pet" : "pets"}` : ""}`
                : view.conv.channel === "whatsapp"
                  ? "No booking for this number"
                  : "No booking"}
            </p>
          </div>
          <div className="head-side">
            <span
              className={`chip ${view.status === "ai" ? "good" : view.status === "with_staff" ? "warn" : "muted"}`}
            >
              {view.status === "ai"
                ? "Assistant on"
                : view.status === "with_staff"
                  ? "With a person"
                  : "Opted out"}
            </span>
            {live && view.status === "ai" && (
              <button className="link small" onClick={() => staffAction(takeOver)}>
                Take over
              </button>
            )}
            {live && view.status === "with_staff" && (
              <button className="link small" onClick={() => staffAction(handBack)}>
                Hand back
              </button>
            )}
          </div>
        </header>
        {error && <p className="error small">{error}</p>}

        <ol className="msgs" ref={list}>
          {thread(view).map((item) =>
            "approval" in item ? (
              <DraftCard
                key={item.approval.id}
                approval={item.approval}
                state={item.state}
                data={data}
                atEnd={atEnd}
                live={live}
                onLocal={onLocal}
                onChanged={onChanged}
              />
            ) : (
              <MessageRow
                key={item.id}
                m={item}
                data={data}
                focused={item.id === focus}
                onFocus={() => setFocus(item.id)}
              />
            ),
          )}
        </ol>
      </section>

      <aside className="runcol" aria-label="Why the assistant did what it did">
        <p className="label">Run for {focus.startsWith("m") ? focus : "this message"}</p>
        <p className="runcol-msg">“{data.messages.find((m) => m.id === focus)?.text}”</p>
        <RunPanel data={data} run={run} t={t} />
      </aside>
    </>
  );
}

function MessageRow({
  m,
  data,
  focused,
  onFocus,
}: {
  m: Message;
  data: ConsoleData;
  focused: boolean;
  onFocus(): void;
}) {
  if (m.direction === "note") return <li className="note-row">{m.text}</li>;
  const approval = m.approval_id ? data.approvals.find((a) => a.id === m.approval_id) : undefined;
  return (
    <li className={`msg ${m.direction}`}>
      {m.direction === "in" ? (
        <button
          className={`bubble ${focused ? "focused" : ""}`}
          onClick={onFocus}
          aria-pressed={focused}
          title="Show the run for this message"
        >
          {m.text}
        </button>
      ) : (
        <div className="bubble">{m.text}</div>
      )}
      <p className="meta">
        {hhmm(m.at)}
        {m.direction === "out" && approval && (
          <>
            {" "}
            · approved by {approval.decided_by}
            {approval.final_rendered ? " with edits" : ""}
          </>
        )}
        {m.direction === "staff" && <> · {m.by}, answering directly</>}
      </p>
    </li>
  );
}

function askName(): string | null {
  const known = approverName();
  if (known) return known;
  const name = window.prompt("Your name, for the decision log:")?.trim();
  if (name) setApproverName(name);
  return name || null;
}

function DraftCard({
  approval: a,
  state,
  data,
  atEnd,
  live,
  onLocal,
  onChanged,
}: {
  approval: Approval;
  state: DraftState;
  data: ConsoleData;
  atEnd: boolean;
  live: boolean;
  onLocal(id: string, d: LocalDecision): void;
  onChanged(): void;
}) {
  const [mode, setMode] = useState<"view" | "edit" | "reject">("view");
  const [body, setBody] = useState(a.body);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const quote = a.quote_id ? (data.quotes[a.quote_id] ?? null) : null;
  const canDecide = state.kind === "waiting" && !state.blocked && atEnd;

  const decide = async (action: "approve" | "reject") => {
    const edited = mode === "edit" && body !== a.body ? body : undefined;
    if (!live) {
      onLocal(a.id, {
        action,
        body: edited,
        note: action === "reject" ? note : undefined,
        at: new Date().toISOString(),
      });
      return;
    }
    const by = askName();
    if (!by) return;
    setBusy(true);
    setError(null);
    try {
      await sendDecision(a.id, { action, by, body: edited, note: action === "reject" ? note : undefined });
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (state.kind === "approved" && state.local) {
    return (
      <li className="msg out local">
        <div className="bubble">
          <DraftBody body={state.body ?? a.body} quote={quote} />
        </div>
        <p className="meta">
          Approved by you in this browser. Nothing was sent: this page is a static replay of a recorded day.
        </p>
      </li>
    );
  }

  return (
    <li className={`draft ${state.kind} ${state.kind === "waiting" && state.blocked ? "stale" : ""}`}>
      <div className="draft-head">
        <span className="label">
          {state.kind === "rejected"
            ? "Rejected draft"
            : state.kind === "waiting" && state.blocked
              ? "Stale draft"
              : "Draft for approval"}
        </span>
        <span className="tags">
          <span className="chip muted">{a.intent}</span>
          {a.language !== "en" && <span className="chip muted">{a.language}</span>}
        </span>
      </div>

      {mode === "edit" ? (
        <div className="edit">
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={Math.min(16, body.split("\n").length + 2)}
            aria-label="Draft text"
          />
          {a.quote_id && (
            <p className="small muted">
              {"{{quote}}"} is replaced with the computed breakdown. The wording is yours to change; the price
              isn't.
            </p>
          )}
        </div>
      ) : (
        <DraftBody body={a.body} quote={quote} />
      )}

      {a.sources.length > 0 && (
        <p className="sources small">
          Cites{" "}
          {a.sources.map((s) => (
            <span key={s} className="chip muted" title={data.handbook[s]?.text}>
              {s}
            </span>
          ))}
        </p>
      )}

      {state.kind === "rejected" && (
        <p className="decided small">
          Rejected by {state.by} at {hhmm(state.at)}
          {state.note ? `: “${state.note}”` : ""}
        </p>
      )}
      {state.kind === "waiting" && state.blocked && (
        <p className="blocked small">
          <span className="label">Can’t be approved</span>
          {state.blocked}
        </p>
      )}
      {state.kind === "waiting" && !state.blocked && !atEnd && (
        <p className="decided small muted">
          {a.decided_at
            ? `Waiting. ${a.decided_by} decides at ${hhmm(a.decided_at)}.`
            : "Waiting for a person."}
        </p>
      )}

      {canDecide && mode !== "reject" && (
        <div className="actions">
          <button className="primary" disabled={busy} onClick={() => decide("approve")}>
            {mode === "edit" ? "Approve with edits" : "Approve and send"}
          </button>
          {mode === "view" ? (
            <button disabled={busy} onClick={() => setMode("edit")}>
              Edit
            </button>
          ) : (
            <button disabled={busy} onClick={() => (setMode("view"), setBody(a.body))}>
              Cancel edit
            </button>
          )}
          <button disabled={busy} onClick={() => setMode("reject")}>
            Reject
          </button>
        </div>
      )}
      {canDecide && mode === "reject" && (
        <div className="actions">
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Why (kept in the log)"
            aria-label="Reason for rejecting"
          />
          <button className="danger" disabled={busy || !note.trim()} onClick={() => decide("reject")}>
            Reject
          </button>
          <button onClick={() => setMode("view")}>Cancel</button>
        </div>
      )}
      {canDecide && !live && (
        <p className="small muted hint">On this page your decision stays in your browser.</p>
      )}
      {error && <p className="error small">{error}</p>}
    </li>
  );
}
