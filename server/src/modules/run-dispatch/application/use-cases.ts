import type { ActiveQuotaRetry, DueRetryRun, RunDispatchWriter, ScheduledRetryReader } from "./ports.js";
import { effectiveMaxConcurrentRuns, pacedProviderForAdapterType } from "../../../services/quota-pacing.js";
import {
  OLDEST_DISPATCH_SHARE,
  RECOVERY_DISPATCH_SHARE,
  createQueuedRunDispatcher,
  dispatchCountersFromStarts,
  queuedRunStartOf,
  type QueuedRunDispatchFacts,
  type QueuedRunStart,
} from "../../../services/heartbeat/queued-run-dispatch-order.js";
import type { PostCommitEffect, PromoteScheduledRetryOutcome } from "./types.js";

export function createEvaluateScheduledRetryGate(deps: { reader: ScheduledRetryReader }) {
  return (input: {
    runId: string;
    companyId: string;
    retryReasonOverride: string;
    now?: Date;
  }) => deps.reader.evaluateScheduledRetryGate({ ...input, now: input.now ?? new Date() });
}

export function createPromoteScheduledRetry(deps: { writer: RunDispatchWriter }) {
  return (input: {
    runId: string;
    companyId: string;
    now?: Date;
  }): Promise<PromoteScheduledRetryOutcome> =>
    deps.writer.promoteOrCancelDueRetry({
      runId: input.runId,
      companyId: input.companyId,
      now: input.now ?? new Date(),
    });
}

const MAX_DUE_RETRIES_PER_SWEEP = 50;
const RECENT_QUOTA_STARTS = Math.max(RECOVERY_DISPATCH_SHARE, OLDEST_DISPATCH_SHARE);
let promotionQueue: Promise<void> = Promise.resolve();

function freeRunSlots(active: ActiveQuotaRetry, agentMaxConcurrentRuns: number) {
  const maxRuns = effectiveMaxConcurrentRuns(active.adapterType, agentMaxConcurrentRuns);
  return Math.max(0, maxRuns - (active.agentRunningCount ?? active.activeCount ?? 1));
}

// A queued retry counts only up to its agent's free run slots, with the same
// paced limit the scheduler applies when it starts queued runs.
function providerSlotsHeld(active: ActiveQuotaRetry) {
  const running = active.activeCount ?? 1;
  if (!active.queuedCount || active.agentMaxConcurrentRuns == null) return running;
  return running + Math.min(active.queuedCount, freeRunSlots(active, active.agentMaxConcurrentRuns));
}

/**
 * Whether the agent already has a quota retry in its queue that it cannot
 * start, at least as urgent as this one. Such a queued retry holds no provider
 * slot, so without this check every sweep would move more of the pool into
 * busy agents' queues, where the per-provider limit no longer applies.
 */
function waitsBehindOwnAgent(active: ActiveQuotaRetry | undefined, priorityRank: number | undefined) {
  if (!active?.queuedCount || active.agentMaxConcurrentRuns == null || active.bestQueuedPriorityRank == null) return false;
  return active.queuedCount > freeRunSlots(active, active.agentMaxConcurrentRuns)
    && (priorityRank ?? Number.POSITIVE_INFINITY) >= active.bestQueuedPriorityRank;
}

function quotaRecoveryLimit() {
  const configured = Number.parseInt(process.env.PAPERCLIP_QUOTA_RECOVERY_MAX_CONCURRENT_PER_PROVIDER ?? "3", 10);
  return Number.isFinite(configured) ? Math.max(0, configured) : 3;
}

