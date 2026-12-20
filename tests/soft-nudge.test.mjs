import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assess,
  completePlans,
  emptyRecord,
  normalizeConfig,
  normalizeRecord,
  openPlans,
  planSignature,
  repairBars,
  softNudgePrompt,
  statusOf,
} from "../soft-nudge.ts";

// A visible running plan with one stage; statuses as given.
const bar = (id, steps, state = "running", extra = {}) => ({
  id, title: id, kind: "plan", state, createdAt: 1, updatedAt: 1,
  stages: [{ name: "Stage", steps: steps.map((status, index) => ({ title: `${id}-${index}`, status })) }],
  ...extra,
});

const inputs = (over = {}) => ({ now: 1000, enabled: true, maxAttempts: 2, threadIdle: true,
  subthreadAllowed: true, workflowOwned: false,
  queuedMessages: 0, pendingInteractions: 0, runningChildren: 0,
  lastHumanAt: null, lastManualStopAt: null, bars: [], ...over });

test("no plans, or only closed plans, never nudges", () => {
  assert.equal(assess(emptyRecord(), inputs()).kind, "idle");
  const done = assess(emptyRecord(), inputs({ bars: [bar("a", ["done", "skipped"], "done")] }));
  assert.equal(done.kind, "idle");
});

test("a running plan with work left is nudged, and the signature names the plan", () => {
  const decision = assess(emptyRecord(), inputs({ bars: [bar("a", ["done", "active", "pending"])] }));
  assert.equal(decision.kind, "nudge");
  assert.match(decision.signature, /^a:running:dap$/);
});

test("every step finished but the bar still running: repaired to done instead of nudged", () => {
  const bars = [bar("a", ["done", "skipped"], "running")];
  assert.deepEqual(completePlans(bars).map(b => b.id), ["a"]);
  assert.equal(openPlans(bars).length, 0);
  const decision = assess(emptyRecord(), inputs({ bars }));
  assert.equal(decision.kind, "complete");
  assert.deepEqual(decision.barIds, ["a"]);
});

test("a plan with no steps is open, not complete", () => {
  const bars = [bar("a", [], "running")];
  assert.equal(completePlans(bars).length, 0);
  assert.equal(openPlans(bars).length, 1);
  assert.equal(assess(emptyRecord(), inputs({ bars })).kind, "nudge");
});

test("the repair re-checks the fresh bars: a newer state is never overwritten", () => {
  assert.equal(repairBars([bar("a", ["done"], "running")], ["a"], 10)[0].state, "done");
  // someone closed or reopened it after the snapshot: leave it alone
  assert.equal(repairBars([bar("a", ["done"], "done")], ["a"], 10), null);
  assert.equal(repairBars([bar("a", ["active"], "running")], ["a"], 10), null);
  assert.equal(repairBars([bar("a", ["done"], "running", { hidden: "manual" })], ["b"], 10), null);
});

test("a subthread is checked like a root; workflow steps and subthreads-off are not", () => {
  const bars = [bar("a", ["active", "pending"])];
  // a subthread with check-ins on: same decision as a root
  assert.equal(assess(emptyRecord(), inputs({ bars })).kind, "nudge");
  // workflow-owned: no message, and not even the stale-bar repair
  const workflow = assess(emptyRecord(), inputs({ bars: [bar("a", ["done"], "running")], workflowOwned: true }));
  assert.equal(workflow.kind, "idle");
  assert.equal(workflow.reason, "workflow");
  // subthreads turned off: nothing happens there
  const off = assess(emptyRecord(), inputs({ bars, subthreadAllowed: false }));
  assert.equal(off.kind, "idle");
  assert.equal(off.reason, "subthread");
});

test("questions and errors block the check-in", () => {
  assert.equal(assess(emptyRecord(), inputs({ bars: [bar("a", ["active"], "needs_input")] })).reason, "needs_input");
  assert.equal(assess(emptyRecord(), inputs({ bars: [bar("a", ["error", "pending"], "error")] })).reason, "error");
  // one error bar is enough, even next to a healthy one
  const mixed = assess(emptyRecord(), inputs({ bars: [bar("a", ["active"]), bar("b", ["pending"], "error")] }));
  assert.equal(mixed.kind, "idle");
  assert.equal(mixed.reason, "error");
});

