import { test } from "node:test";
import assert from "node:assert/strict";
import { createSoftNudge } from "../soft-nudge-runtime.ts";
import { softNudgeKey } from "../soft-nudge.ts";

const bar = (id, steps, state = "running", extra = {}) => ({
  id, title: id, kind: "plan", state, createdAt: 1, updatedAt: 1,
  stages: [{ name: "Stage", steps: steps.map((status, index) => ({ title: `${id}-${index}`, status })) }],
  ...extra,
});

const waitFor = async (condition, what = "condition", ms = 2000) => {
  const until = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

function harness({ bars = [], thread = {}, events = [], settings = {}, onSend } = {}) {
  const kv = new Map();
  const sent = [];
  const admissions = [];
  const published = [];
  const lanes = new Map();
  const current = { id: "t1", parentThreadId: null, originPluginId: null, lifecycleOwnerThreadId: null,
    archivedAt: null, deletedAt: null, status: "idle",
    queuedMessageCount: 0, activeBackgroundAgentCount: 0, ...thread };
  let storedBars = bars;
  let soft;
  const bb = {
    pluginId: "plan-progress-test",
    log: { warn() {}, info() {}, debug() {}, error() {} },
    realtime: { publish: (event, payload) => published.push({ event, payload }) },
    storage: { kv: {
      get: async (key) => kv.get(key),
      set: async (key, value) => { kv.set(key, value); },
      delete: async (key) => { kv.delete(key); },
      list: async () => [...kv.keys()],
    } },
    sdk: { threads: {
      get: async () => current,
      queuedMessages: { list: async () => [], delete: async () => ({}) },
      interactions: { list: async () => [] },
      listRunning: async () => [],
      experimental_listDescendants: async () => ({ threads: [] }),
      events: { list: async () => events },
      send: async (args) => {
        sent.push(args);
        if (onSend) await onSend(args, current);
        const decision = soft.admit({ thread: current, queuedMessages: [], attempt: "start-turn",
          experimental_submission: args.pluginSubmission ?? null });
        admissions.push(decision);
        if (decision.action === "reject") throw new Error(decision.message);
        return { delivery: "sent", ok: true };
      },
    } },
  };
  soft = createSoftNudge({ bb,
    config: async () => ({ enabled: true, delaySeconds: 0, maxAttempts: 2, subthreads: true, ...settings }),
    readBars: async () => storedBars,
    writeBars: async (_threadId, next) => { storedBars = next; },
    serial: (threadId, task) => {
      const run = (lanes.get(threadId) ?? Promise.resolve()).then(task, task);
      lanes.set(threadId, run.catch(() => undefined));
      return run;
    },
  });
  return { soft, current, kv, sent, admissions, published, bars: () => storedBars };
}

test("an idle root thread with an open plan gets one agent-only check-in; attempts are saved", async () => {
  const h = harness({ bars: [bar("a", ["active", "pending"])] });
  h.soft.noteIdle(h.current);
  await waitFor(() => h.sent.length === 1, "the check-in");
  const message = h.sent[0];
  assert.equal(message.mode, "start");
  assert.equal(message.input[0].visibility, "agent-only");
  assert.match(message.input[0].text, /re-read your plan/);
  assert.match(message.input[0].text, /Open plan: a - 0\/2 steps done/);
  await waitFor(() => h.kv.get(softNudgeKey("t1"))?.attempts === 1, "the saved attempt");
  assert.deepEqual(h.admissions, [{ action: "proceed" }]);
});

test("a second idle turn checks again; a third pauses until the plan changes", async () => {
  const h = harness({ bars: [bar("a", ["active", "pending"])] });
  h.soft.noteIdle(h.current);
  await waitFor(() => h.sent.length === 1, "first");
  h.soft.noteIdle(h.current);
  await waitFor(() => h.sent.length === 2, "second");
  h.soft.noteIdle(h.current);
  await waitFor(() => h.kv.get(softNudgeKey("t1"))?.paused?.reason === "limit", "the pause");
  assert.equal(h.sent.length, 2);
  const status = await h.soft.status("t1");
  assert.equal(status.phase, "paused");
  assert.equal(status.reason, "limit");
  // a real plan change starts the budget over
  h.bars().splice(0, 1, bar("a", ["done", "active"]));
  h.soft.noteIdle(h.current);
  await waitFor(() => h.sent.length === 3, "after progress");
});

test("a restarted plugin reads the saved pause and does not send again", async () => {
  const h = harness({ bars: [bar("a", ["active"])] });
  h.soft.noteIdle(h.current);
  await waitFor(() => h.sent.length === 1, "first");
  h.soft.noteIdle(h.current);
  await waitFor(() => h.sent.length === 2, "second");
  h.soft.noteIdle(h.current);
  await waitFor(() => h.kv.get(softNudgeKey("t1"))?.paused?.reason === "limit", "the pause");
  // a new process over the same storage
  const restarted = harness({ bars: [bar("a", ["active"])] });
  for (const [key, value] of h.kv) restarted.kv.set(key, value);
  assert.equal((await restarted.soft.status("t1")).phase, "paused");
  restarted.soft.noteIdle(restarted.current);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(restarted.sent.length, 0);
});

test("a question, an error, a hidden plan or a running thread sends nothing", async () => {
  for (const bars of [[bar("a", ["active"], "needs_input")], [bar("a", ["error"], "error")],
    [bar("a", ["active"], "running", { hidden: "manual" })]]) {
    const h = harness({ bars });
    h.soft.noteIdle(h.current);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(h.sent.length, 0, JSON.stringify(bars));
  }
  const busy = harness({ bars: [bar("a", ["active"])], thread: { status: "active" } });
  busy.soft.noteIdle(busy.current);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(busy.sent.length, 0);
});

test("a manual Stop pauses the checks until a human writes again", async () => {
  const stopEvents = [
    { seq: 1, createdAt: 100, type: "client/turn/requested", data: { requestId: "r1", initiator: "user", senderThreadId: null, input: [{ type: "text", text: "go" }] } },
    { seq: 2, createdAt: 110, type: "turn/input/accepted", data: { clientRequestId: "r1" } },
    { seq: 3, createdAt: 200, type: "system/thread/interrupted", data: { reason: "manual-stop" } },
  ];
  const h = harness({ bars: [bar("a", ["active"])], events: stopEvents });
  h.soft.noteIdle(h.current);
  await waitFor(() => h.kv.get(softNudgeKey("t1"))?.paused?.reason === "stopped", "the stop pause");
  assert.equal(h.sent.length, 0);
  const afterHuman = [...stopEvents,
    { seq: 4, createdAt: 300, type: "client/turn/requested", data: { requestId: "r2", initiator: "user", senderThreadId: null, input: [{ type: "text", text: "again" }] } },
    { seq: 5, createdAt: 310, type: "turn/input/accepted", data: { clientRequestId: "r2" } }];
  const h2 = harness({ bars: [bar("a", ["active"])], events: afterHuman });
  h2.soft.noteIdle(h2.current);
  await waitFor(() => h2.sent.length === 1, "the check-in after a human message");
});

test("the dispatch checkpoint refuses a check-in once the thread moved on", async () => {
  const h = harness({ bars: [bar("a", ["active"])], onSend: async (_args, thread) => { thread.status = "active"; } });
  h.soft.noteIdle(h.current);
  await waitFor(() => h.admissions.length === 1, "the admission");
  assert.equal(h.admissions[0].action, "reject");
  assert.equal(h.sent.length, 1);
  // the rejected send consumed no attempt
  await waitFor(() => h.kv.get(softNudgeKey("t1"))?.lastSkip !== null && h.kv.get(softNudgeKey("t1"))?.lastSkip !== undefined, "the skip reason");
  assert.equal(h.kv.get(softNudgeKey("t1")).attempts, 0);
});

test("a new run before the delay fires cancels the pending check", async () => {
  const h = harness({ bars: [bar("a", ["active"])] });
  h.soft.noteIdle(h.current);
  h.soft.noteActive("t1");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.sent.length, 0);
});

