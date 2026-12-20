// Soft check-ins: when a root turn ends while a visible plan is still open,
// one short agent-only message asks the model to continue the plan, close it,
// or say what it waits on. This module is pure (no BB API) so tests can run it
// directly; soft-nudge-runtime.ts performs the BB calls.
//
// The attempt budget is durable per thread. It resets only on evidence that
// the situation changed: a human request, a real plan change (step statuses or
// a bar's state, not a note or a timestamp), or a human message after a manual
// Stop. A restart therefore cannot spam a thread with check-ins.
import { allSteps, counts, isFinished, type Bar, type Step } from "./engine.ts";

/** Realtime channel: payload `{ threadId }` when a check-in is scheduled, cancelled or sent. */
export const SOFT_NUDGE_CHANGED = "soft-nudge-changed";
export const SOFT_NUDGE_KEY_PREFIX = "soft-nudge:v1:";
export const softNudgeKey = (threadId: string): string => `${SOFT_NUDGE_KEY_PREFIX}${threadId}`;

/** Agent-only, so it never reads as a human message, and without ids: the model sees its own thread. */
export const SOFT_NUDGE_HEADER = "Before stopping: re-read your plan and what you did.";
export const SOFT_NUDGE_FOOTER =
  "If a step is unfinished, continue it and keep the plan updated. If everything is done, mark the plan done. " +
  "If you are waiting on me, say exactly what you need.";

/** Bounds on the plan state carried by one check-in. */
export const SOFT_NUDGE_PROMPT_LIMITS = { plans: 3, stepsPerPlan: 12, lines: 40, planChars: 600 } as const;

const oneLine = (text: string, max: number): string =>
  text.replace(/\s+/g, " ").trim().slice(0, max).trimEnd();

/**
 * The check-in text with the open plans' state in it: after a compaction or a
 * very long turn the model may not remember the plan, so the message repeats
 * what is still open. Finished steps are not listed, only counted.
 */
export function softNudgePrompt(bars: readonly Bar[]): string {
  const running = visibleBars(bars).filter((bar) => bar.state === "running");
  const shown = running.slice(0, SOFT_NUDGE_PROMPT_LIMITS.plans);
  const lines = shown.map(planLine);
  if (running.length > shown.length) lines.push(`…and ${running.length - shown.length} more open plan${running.length - shown.length === 1 ? "" : "s"}.`);
  // Header and footer always stay; the plan lines take the remaining budget.
  const budget = Math.max(0, SOFT_NUDGE_PROMPT_LIMITS.lines - 2);
  return [SOFT_NUDGE_HEADER, ...lines.slice(0, budget), SOFT_NUDGE_FOOTER].join("\n");
}

function planLine(bar: Bar): string {
  const title = oneLine(bar.title, 80) || "Plan";
  const steps = allSteps(bar);
  if (steps.length === 0) return `Open plan: ${title} - no steps recorded.`;
  const { done, total } = counts(bar);
  const open: Array<{ stage: string; step: Step }> = [];
  for (const stage of bar.stages) {
    for (const step of stage.steps) if (!isFinished(step.status)) open.push({ stage: stage.name, step });
  }
  // The active step first, then errors, then the rest in plan order: the
  // active step survives truncation.
  const rank = (step: Step): number => step.status === "active" ? 0 : step.status === "error" ? 1 : 2;
  open.sort((a, b) => rank(a.step) - rank(b.step));
  const listed: string[] = [];
  let length = 0;
  for (const { stage, step } of open) {
    if (listed.length >= SOFT_NUDGE_PROMPT_LIMITS.stepsPerPlan) break;
    const text = `${stage === "" ? "" : `[${oneLine(stage, 40)}] `}${oneLine(step.title, 80)} (${step.status})`;
    if (listed.length > 0 && length + text.length > SOFT_NUDGE_PROMPT_LIMITS.planChars) break;
    listed.push(text);
    length += text.length + 2;
  }
  const more = open.length - listed.length;
  const list = listed.length === 0 ? "none" : listed.join("; ") + (more > 0 ? `; …and ${more} more step${more === 1 ? "" : "s"}` : "");
  return `Open plan: ${title} - ${done}/${total} steps done. Open steps: ${list}.`;
}