test("a busy or running thread is left alone", () => {
  for (const over of [{ threadIdle: false, reason: "not_idle" },
    { queuedMessages: 1, reason: "busy" }, { pendingInteractions: 1, reason: "busy" }, { runningChildren: 1, reason: "busy" }]) {
    const { reason, ...rest } = over;
    const decision = assess(emptyRecord(), inputs({ bars: [bar("a", ["active"])], ...rest }));
    assert.equal(decision.kind, "idle");
    assert.equal(decision.reason, reason);
  }
});

test("two check-ins in a row pause; a real plan change resets the budget", () => {
  const bars = [bar("a", ["active", "pending"])];
  const first = assess(emptyRecord(), inputs({ bars }));
  const afterOne = { ...first.record, attempts: 1, lastAttemptAt: 900, signature: first.signature };
  const second = assess(afterOne, inputs({ bars }));
  assert.equal(second.kind, "nudge");
  const afterTwo = { ...second.record, attempts: 2, lastAttemptAt: 950, signature: second.signature };
  const third = assess(afterTwo, inputs({ bars }));
  assert.equal(third.kind, "paused");
  assert.equal(third.reason, "limit");
  // the model moved a step: the budget starts over
  const progressed = assess(third.record, inputs({ bars: [bar("a", ["done", "active"])] }));
  assert.equal(progressed.kind, "nudge");
  assert.equal(progressed.record.attempts, 0);
  assert.equal(progressed.record.paused, null);
});

test("a note or a bare updatedAt bump does not reset the budget", () => {
  const record = { ...emptyRecord(), attempts: 2, lastAttemptAt: 950, signature: "a:running:ap", paused: { reason: "limit", at: 950 } };
  const noted = bar("a", ["active", "pending"], "running", { updatedAt: 5000, note: "still going" });
  assert.equal(assess(record, inputs({ bars: [noted] })).kind, "paused");
});

test("a human message resets the budget and a Stop pause", () => {
  const record = { ...emptyRecord(), attempts: 2, lastAttemptAt: 500, signature: "a:running:ap", paused: { reason: "stopped", at: 700 } };
  const bars = [bar("a", ["active", "pending"])];
  assert.equal(assess(record, inputs({ bars, lastManualStopAt: 700 })).kind, "paused");
  const answered = assess(record, inputs({ bars, lastManualStopAt: 700, lastHumanAt: 800 }));
  assert.equal(answered.kind, "nudge");
  assert.equal(answered.record.attempts, 0);
});

test("a manual Stop pauses until the next human message, even if the plan changes", () => {
  const stopped = assess(emptyRecord(), inputs({ bars: [bar("a", ["active"])], lastManualStopAt: 900 }));
  assert.equal(stopped.kind, "paused");
  assert.equal(stopped.reason, "stopped");
  const changed = assess(stopped.record, inputs({ bars: [bar("a", ["done", "active"])], lastManualStopAt: 900 }));
  assert.equal(changed.kind, "paused");
  assert.equal(changed.reason, "stopped");
  const resumed = assess(stopped.record, inputs({ bars: [bar("a", ["active"])], lastManualStopAt: 900, lastHumanAt: 950 }));
  assert.equal(resumed.kind, "nudge");
});

test("hidden plans are out of view and out of the feature", () => {
  const hidden = bar("a", ["active"], "running", { hidden: "manual" });
  assert.equal(openPlans([hidden]).length, 0);
  assert.equal(assess(emptyRecord(), inputs({ bars: [hidden] })).kind, "idle");
});

test("the signature tracks states and step statuses, not titles or timestamps", () => {
  const one = bar("a", ["done", "active"], "running", { updatedAt: 1 });
  const same = bar("a", ["done", "active"], "running", { updatedAt: 99, title: "renamed" });
  assert.equal(planSignature([one]), planSignature([same]));
  assert.notEqual(planSignature([one]), planSignature([bar("a", ["done", "done"], "running")]));
  assert.notEqual(planSignature([one]), planSignature([bar("a", ["done", "active"], "needs_input")]));
  // hiding a finished bar is not a plan change
  const finished = bar("b", ["done"], "done");
  assert.equal(planSignature([one, finished]), planSignature([one, { ...finished, hidden: "auto" }]));
});

