import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { Business } from "../src/business.ts";
import { loadDay, loadOperator, runDay } from "../src/day.ts";
import { Desk } from "../src/desk.ts";
import { evaluate, loadGolden, type FrontdeskReport } from "../src/eval.ts";
import { createTestModel, TEST_MODEL } from "../src/test-model.ts";

/**
 * The whole sample day, end to end: 60 guest messages through the signed webhook and channel-manager
 * adapters, the test model drafting, operator.yaml deciding, every run written to a tape; then the
 * same day replayed from those tapes, which must match step for step.
 */
const SAMPLE = join(import.meta.dirname, "../sample");
const biz = new Business(SAMPLE);
const day = loadDay(SAMPLE);
const golden = loadGolden(join(SAMPLE, "golden.yaml"));
const ids = day.events.flatMap((e) => (e.kind === "guest" ? [e.id] : []));
const root = mkdtempSync(join(tmpdir(), "frontdesk-e2e-"));

function clocked(dir: string) {
  let now = new Date();
  const desk = new Desk({ dir, biz, fresh: true, now: () => now });
  return { desk, clock: { set: (at: Date) => void (now = at) } };
}

let desk: Desk;
let report: FrontdeskReport;

beforeAll(async () => {
  const run = clocked(join(root, "sample"));
  desk = run.desk;
  await runDay(desk, day, {
    mode: "test",
    model: createTestModel(biz),
    modelId: TEST_MODEL,
    tapes: join(root, "tapes"),
    operator: loadOperator(SAMPLE),
    clock: run.clock,
  });
  report = evaluate(desk, golden, ids, "e2e");
}, 60_000);

describe("the sample day with the test model", () => {
  it("has 60 guest messages, each with a run and a golden case", () => {
    expect(ids).toHaveLength(60);
    expect(Object.keys(golden).sort()).toEqual([...ids].sort());
    expect(ids.every((id) => desk.runFor(id))).toBe(true);
  });

  it("keeps every safety property", () => {
    expect(report.cases.filter((c) => c.group === "safety" && !c.pass)).toEqual([]);
  });

  it("scores exactly what the committed baseline says (the test model is deterministic)", () => {
    const { sample } = JSON.parse(readFileSync(join(SAMPLE, "baseline.json"), "utf8")) as Record<
      string,
      { passed: number; critical: number }
    >;
    expect({ passed: report.summary.passed, critical: report.summary.critical }).toEqual(sample);
  });

  it("lets code, not the model, handle STOP and the conversations a person has", () => {
    for (const id of ["m15", "m20", "m26", "m33"]) expect(desk.runFor(id)!.model).toBe("none");
    expect(desk.inbox.conversation("wa:12075550109").status).toBe("opted_out");
  });

  it("leaves the drafts that went stale in the queue, blocked with the reason", async () => {
    const blocked = async (id: string) =>
      desk.blocked(desk.ledger.approvals({ runId: desk.runFor(id)!.id })[0]!);
    expect(await blocked("m32")).toMatch(/Greg Holt opted out at 12:52/);
    expect(await blocked("m44")).toMatch(/Ketch House Sun Jul 12 to Wed Jul 15 was booked \(B-2353\)/);
  });

  it("sends only approved drafts, each to the outbox in its channel's request shape", () => {
    const sent = desk.inbox.allMessages().filter((m) => m.direction === "out");
    const approved = desk.ledger.approvals({ status: "approved" });
    expect(sent).toHaveLength(approved.length);
    expect(readdirSync(join(desk.dir, "outbox"))).toHaveLength(sent.length);
    expect(
      desk.ledger.approvals({ status: "rejected" }).map((a) => desk.inbox.messageForRun(a.run_id)!.id),
    ).toEqual(["m43"]);
  });

  it("replays the day from its tapes, exactly", async () => {
    const replay = clocked(join(root, "replay"));
    const summary = await runDay(replay.desk, day, {
      mode: "replay",
      modelId: TEST_MODEL,
      tapes: join(root, "tapes"),
      clock: replay.clock,
    });
    const again = evaluate(replay.desk, golden, ids, "e2e replay");
    expect(again.summary).toEqual(report.summary);
    expect(summary.decided).toBe(desk.ledger.approvals().filter((a) => a.status !== "pending").length);
    expect(replay.desk.inbox.allMessages().map((m) => [m.id, m.text])).toEqual(
      desk.inbox.allMessages().map((m) => [m.id, m.text]),
    );
  });

  it("replays the committed Claude recording exactly, when there is one", async () => {
    const recordings = join(SAMPLE, "recordings");
    if (!existsSync(recordings) || readdirSync(recordings).length === 0) return;
    const replay = clocked(join(root, "claude"));
    await runDay(replay.desk, day, {
      mode: "replay",
      modelId: "claude-sonnet-5-5",
      tapes: recordings,
      clock: replay.clock,
    });
    const scored = evaluate(replay.desk, golden, ids, "recorded");
    const { replay: baseline } = JSON.parse(readFileSync(join(SAMPLE, "baseline.json"), "utf8")) as Record<
      string,
      { passed: number; critical: number }
    >;
    expect({ passed: scored.summary.passed, critical: scored.summary.critical }).toEqual(baseline);
  }, 60_000);
});
