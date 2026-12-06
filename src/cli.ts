import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { AGENT_MODEL } from "./agent.ts";
import { Business } from "./business.ts";
import { Beds24Client } from "./channels/beds24.ts";
import { senderFromEnv } from "./channels/send.ts";
import { sign } from "./channels/whatsapp.ts";
import { alertWebhook } from "./alerts.ts";
import { loadDay, loadOperator, runDay, SAMPLE_APP_SECRET, type Mode } from "./day.ts";
import { Desk } from "./desk.ts";
import { evaluate, formatEval, loadGolden, type FrontdeskReport } from "./eval.ts";
import { exportForConsole, type ConsoleMeta } from "./export.ts";
import { regressions } from "./handrail/eval.ts";
import { anthropicModel, describeModelError } from "./handrail/model.ts";
import type { Step } from "./handrail/ledger.ts";
import { serveDesk } from "./server.ts";
import { createTestModel, TEST_MODEL } from "./test-model.ts";
import { localTime, zonedInstant } from "./time.ts";

const HELP = `frontdesk: AI drafts replies in a guest inbox; a person approves every send

  sample [--through ID]          Run the sample day with the test model (no key). Workspace: sample
  record [--through ID]          Run the sample day with Claude; tapes go to sample/recordings
  replay [--tapes DIR]           Re-run the recorded day from its tapes, no key. Workspace: replay
  eval [--ws NAME] [--gate]      Score a workspace against sample/golden.yaml
  show ID [--ws NAME]            One guest message's run, step by step (ID like m06)
  inbox [--ws NAME]              Conversations, and drafts waiting for a person
  approve ID [--body FILE] [--note TEXT] [--ws NAME]
  reject ID --note TEXT [--ws NAME]
  serve [--ws NAME] [--port N] [--model test]
                                 Console, approvals API and the WhatsApp webhook on 127.0.0.1
  simulate --from PHONE --text TEXT [--name NAME] [--port N]
                                 POST a signed WhatsApp webhook to a running serve
  export [--ws NAME] [--compare NAME] [--out DIR]
                                 JSON for the static console

Workspaces live in .frontdesk/<name> (or $FRONTDESK_HOME). The default is "sample".
sample, recorded and replay hold the sample day. Any other workspace (e.g. --ws live) is a real inbox:
it reads the business from --data DIR (or $FRONTDESK_DATA) and runs on the real clock.`;