export const SOFT_NUDGE_DEFAULTS = { delaySeconds: 15, maxAttempts: 2, enabled: true, subthreads: true } as const;

export interface SoftNudgeConfig {
  enabled: boolean;
  delaySeconds: number;
  maxAttempts: number;
  /** Check-ins in subthreads too; off restores the root-only behaviour. */
  subthreads: boolean;
}

const clamp = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : min;

/** Settings are free numbers; the feature keeps its own safe bounds. */
export function normalizeConfig(config: Partial<SoftNudgeConfig> | null | undefined): SoftNudgeConfig {
  return {
    enabled: config?.enabled !== false,
    delaySeconds: clamp(config?.delaySeconds ?? SOFT_NUDGE_DEFAULTS.delaySeconds, 0, 300),
    maxAttempts: clamp(config?.maxAttempts ?? SOFT_NUDGE_DEFAULTS.maxAttempts, 1, 5),
    subthreads: config?.subthreads !== false,
  };
}

/** BB's workflows plugin runs each agent step as its own thread. */
export const WORKFLOWS_PLUGIN_ID = "workflows";

/**
 * A thread started as a workflow step. The workflows plugin creates these,
 * and `lifecycleOwnerThreadId` names the thread that started the run (as in
 * Nudger's running-work.ts); `originPluginId` is the public discriminator.
 */
export function isWorkflowThread(thread: { originPluginId?: string | null }): boolean {
  return thread.originPluginId === WORKFLOWS_PLUGIN_ID;
}

export type SoftNudgePhase = "idle" | "waiting" | "paused" | "off";
export type SoftNudgePauseReason = "limit" | "stopped";

/** What the banner shows; short on purpose. */
export interface SoftNudgeStatus {
  phase: SoftNudgePhase;
  /** When the scheduled check-in fires; null unless waiting. */
  dueAt: number | null;
  attempts: number;
  maxAttempts: number;
  reason: SoftNudgePauseReason | null;
  /** Visible plans still open; a pause with none left is not shown. */
  open: number;
}

export interface SoftNudgeRecord {
  v: 1;
  /** Check-ins sent since the last reset. */
  attempts: number;
  lastAttemptAt: number | null;
  /** Plan signature when the last check-in was sent: a different one is progress. */
  signature: string | null;
  /** The first open bar at the last check-in, kept for diagnosis only. */
  barId: string | null;
  barUpdatedAt: number | null;
  /** A pause that outlives this process until its reset condition. */
  paused: { reason: SoftNudgePauseReason; at: number } | null;
  /** Why the last check was not sent; diagnostic, never shown as a pause. */
  lastSkip: { reason: string; at: number } | null;
}

export function emptyRecord(): SoftNudgeRecord {
  return { v: 1, attempts: 0, lastAttemptAt: null, signature: null, barId: null, barUpdatedAt: null, paused: null, lastSkip: null };
}

/** Read old or partial saved state as a full record. */
export function normalizeRecord(saved: unknown): SoftNudgeRecord {
  const record = saved && typeof saved === "object" ? saved as Partial<SoftNudgeRecord> : {};
  const paused = record.paused && (record.paused.reason === "limit" || record.paused.reason === "stopped") &&
    typeof record.paused.at === "number" ? { reason: record.paused.reason, at: record.paused.at } : null;
  const lastSkip = record.lastSkip && typeof record.lastSkip.reason === "string" && typeof record.lastSkip.at === "number"
    ? { reason: record.lastSkip.reason, at: record.lastSkip.at } : null;
  return {
    v: 1,
    attempts: typeof record.attempts === "number" && record.attempts >= 0 ? Math.floor(record.attempts) : 0,
    lastAttemptAt: typeof record.lastAttemptAt === "number" ? record.lastAttemptAt : null,
    signature: typeof record.signature === "string" ? record.signature : null,
    barId: typeof record.barId === "string" ? record.barId : null,
    barUpdatedAt: typeof record.barUpdatedAt === "number" ? record.barUpdatedAt : null,
    paused,
    lastSkip,
  };
}