test("disabled is off; the status only shows a pause while a plan is open", () => {
  const decision = assess(emptyRecord(), inputs({ enabled: false, bars: [bar("a", ["active"])] }));
  assert.equal(decision.kind, "off");
  const paused = { ...emptyRecord(), attempts: 2, paused: { reason: "limit", at: 1 } };
  assert.equal(statusOf(paused, { enabled: true, maxAttempts: 2, dueAt: null, open: 1 }).phase, "paused");
  assert.equal(statusOf(paused, { enabled: true, maxAttempts: 2, dueAt: null, open: 0 }).phase, "idle");
  assert.equal(statusOf(paused, { enabled: true, maxAttempts: 2, dueAt: 5000, open: 1 }).phase, "waiting");
  assert.equal(statusOf(paused, { enabled: false, maxAttempts: 2, dueAt: 5000, open: 1 }).phase, "off");
});

test("settings are clamped and saved state is read defensively", () => {
  assert.deepEqual(normalizeConfig({ enabled: false, delaySeconds: -5, maxAttempts: 99, subthreads: false }),
    { enabled: false, delaySeconds: 0, maxAttempts: 5, subthreads: false });
  assert.deepEqual(normalizeConfig(undefined), { enabled: true, delaySeconds: 15, maxAttempts: 2, subthreads: true });
  assert.deepEqual(normalizeRecord(undefined), emptyRecord());
  assert.deepEqual(normalizeRecord({ attempts: -3, paused: { reason: "nope", at: 2 } }),
    { ...emptyRecord() });
  assert.deepEqual(normalizeRecord("garbage"), emptyRecord());
});

test("the prompt asks for one of three endings and names no ids", () => {
  const prompt = softNudgePrompt([bar("a", ["active"])]);
  assert.doesNotMatch(prompt, /threadId|BB\/|plan_progress/i);
  assert.match(prompt, /unfinished/);
  assert.match(prompt, /mark the plan done/);
  assert.match(prompt, /waiting on me/);
});

test("one plan: title, done counter, open steps only, active first", () => {
  const prompt = softNudgePrompt([bar("auth", ["done", "pending", "active", "error"])]);
  assert.match(prompt, /^Before stopping: re-read your plan and what you did\./);
  assert.match(prompt, /Open plan: auth - 1\/4 steps done\. Open steps:/);
  // the finished first step is counted, not listed
  assert.doesNotMatch(prompt, /auth-0/);
  const line = prompt.split("\n").find((row) => row.startsWith("Open plan:"));
  assert.match(line, /\[Stage\] auth-2 \(active\); \[Stage\] auth-3 \(error\); \[Stage\] auth-1 \(pending\)\.$/);
});

test("several plans, at most three, then a count of the rest", () => {
  const prompt = softNudgePrompt([bar("a", ["active"]), bar("b", ["pending"]), bar("c", ["active"]), bar("d", ["active"])]);
  for (const id of ["a", "b", "c"]) assert.match(prompt, new RegExp(`Open plan: ${id} `));
  assert.doesNotMatch(prompt, /Open plan: d /);
  assert.match(prompt, /…and 1 more open plan\./);
  assert.ok(prompt.split("\n").length <= 40);
});

test("only running, visible plans are described", () => {
  const prompt = softNudgePrompt([
    bar("done", ["done"], "done"),
    bar("hidden", ["active"], "running", { hidden: "manual" }),
    bar("asked", ["active"], "needs_input"),
    bar("live", ["active"]),
  ]);
  assert.match(prompt, /Open plan: live /);
  for (const id of ["done", "hidden", "asked"]) assert.doesNotMatch(prompt, new RegExp(`Open plan: ${id} `));
});

test("a plan without steps says so", () => {
  assert.match(softNudgePrompt([bar("empty", [])]), /Open plan: empty - no steps recorded\./);
});

test("open steps are capped per plan, and a long list is cut with a count", () => {
  const many = bar("many", Array.from({ length: 20 }, () => "pending"));
  const prompt = softNudgePrompt([many]);
  assert.match(prompt, /…and 8 more steps/);
  // 12 listed, 8 left
  assert.equal((prompt.match(/\(pending\)/g) ?? []).length, 12);
  const long = { id: "long", title: "Long", kind: "plan", state: "running", createdAt: 1, updatedAt: 1,
    stages: [{ name: "S", steps: Array.from({ length: 20 }, (_, i) => ({ title: `step ${i} ${"x".repeat(100)}`, status: "pending" })) }] };
  const cut = softNudgePrompt([long]);
  assert.match(cut, /…and \d+ more steps/);
  assert.ok(cut.split("\n").every((line) => line.length < 700));
});
