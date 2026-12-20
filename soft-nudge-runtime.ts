// The BB side of soft check-ins: schedules one check after a root thread turns
// idle, re-checks every gate right before the send, and keeps the attempt
// budget in the plugin's KV storage. The decisions themselves live in
// soft-nudge.ts, which has no BB dependency.
import type { BbPluginApi, MessageDispatchHookContext, MessageDispatchHookDecision } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import type { Bar } from "./engine.ts";
import { acceptedHumanRequests, type EvidenceEvent } from "./evidence.ts";
import {
  assess,
  emptyRecord,
  isWorkflowThread,
  normalizeConfig,
  normalizeRecord,
  openPlans,
  repairBars,
  SOFT_NUDGE_CHANGED,
  softNudgePrompt,
  softNudgeKey,
  statusOf,
  visibleBars,
  WORKFLOWS_PLUGIN_ID,
  type SoftNudgeConfig,
  type SoftNudgeRecord,
  type SoftNudgeStatus,
} from "./soft-nudge.ts";

export interface SoftNudgeOptions {
  bb: BbPluginApi;
  config(): Promise<Partial<SoftNudgeConfig>>;
  readBars(threadId: string): Promise<Bar[]>;
  writeBars(threadId: string, bars: Bar[]): Promise<void>;
  /** The server's per-thread write lane, shared with the plan tool. */
  serial<T>(threadId: string, task: () => Promise<T>): Promise<T>;
}

export interface SoftNudge {
  /** A thread turned idle: schedule one check after the delay (workflow steps and, when off, subthreads excepted). */
  noteIdle(thread: { id: string; parentThreadId: string | null; originPluginId?: string | null }): void;
  /** A turn started (or is starting): the pending check is pointless. */
  noteActive(threadId: string): void;
  /** Bars changed: cancel a pending check; the next idle decides again. */
  notePlanChange(threadId: string): void;
  /** An approval or question appeared: cancel a pending check. */
  noteInteraction(threadId: string): void;
  noteDeleted(threadId: string): void;
  status(threadId: string): Promise<SoftNudgeStatus>;
  /** The message.dispatch admission check for our own check-in. */
  admit(context: MessageDispatchHookContext): MessageDispatchHookDecision;
  dispose(): void;
}

interface Timer {
  generation: number;
  dueAt: number;
  handle: ReturnType<typeof setTimeout>;
}