/** Non-hidden bars: hidden plans are deliberately out of view and out of this feature. */
export const visibleBars = (bars: readonly Bar[]): Bar[] => bars.filter((bar) => bar.hidden === undefined);

const hasSteps = (bar: Bar): boolean => allSteps(bar).length > 0;
const everyStepFinished = (bar: Bar): boolean => allSteps(bar).every((step) => isFinished(step.status));

/** Running bars whose steps are all finished: the bar state is simply stale. */
export function completePlans(bars: readonly Bar[]): Bar[] {
  return visibleBars(bars).filter((bar) => bar.state === "running" && hasSteps(bar) && everyStepFinished(bar));
}

/**
 * The deterministic repair: the named bars are set to done only when they are
 * still running and still have every step finished. Null means nothing changed,
 * so a concurrent newer write is never overwritten with a stale snapshot.
 */
export function repairBars(bars: readonly Bar[], ids: readonly string[], now: number): Bar[] | null {
  const wanted = new Set(ids);
  let changed = false;
  const next = bars.map((bar) => {
    if (!wanted.has(bar.id) || bar.state !== "running" || !hasSteps(bar) || !everyStepFinished(bar)) return bar;
    changed = true;
    return { ...bar, state: "done" as const, endedAt: now, updatedAt: now };
  });
  return changed ? next : null;
}

/** Running bars with something left (or with no steps at all, which is also not a closed plan). */
export function openPlans(bars: readonly Bar[]): Bar[] {
  return visibleBars(bars).filter((bar) => bar.state === "running" && (!hasSteps(bar) || !everyStepFinished(bar)));
}

/**
 * What the plan looks like, for the attempt budget: the states and step
 * statuses of bars that are not done yet. A note or a bare `updatedAt` bump
 * does not change it, and neither does hiding a finished bar, so trivial
 * changes cannot reset the budget forever.
 */
export function planSignature(bars: readonly Bar[]): string | null {
  const parts = visibleBars(bars)
    .filter((bar) => bar.state !== "done")
    .map((bar) => {
      const statuses = allSteps(bar).map((step) => step.status[0]).join("");
      return `${bar.id}:${bar.state}:${statuses}`;
    });
  return parts.length === 0 ? null : parts.sort().join("|");
}

export interface SoftNudgeInputs {
  now: number;
  enabled: boolean;
  maxAttempts: number;
  /** A fresh `threads.get` says the thread is idle. */
  threadIdle: boolean;
  /** False for a subthread while subthread check-ins are off. */
  subthreadAllowed: boolean;
  /** The thread is a workflow step; its endings belong to the workflow run. */
  workflowOwned: boolean;
  queuedMessages: number;
  pendingInteractions: number;
  /** Running child agents or descendant threads. */
  runningChildren: number;
  /** Latest accepted request a person made, by time. */
  lastHumanAt: number | null;
  /** Latest manual Stop, by time. */
  lastManualStopAt: number | null;
  bars: Bar[];
}

export type SoftNudgeIdleReason = "none" | "needs_input" | "error" | "busy" | "not_idle" | "workflow" | "subthread";

export type SoftNudgeDecision =
  | { kind: "off"; record: SoftNudgeRecord; status: SoftNudgeStatus }
  | { kind: "idle"; record: SoftNudgeRecord; status: SoftNudgeStatus; reason: SoftNudgeIdleReason }
  | { kind: "complete"; record: SoftNudgeRecord; status: SoftNudgeStatus; barIds: string[] }
  | { kind: "nudge"; record: SoftNudgeRecord; status: SoftNudgeStatus; signature: string }
  | { kind: "paused"; record: SoftNudgeRecord; status: SoftNudgeStatus; reason: SoftNudgePauseReason };

/**
 * One decision at check-in time. Order: resets, safety gates (a question or
 * an error), the deterministic bar repair, the attempt limit, then the
 * check-in. Anything unknown must fall to a silent branch, never to a send.
 */