test("all steps done but the bar still running is repaired to done without a message", async () => {
  const h = harness({ bars: [bar("a", ["done", "skipped"], "running")] });
  h.soft.noteIdle(h.current);
  await waitFor(() => h.bars()[0].state === "done", "the repair");
  assert.equal(h.sent.length, 0);
  assert.equal(typeof h.bars()[0].endedAt, "number");
});

test("a subthread is checked too", async () => {
  const h = harness({ bars: [bar("a", ["active"])], thread: { id: "child", parentThreadId: "root" } });
  h.soft.noteIdle(h.current);
  await waitFor(() => h.sent.length === 1, "the subthread check-in");
});

test("a workflow step thread is never checked", async () => {
  const h = harness({ bars: [bar("a", ["active"])],
    thread: { id: "step", parentThreadId: "owner", originPluginId: "workflows", lifecycleOwnerThreadId: "owner" } });
  h.soft.noteIdle(h.current);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.sent.length, 0);
  assert.equal((await h.soft.status("step")).phase, "idle");
});

test("subthreads can be turned off, keeping the root behaviour", async () => {
  const h = harness({ bars: [bar("a", ["active"])], settings: { subthreads: false },
    thread: { id: "child", parentThreadId: "root" } });
  h.soft.noteIdle(h.current);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(h.sent.length, 0);
  // the root still works with the same setting
  const root = harness({ bars: [bar("a", ["active"])], settings: { subthreads: false } });
  root.soft.noteIdle(root.current);
  await waitFor(() => root.sent.length === 1, "the root check-in");
});