export function createSoftNudge(options: SoftNudgeOptions): SoftNudge {
  const { bb } = options;
  const records = new Map<string, SoftNudgeRecord>();
  const loading = new Map<string, Promise<SoftNudgeRecord>>();
  const writes = new Map<string, Promise<unknown>>();
  const timers = new Map<string, Timer>();
  const generations = new Map<string, number>();
  const evaluations = new Map<string, Promise<void>>();
  /** Threads deleted in this process: never write their state back. */
  const gone = new Set<string>();
  /** A sent check-in may be admitted once, right after we send it. */
  const admittable = new Map<string, { threadId: string; until: number }>();
  let disposed = false;

  const log = (message: string) => bb.log.warn(`Plan Progress soft check-in: ${message}`);
  const publish = (threadId: string) => bb.realtime.publish(SOFT_NUDGE_CHANGED, { threadId });
  const bump = (threadId: string): number => {
    const next = (generations.get(threadId) ?? 0) + 1;
    generations.set(threadId, next);
    return next;
  };

  async function load(threadId: string): Promise<SoftNudgeRecord> {
    if (gone.has(threadId)) return emptyRecord();
    const saved = records.get(threadId);
    if (saved) return saved;
    const busy = loading.get(threadId);
    if (busy) return busy;
    const run = (async () => {
      let stored: unknown;
      try { stored = await bb.storage.kv.get<unknown>(softNudgeKey(threadId)); } catch { stored = undefined; }
      const record = normalizeRecord(stored);
      records.set(threadId, record);
      return record;
    })().finally(() => loading.delete(threadId));
    loading.set(threadId, run);
    return run;
  }

  function persist(threadId: string, record: SoftNudgeRecord): Promise<void> {
    records.set(threadId, record);
    if (gone.has(threadId)) return Promise.resolve();
    const previous = writes.get(threadId) ?? Promise.resolve();
    const run = previous.then(() => bb.storage.kv.set(softNudgeKey(threadId), record));
    writes.set(threadId, run.catch(() => undefined));
    return run.catch((error) => { log(`state not saved for ${threadId}: ${String(error)}`); });
  }

  function stop(threadId: string): boolean {
    bump(threadId);
    const timer = timers.get(threadId);
    if (!timer) return false;
    clearTimeout(timer.handle);
    timers.delete(threadId);
    publish(threadId);
    return true;
  }

  function schedule(threadId: string, delaySeconds: number, generation: number): void {
    if (disposed || generation !== generations.get(threadId)) return;
    const dueAt = Date.now() + delaySeconds * 1000;
    const handle = setTimeout(() => {
      const current = timers.get(threadId);
      if (!current || current.generation !== generation) return;
      timers.delete(threadId);
      void evaluate(threadId);
    }, delaySeconds * 1000);
    timers.set(threadId, { generation, dueAt, handle });
    publish(threadId);
  }

  async function scheduleFor(threadId: string, parentThreadId: string | null, originPluginId: string | null, generation: number): Promise<void> {
    const config = normalizeConfig(await options.config());
    if (disposed || !config.enabled || generation !== generations.get(threadId)) return;
    if (originPluginId === WORKFLOWS_PLUGIN_ID) return;
    if (parentThreadId !== null && !config.subthreads) return;
    let bars: Bar[];
    try { bars = await options.readBars(threadId); } catch { return; }
    if (disposed || generation !== generations.get(threadId)) return;
    // A check is only worth a delay when a visible bar is still running: open,
    // or all done with a stale state that the check repairs.
    if (!visibleBars(bars).some((bar) => bar.state === "running")) return;
    schedule(threadId, config.delaySeconds, generation);
  }

  function evaluate(threadId: string): Promise<void> {
    const running = evaluations.get(threadId);
    if (running) return running;
    const run = check(threadId)
      .catch((error) => log(`check failed for ${threadId}: ${String(error)}`))
      .finally(() => evaluations.delete(threadId));
    evaluations.set(threadId, run);
    return run;
  }

  /** Bounded read of the few event kinds that can reset or block a check. */
  async function signals(threadId: string): Promise<{ lastHumanAt: number | null; lastManualStopAt: number | null }> {
    const rows: EvidenceEvent[] = [];
    let beforeSeq: string | undefined;
    for (let page = 0; page < 2; page++) {
      const batch = await bb.sdk.threads.events.list({ threadId,
        types: ["client/turn/requested", "turn/input/accepted", "system/thread/interrupted"],
        order: "desc", limit: "100", ...(beforeSeq === undefined ? {} : { beforeSeq }) }) as unknown as EvidenceEvent[];
      rows.push(...batch);
      if (batch.length < 100) break;
      beforeSeq = String(Math.min(...batch.map((row) => row.seq)));
    }
    const ordered = rows.reverse();
    const accepted = acceptedHumanRequests(ordered);
    let lastManualStopAt: number | null = null;
    for (const row of ordered) {
      if (row.type === "system/thread/interrupted" && row.data?.reason === "manual-stop" &&
          (lastManualStopAt === null || row.createdAt > lastManualStopAt)) lastManualStopAt = row.createdAt;
    }
    return { lastHumanAt: accepted.length > 0 ? Math.max(...accepted) : null, lastManualStopAt };
  }

  async function send(threadId: string, signature: string, bars: Bar[]): Promise<void> {
    const id = randomUUID();
    admittable.set(id, { threadId, until: Date.now() + 120_000 });
    try {
      const result = await bb.sdk.threads.send({
        threadId,
        mode: "start",
        input: [{ type: "text", text: softNudgePrompt(bars), mentions: [], visibility: "agent-only" }],
        pluginSubmission: { pluginId: bb.pluginId, data: { softNudge: id } },
      });
      if (result.delivery === "queued") {
        // A queued row would dispatch later, unchecked: remove it instead.
        await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: result.queuedMessage.id })
          .catch((error) => log(`queued row not removed: ${String(error)}`));
        const record = await load(threadId);
        await persist(threadId, { ...record, lastSkip: { reason: "dispatch queued the check-in", at: Date.now() } });
        return;
      }
      const record = await load(threadId);
      const bar = openPlans(bars)[0];
      await persist(threadId, { ...record, attempts: record.attempts + 1, lastAttemptAt: Date.now(),
        signature, barId: bar?.id ?? null, barUpdatedAt: bar?.updatedAt ?? null, paused: null, lastSkip: null });
    } catch (error) {
      const record = await load(threadId);
      const reason = `send failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 200);
      await persist(threadId, { ...record, lastSkip: { reason, at: Date.now() } });
    } finally {
      admittable.delete(id);
    }
  }

  async function check(threadId: string): Promise<void> {
    const config = normalizeConfig(await options.config());
    if (disposed || !config.enabled) return;
    let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>>;
    try { thread = await bb.sdk.threads.get({ threadId }); } catch { return; }
    if (disposed || thread.archivedAt !== null || thread.deletedAt !== null || thread.status !== "idle") return;
    // A workflow step's endings belong to the workflow run; a subthread is
    // optional. Both are re-checked here, not only when the timer was set.
    if (isWorkflowThread(thread)) return;
    if (thread.parentThreadId !== null && !config.subthreads) return;
    if (thread.queuedMessageCount > 0) return;
    let queued: number;
    try { queued = (await bb.sdk.threads.queuedMessages.list({ threadId })).length; } catch { return; }
    if (queued > 0) return;
    let interactions: number;
    try {
      interactions = (await bb.sdk.threads.interactions.list({ threadId })).filter((item) => item.status === "pending").length;
    } catch { return; }
    let children = thread.activeBackgroundAgentCount;
    try {
      const running = await bb.sdk.threads.listRunning();
      if (running.some((row) => row.id === threadId)) return;
      if (running.length > 0) {
        const descendants = await bb.sdk.threads.experimental_listDescendants({ threadIds: [threadId], includeHidden: true });
        const ids = new Set(descendants.threads.flatMap((entry) => entry.descendantIds));
        if (running.some((row) => ids.has(row.id))) children += 1;
      }
    } catch { return; }
    let evidence: { lastHumanAt: number | null; lastManualStopAt: number | null };
    try { evidence = await signals(threadId); } catch { return; }
    let bars: Bar[];
    try { bars = await options.readBars(threadId); } catch { return; }
    if (disposed) return;

    const record = await load(threadId);
    const inputs = { now: Date.now(), enabled: config.enabled, maxAttempts: config.maxAttempts, threadIdle: true,
      subthreadAllowed: thread.parentThreadId === null || config.subthreads,
      workflowOwned: isWorkflowThread(thread),
      queuedMessages: queued, pendingInteractions: interactions, runningChildren: children,
      lastHumanAt: evidence.lastHumanAt, lastManualStopAt: evidence.lastManualStopAt, bars };
    let decision = assess(record, inputs);
    if (decision.kind === "complete") {
      // All steps are finished but the bar still says running: repair it in
      // the thread's write lane, re-reading first so a newer plan write is
      // never overwritten. Auto-close stays on its normal path.
      const barIds = decision.barIds;
      let repaired = bars;
      await options.serial(threadId, async () => {
        const fresh = await options.readBars(threadId);
        const next = repairBars(fresh, barIds, Date.now());
        if (next === null) { repaired = fresh; return; }
        await options.writeBars(threadId, next);
        repaired = next;
      });
      decision = assess(decision.record, { ...inputs, bars: repaired });
    }
    if (JSON.stringify(decision.record) !== JSON.stringify(record)) await persist(threadId, decision.record);
    if (decision.kind === "nudge" && !disposed) await send(threadId, decision.signature, bars);
    publish(threadId);
  }

  return {
    noteIdle(thread) {
      if (disposed) return;
      void scheduleFor(thread.id, thread.parentThreadId, thread.originPluginId ?? null, bump(thread.id));
    },
    noteActive(threadId) { stop(threadId); publish(threadId); },
    notePlanChange(threadId) { stop(threadId); },
    noteInteraction(threadId) { stop(threadId); publish(threadId); },
    noteDeleted(threadId) {
      stop(threadId);
      gone.add(threadId);
      records.delete(threadId);
      generations.delete(threadId);
      void bb.storage.kv.delete(softNudgeKey(threadId)).catch((error) => log(`state not deleted for ${threadId}: ${String(error)}`));
    },
    async status(threadId) {
      const config = normalizeConfig(await options.config());
      const record = await load(threadId);
      let bars: Bar[] = [];
      try { bars = await options.readBars(threadId); } catch { /* unknown open count */ }
      const status = statusOf(record, { enabled: config.enabled, maxAttempts: config.maxAttempts,
        dueAt: timers.get(threadId)?.dueAt ?? null, open: openPlans(bars).length });
      // A running thread, a workflow step or a subthread with checks off has
      // nothing to report: the pause or countdown is for a checked thread.
      let thread: Awaited<ReturnType<typeof bb.sdk.threads.get>> | null = null;
      try { thread = await bb.sdk.threads.get({ threadId }); } catch { /* unknown: keep the status */ }
      if (thread !== null && (thread.status !== "idle" || isWorkflowThread(thread) ||
          (thread.parentThreadId !== null && !config.subthreads))) {
        return { ...status, phase: "idle", dueAt: null, reason: null };
      }
      return status;
    },
    admit(context) {
      const submission = context.experimental_submission;
      if (!submission || submission.pluginId !== bb.pluginId) return { action: "proceed" };
      const data = submission.data;
      const id = data !== null && typeof data === "object" && !Array.isArray(data)
        ? (data as { softNudge?: unknown }).softNudge : undefined;
      if (typeof id !== "string") return { action: "proceed" };
      const token = admittable.get(id);
      const reject = (message: string): MessageDispatchHookDecision => ({ action: "reject", message });
      if (!token || token.until < Date.now()) {
        admittable.delete(id);
        return reject("Plan Progress didn't send its check-in: it was no longer pending.");
      }
      if (context.thread.id !== token.threadId) return reject("Plan Progress didn't send its check-in: it targeted another thread.");
      if (context.thread.status !== "idle") return reject("Plan Progress didn't send its check-in: the thread moved on.");
      if (context.queuedMessages.length > 0) return reject("Plan Progress didn't send its check-in: another message is queued.");
      if (context.attempt !== "start-turn") return reject("Plan Progress didn't send its check-in: the thread is already running.");
      return { action: "proceed" };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const timer of timers.values()) clearTimeout(timer.handle);
      timers.clear();
    },
  };
}
