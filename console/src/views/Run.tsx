import { useState } from "react";
import type { ConsoleData, Quote, Run, Step } from "../types.ts";
import { hhmm, num, QuoteBlock, usd } from "../ui.tsx";

/** One guest message's run, step by step, each with the model's own reason for it. */
export function RunPanel({ data, run, t }: { data: ConsoleData; run: Run | undefined; t: string }) {
  if (!run) return <p className="muted small">No run for this message yet.</p>;
  if (run.model === "none") {
    const note = run.steps.find((s) => s.kind === "note");
    return (
      <div className="run">
        <p className="run-meta">
          <span className="chip muted">handled in code</span> no model call
        </p>
        <ol className="steps">
          <li className="step note">
            <span className="dot" aria-hidden />
            <div>
              <p className="step-name">Not sent to the model</p>
              <p className="step-detail">{note?.reason}</p>
            </div>
          </li>
        </ol>
      </div>
    );
  }
  const tokens = run.input_tokens + run.output_tokens + run.cache_read_tokens + run.cache_write_tokens;
  const steps = run.steps.filter((s) => s.kind !== "decision" || s.at <= t);
  return (
    <div className="run">
      <p className="run-meta">
        <span className="mono">{run.model}</span>
        <span>{run.turns} turns</span>
        <span>{run.tool_calls} tool calls</span>
        <span>{num(tokens)} tokens</span>
        <span>{usd(run.cost_usd)}</span>
      </p>
      <ol className="steps">
        {steps.map((s) => (
          <StepRow key={s.seq} step={s} data={data} />
        ))}
      </ol>
    </div>
  );
}

function StepRow({ step: s, data }: { step: Step; data: ConsoleData }) {
  if (s.kind === "model") {
    const out = (s.output ?? {}) as { text?: string };
    const tokens =
      (s.input_tokens ?? 0) +
      (s.output_tokens ?? 0) +
      (s.cache_read_tokens ?? 0) +
      (s.cache_write_tokens ?? 0);
    return (
      <li className="step model">
        <span className="dot" aria-hidden />
        <div>
          <p className="step-model">
            {s.model} · {s.latency_ms !== null ? `${(s.latency_ms / 1000).toFixed(1)} s · ` : ""}
            {num(tokens)} tokens · {usd(s.cost_usd)}
          </p>
          {s.status === "end_turn" && out.text && <p className="step-summary">{out.text}</p>}
        </div>
      </li>
    );
  }
  const failed = ["invalid", "error", "blocked", "refused"].includes(s.status);
  const output = (s.output ?? {}) as Record<string, unknown>;
  return (
    <li className={`step tool ${failed ? "failed" : ""} ${s.kind === "decision" ? "decision" : ""}`}>
      <span className="dot" aria-hidden />
      <div>
        <p className="step-name">
          <code>{s.name}</code>
          <StatusChip step={s} />
        </p>
        {s.reason && s.kind !== "decision" && <p className="step-reason">“{s.reason}”</p>}
        {failed ? (
          <p className="step-error">
            <span className="label">Sent back to the model</span>
            {String(output.error ?? "")}
          </p>
        ) : (
          <Detail step={s} data={data} />
        )}
      </div>
    </li>
  );
}

function StatusChip({ step: s }: { step: Step }) {
  if (s.kind === "decision") {
    const by = (s.input as { by?: string } | null)?.by ?? "";
    const cls = s.status === "rejected" ? "bad" : "good";
    return (
      <span className={`chip ${cls}`}>
        {s.status.replace(/_/g, " ")} by {by} · {hhmm(s.at)}
      </span>
    );
  }
  if (s.status === "queued") return <span className="chip accent">queued for a person</span>;
  if (["invalid", "error", "blocked", "refused"].includes(s.status))
    return <span className="chip bad">{s.status}</span>;
  return null;
}

function Detail({ step: s, data }: { step: Step; data: ConsoleData }) {
  const input = (s.input ?? {}) as Record<string, unknown>;
  const output = (s.output ?? {}) as Record<string, unknown>;
  switch (s.name) {
    case "search_handbook":
      return (
        <div className="step-detail">
          <p className="muted">
            “{String(input.query)}”{input.property ? ` in ${String(input.property)}` : ""}
          </p>
          <Sections ids={((output.sections as Array<{ id: string }>) ?? []).map((x) => x.id)} data={data} />
        </div>
      );
    case "check_availability": {
      const stays =
        (output.stays as Array<{
          name: string;
          available: boolean;
          problems?: string[];
          open_nearby?: Array<{ label: string }>;
        }>) ?? [];
      return (
        <ul className="avail">
          <li className="muted">
            {String(input.check_in)} to {String(input.check_out)}, {String(input.guests)} guests
            {Number(input.pets) ? `, ${String(input.pets)} ${Number(input.pets) === 1 ? "pet" : "pets"}` : ""}
          </li>
          {stays.map((x) => (
            <li key={x.name}>
              <span className={x.available ? "ok" : "no"}>{x.available ? "open" : "no"}</span> {x.name}
              {x.problems && <span className="muted"> · {x.problems.join(" ")}</span>}
              {x.open_nearby?.length ? (
                <span className="muted"> · open: {x.open_nearby.map((o) => o.label).join(", ")}</span>
              ) : null}
            </li>
          ))}
        </ul>
      );
    }
    case "quote_stay": {
      const q = data.quotes[String(output.quote_id)] as Quote | undefined;
      return q ? <QuoteBlock quote={q} /> : null;
    }
    case "get_access_details":
      return (
        <p className="step-detail">
          Door code and wifi for booking {String(output.booking)} ({String(output.property)}), checked against
          the booking and the 24-hour rule
        </p>
      );
    case "escalate":
      return (
        <p className="step-detail">
          <span className={`chip ${input.urgency === "urgent" ? "bad" : "warn"}`}>
            {String(input.category)} · {String(input.urgency)}
          </span>{" "}
          {String(input.summary)}
        </p>
      );
    case "draft_reply":
      if (s.kind === "decision") {
        const note = s.reason;
        return note ? <p className="step-detail">“{note}”</p> : null;
      }
      return (
        <p className="step-detail tags">
          <span className="chip muted">{String(input.intent)}</span>
          <span className="chip muted">{String(input.language)}</span>
          {((input.sources as string[]) ?? []).map((id) => (
            <span className="chip muted" key={id}>
              {id}
            </span>
          ))}
        </p>
      );
    case "no_reply":
      return <p className="step-detail">{String(input.why)}</p>;
    default:
      return null;
  }
}

function Sections({ ids, data }: { ids: string[]; data: ConsoleData }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="sections">
      <p className="tags">
        {ids.map((id) => (
          <button
            key={id}
            className={`chip ${open === id ? "accent" : ""}`}
            onClick={() => setOpen(open === id ? null : id)}
            aria-expanded={open === id}
          >
            {id}
          </button>
        ))}
      </p>
      {open && data.handbook[open] && (
        <blockquote className="section-text">
          <strong>{data.handbook[open].title}.</strong> {data.handbook[open].text}
        </blockquote>
      )}
    </div>
  );
}
