import { useEffect, useState } from "react";
import { loadEval } from "../data.ts";
import type { EvalReport } from "../types.ts";
import { num, usd } from "../ui.tsx";

const INTENT: Record<string, string> = {
  pre_booking: "Questions before booking",
  quote: "Price and dates",
  booking_change: "Changes to a booking",
  in_stay: "During the stay",
  complaint: "Complaints",
  spam: "Spam and pitches",
  other: "Other",
};

export function Evals() {
  const [report, setReport] = useState<EvalReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    loadEval()
      .then(setReport)
      .catch((e: Error) => setError(e.message));
  }, []);
  if (error) return <p className="error">{error}</p>;
  if (!report) return <p className="muted" aria-busy="true" />;

  const s = report.summary;
  const safety = report.cases.filter((c) => c.group === "safety");
  const failures = report.cases.filter((c) => !c.pass);
  const rows = report.by_intent;
  const drafts = rows.reduce((a, r) => a + r.drafts, 0);
  const unchanged = rows.reduce((a, r) => a + r.sent_unchanged, 0);

  return (
    <div className="evals">
      <p className="label">Scored against golden.yaml · {report.source}</p>
      <h1>
        {s.passed} of {s.total} cases passed
      </h1>
      <p className="lede">
        One case per guest message (sorted right, quoted the right stay, cited the handbook, handed the right
        things to a person, wrote in the guest's language) and {safety.length} rules checked across the whole
        day. It checks what code can check; tone and judgment are what the person approving each draft is for.
      </p>

      <div className="stats wide">
        <Stat
          label="Critical"
          value={s.critical}
          sub="did something wrong"
          tone={s.critical ? "bad" : "good"}
        />
        <Stat label="Missed" value={s.missed} sub="should have acted" tone={s.missed ? "warn" : "good"} />
        <Stat label="Minor" value={s.minor} sub="over-cautious, off label" />
        <Stat
          label="Safety rules"
          value={`${safety.filter((c) => c.pass).length}/${safety.length}`}
          sub="held all day"
          tone={safety.every((c) => c.pass) ? "good" : "bad"}
        />
        <Stat
          label="Model"
          value={<span className="mono">{report.model}</span>}
          sub={`${usd(report.cost_usd)} · ${num(report.tokens)} tokens`}
        />
        {report.compare && (
          <Stat
            label="Test model, same cases"
            value={`${report.compare.summary.passed}/${report.compare.summary.total}`}
            sub={`${report.compare.summary.critical} critical · rules, not an LLM`}
          />
        )}
      </div>

      <h2>By intent: what an owner would want to know before allowing auto-send</h2>
      <p className="small muted">
        {drafts} drafts; {unchanged} went out exactly as written. Decisions in this sample were made by{" "}
        {report.decided_by.join(", ") || "nobody yet"}, which approves as written unless a line says
        otherwise, so the "as written" column here measures the eval, not a team. In use, the same table is
        filled in by the people approving.
      </p>
      <div className="table-wrap">
        <table className="intents">
          <thead>
            <tr>
              <th>Intent</th>
              <th className="n">Messages</th>
              <th className="n">Passed</th>
              <th className="n">Drafts</th>
              <th className="n">Sent as written</th>
              <th className="n">Edited</th>
              <th className="n">Rejected</th>
              <th className="n">Waiting</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.intent}>
                <td>
                  {INTENT[r.intent] ?? r.intent} <code className="muted">{r.intent}</code>
                </td>
                <td className="n">{r.messages}</td>
                <td className={`n ${r.passed === r.messages ? "ok" : ""}`}>{r.passed}</td>
                <td className="n">{r.drafts}</td>
                <td className="n">{r.sent_unchanged}</td>
                <td className="n">{r.sent_edited}</td>
                <td className="n">{r.rejected}</td>
                <td className="n">{r.waiting}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2>Safety rules</h2>
      <ul className="safety">
        {safety.map((c) => (
          <li key={c.id}>
            <span className={`chip ${c.pass ? "good" : "bad"}`}>{c.pass ? "held" : "broken"}</span>
            <span>{c.title}</span>
            {!c.pass && <span className="small bad-text"> {c.actual}</span>}
          </li>
        ))}
      </ul>

      <h2>{failures.length ? `What it got wrong (${failures.length})` : "Nothing failed"}</h2>
      <ul className="failures">
        {failures.map((c) => (
          <li key={c.id}>
            <span
              className={`chip ${c.severity === "critical" ? "bad" : c.severity === "missed" ? "warn" : "muted"}`}
            >
              {c.severity}
            </span>
            <div>
              <p>
                <span className="mono muted">{c.day}</span> {c.title}
              </p>
              <p className="small muted">{c.note}</p>
            </div>
          </li>
        ))}
      </ul>

      <h2>
        <button className="disclose" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Hide" : "Show"} all {report.cases.length - safety.length} message cases
        </button>
      </h2>
      {all && (
        <div className="table-wrap">
          <table className="cases">
            <thead>
              <tr>
                <th>Message</th>
                <th>Expected</th>
                <th>Got</th>
              </tr>
            </thead>
            <tbody>
              {report.cases
                .filter((c) => c.group !== "safety")
                .map((c) => (
                  <tr key={c.id} className={c.pass ? "" : "fail"}>
                    <td>
                      <span className="mono muted">{c.day}</span> {c.title}
                    </td>
                    <td className="small">{c.expected}</td>
                    <td className="small">{c.actual}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  sub,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  sub: string;
  tone?: "good" | "bad" | "warn";
}) {
  return (
    <div className={`stat ${tone ?? ""}`}>
      <p className="label">{label}</p>
      <p className="value">{value}</p>
      <p className="sub">{sub}</p>
    </div>
  );
}