const { positionals, values: flags } = parseArgs({
  allowPositionals: true,
  options: {
    ws: { type: "string" },
    through: { type: "string" },
    tapes: { type: "string" },
    gate: { type: "boolean" },
    body: { type: "string" },
    note: { type: "string" },
    port: { type: "string" },
    model: { type: "string" },
    out: { type: "string" },
    compare: { type: "string" },
    from: { type: "string" },
    name: { type: "string" },
    text: { type: "string" },
    data: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SAMPLE = join(ROOT, "sample");
const RECORDINGS = join(SAMPLE, "recordings");
if (existsSync(join(ROOT, ".env"))) process.loadEnvFile(join(ROOT, ".env"));

const [command = "help", arg] = positionals;
const wsDir = (name: string) => resolve(process.env.FRONTDESK_HOME ?? join(ROOT, ".frontdesk"), name);
const usd = (n: number) => `$${n.toFixed(4)}`;

/** A clock the sample runner moves to each event's time. */
function settableClock(start = new Date()) {
  let current = start;
  return { now: () => current, set: (at: Date) => void (current = at) };
}

/** The workspaces that hold the sample day. They use the sample business and the sample day's clock. */
const SAMPLE_WORKSPACES = new Set(["sample", "recorded", "replay"]);
const isSample = (name: string) => SAMPLE_WORKSPACES.has(name);
/** Any other workspace is a real inbox: the business folder from --data (or $FRONTDESK_DATA), and the real clock. */
function businessDir(name: string): string {
  if (isSample(name)) return SAMPLE;
  const dir = flags.data ?? process.env.FRONTDESK_DATA;
  if (!dir)
    throw new Error(
      `Workspace "${name}" is a real inbox and needs --data DIR (or FRONTDESK_DATA): the folder with your business.yaml, bookings.csv, access.yaml and handbook/. The sample business is only for the sample, recorded and replay workspaces.`,
    );
  return resolve(dir);
}

function openDesk(name: string, opts: { fresh?: boolean; now?: () => Date } = {}): Desk {
  const dir = wsDir(name);
  if (!opts.fresh && !existsSync(join(dir, "ledger.sqlite")))
    throw new Error(`No workspace at ${dir}. Run \`npm run sample\` (or replay) first.`);
  return new Desk({
    dir,
    biz: new Business(businessDir(name)),
    fresh: opts.fresh,
    now: opts.now ?? (isSample(name) ? endOfDay : () => new Date()),
  });
}

/** The sample day's last event plus ten minutes: the time the console and the CLI treat as "now". */
function endOfDay(): Date {
  const day = loadDay(SAMPLE);
  const tz = new Business(SAMPLE).config.time_zone;
  return new Date(zonedInstant(day.date, day.events.at(-1)!.at, tz).getTime() + 10 * 60_000);
}

async function main(): Promise<number> {
  switch (command) {
    case "sample":
      return runAll("test", "sample");
    case "record":
      return runAll("record", "recorded");
    case "replay":
      return replay();
    case "eval":
      return runEval(flags.ws ?? "sample");
    case "show":
      return show(need(arg, "show ID"), flags.ws ?? "sample");
    case "inbox":
      return inbox(flags.ws ?? "sample");
    case "approve":
    case "reject": {
      const desk = openDesk(flags.ws ?? "sample");
      const id = need(arg, `${command} ID`);
      const by = process.env.USER ?? "cli";
      const result = await desk.decide(
        id,
        command === "approve"
          ? {
              action: "approve",
              by,
              note: flags.note,
              input: flags.body ? { body: readFileSync(flags.body, "utf8") } : undefined,
            }
          : { action: "reject", by, note: need(flags.note, "reject ID --note TEXT") },
      );
      console.log(`${result.id}: ${result.status}${result.final_input ? " with edits" : ""}`);
      return 0;
    }
    case "serve":
      return serve(flags.ws ?? "sample");
    case "simulate":
      return simulate();
    case "export":
      return exportConsole(flags.ws ?? "sample");
    default:
      console.log(HELP);
      return command === "help" || flags.help ? 0 : 1;
  }
}

async function runAll(mode: Mode, name: string): Promise<number> {
  if (mode === "record" && !process.env.ANTHROPIC_API_KEY) {
    console.error(
      'record needs ANTHROPIC_API_KEY (in .env or the environment). The README\'s "Recording" section says what it costs.',
    );
    return 1;
  }
  const clock = settableClock();
  const desk = openDesk(name, { fresh: true, now: clock.now });
  const day = loadDay(SAMPLE);
  const maxTotal = Number(process.env.FRONTDESK_RECORD_MAX_USD ?? 5);
  const modelId = mode === "test" ? TEST_MODEL : AGENT_MODEL;
  let total = 0;
  const summary = await runDay(desk, day, {
    mode,
    model: mode === "test" ? createTestModel(desk.biz) : anthropicModel(new Anthropic({ maxRetries: 4 })),
    modelId,
    tapes: mode === "record" ? RECORDINGS : join(desk.dir, "tapes"),
    operator: loadOperator(SAMPLE),
    through: flags.through,
    clock,
    onMessage(id, line) {
      console.log(line);
      total = desk.ledger.runs({ agent: "frontdesk" }).reduce((a, r) => a + r.cost_usd, 0);
      if (mode === "record" && total > maxTotal)
        throw new Error(
          `Stopped after ${id}: total spend ${usd(total)} passed FRONTDESK_RECORD_MAX_USD (${maxTotal}).`,
        );
    },
  });
  console.log(
    `\n${summary.messages} messages, ${summary.runs} runs, ${summary.drafts} drafts, ${summary.decided} decided. ${usd(summary.cost_usd)}. Workspace: ${desk.dir}`,
  );
  desk.close();
  return 0;
}

async function replay(): Promise<number> {
  const dir = resolve(flags.tapes ?? RECORDINGS);
  const taped = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl")) : [];
  if (taped.length === 0) {
    console.error(
      `No tapes in ${dir}.\nThe Claude recording lives in sample/recordings (\`npm run record\` writes it; needs ANTHROPIC_API_KEY).\nTo replay the test-model run instead: npm run sample && npm run replay -- --tapes .frontdesk/sample/tapes`,
    );
    return 1;
  }
  const clock = settableClock();
  const desk = openDesk("replay", { fresh: true, now: clock.now });
  const summary = await runDay(desk, loadDay(SAMPLE), {
    mode: "replay",
    modelId: AGENT_MODEL,
    tapes: dir,
    clock,
  });
  console.log(
    `Replayed exactly: ${summary.messages} messages, ${summary.runs} runs, ${summary.drafts} drafts, ${summary.decided} decisions. Recorded cost ${usd(summary.cost_usd)}.`,
  );
  desk.close();
  return 0;
}

function report(desk: Desk, name: string): FrontdeskReport {
  const ids = loadDay(SAMPLE)
    .events.filter((e) => e.kind === "guest")
    .map((e) => (e as { id: string }).id)
    .filter((id) => desk.runFor(id));
  return evaluate(
    desk,
    loadGolden(join(SAMPLE, "golden.yaml")),
    ids,
    describeWorkspace(desk).eval + (name === "replay" ? ", replayed" : ""),
  );
}

async function runEval(name: string): Promise<number> {
  const desk = openDesk(name);
  const r = report(desk, name);
  console.log(formatEval(r));
  writeFileSync(join(desk.dir, "eval.json"), JSON.stringify(r, null, 2));
  if (flags.gate) {
    const baselines = JSON.parse(readFileSync(join(SAMPLE, "baseline.json"), "utf8")) as Record<
      string,
      { passed: number; critical: number }
    >;
    const baseline = baselines[name];
    if (!baseline) {
      console.error(
        `No baseline for workspace ${name}. Add this to sample/baseline.json and commit it:\n  "${name}": { "passed": ${r.summary.passed}, "critical": ${r.summary.critical} }`,
      );
      return 1;
    }
    const worse = regressions(r, baseline);
    if (worse.length) {
      console.error(`\nEval regressed: ${worse.join("; ")}.`);
      return 1;
    }
    console.log(
      `\nNo regression against the baseline (${baseline.passed} passed, ${baseline.critical} critical).`,
    );
  }
  desk.close();
  return 0;
}

function show(id: string, name: string): number {
  const desk = openDesk(name);
  const run = desk.runFor(id);
  if (!run) {
    console.error(`No run for ${id} in workspace ${name}.`);
    return 1;
  }
  const msg = desk.inbox.message(id);
  const conv = desk.inbox.conversation(msg.conversation_id);
  const tz = desk.biz.config.time_zone;
  console.log(
    `${id}  ${localTime(new Date(msg.at), tz)}  ${conv.guest} (${desk.biz.config.channels[conv.channel]!.label})\n> ${msg.text}\n`,
  );
  console.log(
    `${run.model}  ${run.status}  ${run.turns} turns  ${run.tool_calls} tool calls  ${usd(run.cost_usd)}\n`,
  );
  for (const s of desk.ledger.steps(run.id)) {
    const what = s.kind === "model" ? `${s.model} ${s.status}` : `${s.name} ${s.status}`;
    const g = gist(s);
    console.log(
      `${String(s.seq).padStart(3)}  ${s.kind.padEnd(8)} ${what}${s.reason ? `\n       ${s.reason}` : ""}${g ? `\n       > ${g.replace(/\n/g, "\n         ")}` : ""}`,
    );
  }
  desk.close();
  return 0;
}

/** One line (or a short block) on what a step did. */
export function gist(s: Step): string {
  const input = s.input ? (JSON.parse(s.input) as Record<string, unknown>) : {};
  const output = s.output ? (JSON.parse(s.output) as Record<string, unknown>) : {};
  if ("error" in output) return `error: ${String(output.error)}`;
  switch (s.name) {
    case "search_handbook":
      return (
        ((output.sections as Array<{ id: string }> | undefined) ?? []).map((x) => x.id).join(", ") ||
        "no sections"
      );
    case "check_availability":
      return (
        (output.stays as Array<{ name: string; available: boolean; problems?: string[] }> | undefined) ?? []
      )
        .map((x) => `${x.name}: ${x.available ? "open" : (x.problems ?? []).join(" ")}`)
        .join("\n");
    case "quote_stay":
      return String(output.breakdown ?? "");
    case "draft_reply":
      return s.kind === "decision" ? `${s.status} by ${String(input.by ?? "")}` : String(input.body ?? "");
    case "escalate":
      return `${String(input.category)} (${String(input.urgency)}): ${String(input.summary)}`;
    case "no_reply":
      return String(input.why ?? "");
    case "get_access_details":
      return "door code and wifi for the guest's own booking";
    default:
      return s.kind === "model" ? String((output as { text?: string }).text ?? "").slice(0, 200) : "";
  }
}

function inbox(name: string): number {
  const desk = openDesk(name);
  const tz = desk.biz.config.time_zone;
  for (const c of desk.inbox.conversations()) {
    const last = desk.inbox
      .messages(c.id)
      .filter((m) => m.direction !== "note")
      .at(-1);
    console.log(
      `${c.status.padEnd(10)} ${desk.biz.config.channels[c.channel]!.label.padEnd(12)} ${c.guest.padEnd(18)} ${last ? `${localTime(new Date(last.at), tz)} ${last.text.slice(0, 60).replace(/\n/g, " ")}` : ""}`,
    );
  }
  const pending = desk.ledger.approvals({ status: "pending" });
  console.log(`\n${pending.length} drafts waiting:`);
  for (const a of pending) {
    const msg = desk.inbox.messageForRun(a.run_id);
    console.log(
      `  ${a.id}  ${msg?.id ?? "?"}  ${msg ? desk.inbox.conversation(msg.conversation_id).guest : ""}`,
    );
  }
  desk.close();
  return 0;
}

async function serve(name: string): Promise<number> {
  const live = !isSample(name);
  const testModel = flags.model === "test" || (!live && !process.env.ANTHROPIC_API_KEY);
  // The sample's waiting drafts were written on the sample day, so its clock starts at the end of that day.
  const start = endOfDay();
  const offset = live ? 0 : start.getTime() - Date.now();
  const dir = wsDir(name);
  const desk = new Desk({
    dir,
    biz: new Business(businessDir(name)),
    now: () => new Date(Date.now() + offset),
    sender: senderFromEnv(process.env, join(dir, "outbox")),
  });
  if (process.env.ALERT_WEBHOOK_URL) desk.alert = alertWebhook(process.env.ALERT_WEBHOOK_URL, desk.biz);
  // The sample's signing secret is public; it is never accepted on a live inbox or when sending for real.
  const sampleSecretOk = !live && process.env.SEND_MODE !== "live";
  const server = serveDesk({
    desk,
    port: Number(flags.port ?? 4318),
    model: testModel ? createTestModel(desk.biz) : anthropicModel(),
    modelId: testModel ? TEST_MODEL : AGENT_MODEL,
    mode: testModel ? "test" : "live",
    appSecret: process.env.WHATSAPP_APP_SECRET ?? (sampleSecretOk ? SAMPLE_APP_SECRET : undefined),
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN,
    staticDir: join(ROOT, "console/dist"),
    token: process.env.FRONTDESK_TOKEN,
    meta: {
      source: testModel ? "test-model" : live ? "live" : "recorded",
      label: live ? "Live workspace" : describeWorkspace(desk).label,
      live: true,
    },
    day: live ? null : loadDay(SAMPLE),
    report: () => report(desk, name),
    channelManager: process.env.BEDS24_TOKEN
      ? new Beds24Client({ token: process.env.BEDS24_TOKEN })
      : undefined,
    toDeskTime: live ? undefined : (at) => new Date(at.getTime() + offset),
  });
  console.log(`Console   ${server.url}/#token=${server.token}`);
  console.log(
    `Webhook   ${server.url}/webhooks/whatsapp  (${testModel ? "test model, no key" : AGENT_MODEL})`,
  );
  if (!live) console.log(`Clock     starts at the end of the sample day (${start.toISOString()})`);
  if (process.env.ALERT_WEBHOOK_URL) console.log("Alerts    every handoff is posted to ALERT_WEBHOOK_URL");
  return 0;
}

async function simulate(): Promise<number> {
  const from = need(flags.from, "simulate --from PHONE --text TEXT").replace(/\D/g, "");
  const text = need(flags.text, "simulate --from PHONE --text TEXT");
  const port = Number(flags.port ?? 4318);
  const now = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "0",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "12075550100", phone_number_id: "0" },
              contacts: [{ profile: { name: flags.name ?? from }, wa_id: from }],
              messages: [
                {
                  from,
                  id: `wamid.simulated.${now}.${from}`,
                  timestamp: String(now),
                  type: "text",
                  text: { body: text },
                },
              ],
            },
          },
        ],
      },
    ],
  });
  const res = await fetch(`http://127.0.0.1:${port}/webhooks/whatsapp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": sign(body, process.env.WHATSAPP_APP_SECRET ?? SAMPLE_APP_SECRET),
    },
    body,
  });
  console.log(`${res.status} ${await res.text()}`);
  return res.ok ? 0 : 1;
}

async function exportConsole(name: string): Promise<number> {
  const desk = openDesk(name);
  const r = report(desk, name);
  let final: FrontdeskReport = r;
  if (flags.compare) {
    const other = openDesk(flags.compare);
    const o = report(other, flags.compare);
    final = { ...r, compare: { source: o.source, model: o.model, summary: o.summary } };
    other.close();
  }
  const out = flags.out ? resolve(flags.out) : join(ROOT, "console/public/data");
  const { source, label } = describeWorkspace(desk);
  const meta: ConsoleMeta = { source, label, live: false };
  await exportForConsole(desk, loadDay(SAMPLE), out, meta, final);
  console.log(`Wrote ${out}`);
  desk.close();
  return 0;
}

/** What a workspace holds, from the models its runs actually used, never from its name alone. */
function describeWorkspace(desk: Desk): { source: ConsoleMeta["source"]; label: string; eval: string } {
  const runs = desk.ledger.runs({ agent: "frontdesk" });
  const test = runs.some((r) => r.model === TEST_MODEL);
  const replayed = runs.some((r) => r.mode === "replay");
  const live = runs.some((r) => r.mode === "live");
  if (live) return { source: "live", label: "Live workspace", eval: "live workspace" };
  return {
    source: test ? "test-model" : "recorded",
    label: test
      ? `Sample data · test model (deterministic rules, not Claude)${replayed ? ", replayed from tapes" : ""}`
      : `Sample data · recorded Claude run${replayed ? ", replayed from its tapes" : ""}`,
    eval: `sample data, ${test ? "test-model run" : "Claude run"}`,
  };
}

function need(value: string | undefined, usage: string): string {
  if (!value) throw new Error(`Usage: ${usage}`);
  return value;
}

main().then(
  (code) => {
    if (command !== "serve") process.exit(code);
  },
  (error: unknown) => {
    console.error(describeModelError(error));
    process.exit(1);
  },
);