export function assess(record: SoftNudgeRecord, inputs: SoftNudgeInputs): SoftNudgeDecision {
  const maxAttempts = normalizeConfig({ maxAttempts: inputs.maxAttempts }).maxAttempts;
  const open = openPlans(inputs.bars);
  const finished = completePlans(inputs.bars);
  const signature = planSignature(inputs.bars);
  let next: SoftNudgeRecord = normalizeRecord(record);

  const humanSinceAttempt = inputs.lastHumanAt !== null &&
    (next.lastAttemptAt === null || inputs.lastHumanAt > next.lastAttemptAt);
  const humanSincePause = inputs.lastHumanAt !== null && next.paused !== null && inputs.lastHumanAt > next.paused.at;
  if (humanSinceAttempt || humanSincePause) next = { ...next, attempts: 0, paused: null };
  // Progress clears a limit pause. A manual Stop stays until the person speaks again.
  if (next.paused?.reason !== "stopped" && next.signature !== null && signature !== next.signature) {
    next = { ...next, attempts: 0, paused: null };
  }
  const status = (phase: SoftNudgePhase, reason: SoftNudgePauseReason | null): SoftNudgeStatus =>
    ({ phase, dueAt: null, attempts: next.attempts, maxAttempts, reason, open: open.length });

  if (!inputs.enabled) return { kind: "off", record: next, status: status("off", null) };
  // Workflow steps are driven by the workflow run, and a subthread check is
  // optional: neither is a place to start a turn of our own.
  if (inputs.workflowOwned) return { kind: "idle", record: next, status: status("idle", null), reason: "workflow" };
  if (!inputs.subthreadAllowed) return { kind: "idle", record: next, status: status("idle", null), reason: "subthread" };
  // A question or an error is the model's own end state: never talk over it.
  if (visibleBars(inputs.bars).some((bar) => bar.state === "needs_input")) {
    return { kind: "idle", record: next, status: status("idle", null), reason: "needs_input" };
  }
  if (visibleBars(inputs.bars).some((bar) => bar.state === "error")) {
    return { kind: "idle", record: next, status: status("idle", null), reason: "error" };
  }
  if (finished.length > 0) return { kind: "complete", record: next, status: status("idle", null), barIds: finished.map((bar) => bar.id) };
  if (open.length === 0) return { kind: "idle", record: next, status: status("idle", null), reason: "none" };
  if (!inputs.threadIdle) return { kind: "idle", record: next, status: status("idle", null), reason: "not_idle" };
  if (inputs.queuedMessages > 0 || inputs.pendingInteractions > 0 || inputs.runningChildren > 0) {
    return { kind: "idle", record: next, status: status("idle", null), reason: "busy" };
  }
  const stopAt = inputs.lastManualStopAt;
  const stopped = stopAt !== null && (inputs.lastHumanAt === null || stopAt > inputs.lastHumanAt);
  if (stopped) {
    if (next.paused?.reason !== "stopped" || next.paused.at !== stopAt) {
      next = { ...next, paused: { reason: "stopped", at: stopAt } };
    }
    return { kind: "paused", record: next, status: status("paused", "stopped"), reason: "stopped" };
  }
  if (next.paused?.reason === "stopped") {
    return { kind: "paused", record: next, status: status("paused", "stopped"), reason: "stopped" };
  }
  if (next.attempts >= maxAttempts) {
    if (next.paused?.reason !== "limit") next = { ...next, paused: { reason: "limit", at: inputs.now } };
    return { kind: "paused", record: next, status: status("paused", "limit"), reason: "limit" };
  }
  return { kind: "nudge", record: next, status: status("idle", null), signature: signature ?? "" };
}

/** The public status for the banner, from saved state and a live timer. */
export function statusOf(record: SoftNudgeRecord, options: { enabled: boolean; maxAttempts: number; dueAt: number | null; open: number }): SoftNudgeStatus {
  const maxAttempts = normalizeConfig({ maxAttempts: options.maxAttempts }).maxAttempts;
  const base = { attempts: record.attempts, maxAttempts, open: options.open };
  if (!options.enabled) return { ...base, phase: "off", dueAt: null, reason: null };
  if (options.dueAt !== null) return { ...base, phase: "waiting", dueAt: options.dueAt, reason: null };
  if (record.paused !== null && options.open > 0) return { ...base, phase: "paused", dueAt: null, reason: record.paused.reason };
  return { ...base, phase: "idle", dueAt: null, reason: null };
}