export function createPromoteDueScheduledRetries(deps: {
  reader: ScheduledRetryReader;
  promoteScheduledRetry: ReturnType<typeof createPromoteScheduledRetry>;
  deferQuotaRecoveryRetry?: RunDispatchWriter["deferQuotaRecoveryRetry"];
  releaseQuotaRecoveryRetry?: RunDispatchWriter["releaseQuotaRecoveryRetry"];
}) {
  // Newest first, per provider: lets the queue's oldest-run share carry over between sweeps.
  const recentStarts = new Map<string, QueuedRunStart[]>();

  return async function promoteDueScheduledRetries(input: { now?: Date; cutoff: Date | null }) {
    let release!: () => void;
    const previous = promotionQueue;
    promotionQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const now = input.now ?? new Date();
      const limit = quotaRecoveryLimit();
      const listed = await deps.reader.listDueRetries({ now, cutoff: input.cutoff, limit: MAX_DUE_RETRIES_PER_SWEEP });
      const unlimited: DueRetryRun[] = [];
      const limitedByProvider = new Map<string, DueRetryRun[]>();
      for (const run of listed) {
        const provider = limit > 0 && run.quotaRecovery && run.adapterType ? pacedProviderForAdapterType(run.adapterType) : null;
        if (!provider) unlimited.push(run);
        else limitedByProvider.set(provider, [...(limitedByProvider.get(provider) ?? []), run]);
      }

      const runIds: string[] = [];
      const postCommitEffects: PostCommitEffect[] = [];
      const promote = async (run: DueRetryRun) => {
        if (run.quotaRecoveryWaiting) await deps.releaseQuotaRecoveryRetry?.({ runId: run.runId, now });
        const result = await deps.promoteScheduledRetry({ runId: run.runId, companyId: run.companyId, now });
        if (result.outcome !== "promoted") return false;
        runIds.push(run.runId);
        postCommitEffects.push(...result.postCommitEffects);
        return true;
      };

      for (const run of unlimited.slice(0, MAX_DUE_RETRIES_PER_SWEEP)) await promote(run);

      const activeRetries = limitedByProvider.size > 0 ? await deps.reader.listActiveQuotaRetries?.() ?? [] : [];
      const activeByAgent = new Map(activeRetries.flatMap((active) => active.agentId ? [[active.agentId, active] as const] : []));
      for (const [provider, waiting] of limitedByProvider) {
        let held = activeRetries.reduce((sum, active) =>
          sum + (pacedProviderForAdapterType(active.adapterType) === provider ? providerSlotsHeld(active) : 0), 0);
        const defer = (run: DueRetryRun) => deps.deferQuotaRecoveryRetry?.({ runId: run.runId, provider, limit, now });
        const facts = held < limit
          ? await deps.reader.loadQuotaRetryDispatchFacts?.({ runIds: waiting.map((run) => run.runId), now }) ?? []
          : [];
        const remaining = new Map(waiting.map((run) => [run.runId, run]));
        const offer = async (run: DueRetryRun, order?: QueuedRunDispatchFacts) => {
          remaining.delete(run.runId);
          const active = run.agentId ? activeByAgent.get(run.agentId) : undefined;
          if (held >= limit || waitsBehindOwnAgent(active, order?.priorityRank)) {
            await defer(run);
            return false;
          }
          if (!await promote(run)) return false;
          held += 1;
          if (active) {
            active.queuedCount = (active.queuedCount ?? 0) + 1;
            active.bestQueuedPriorityRank = Math.min(active.bestQueuedPriorityRank ?? Infinity, order?.priorityRank ?? Infinity);
          }
          return true;
        };

        // The same order the agents' own queues use, over the whole provider pool.
        const starts = recentStarts.get(provider) ?? [];
        const dispatcher = createQueuedRunDispatcher(facts, { now, ...dispatchCountersFromStarts(facts, starts, now) });
        for (let next = dispatcher.next(); next; next = dispatcher.next()) {
          const run = remaining.get(next.id);
          if (!run || !await offer(run, next)) continue;
          dispatcher.claimed(next);
          starts.unshift({ ...queuedRunStartOf(next, now), startedAt: now });
        }
        recentStarts.set(provider, starts.slice(0, RECENT_QUOTA_STARTS));
        for (const run of [...remaining.values()]) await offer(run);
      }
      return { promoted: runIds.length, runIds, postCommitEffects };
    } finally {
      release();
    }
  };
}

export function createCancelStaleQueuedRun(deps: { writer: RunDispatchWriter }) {
  return (input: {
    runId: string;
    companyId: string;
    expectedStatus: "queued" | "running";
    issueId?: string;
    now?: Date;
  }) => deps.writer.cancelStaleQueuedRun({ ...input, now: input.now ?? new Date() });
}

export function createDispatchResolvedInteractionIfCurrent(deps: { writer: RunDispatchWriter }) {
  return <T>(input: {
    runId: string;
    companyId: string;
    expectedStatus: "queued" | "running";
    reservationId: string;
    recoveryLeaseOwner?: string;
    enforceContinuationOwnership?: boolean;
    dispatch: (markDispatchStarted: () => void) => Promise<T>;
    now?: Date;
  }) => deps.writer.dispatchResolvedInteractionIfCurrent({
    ...input,
    now: input.now ?? new Date(),
  });
}
