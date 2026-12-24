import type { GateDecision } from "../domain/policy.js";
import type { QueuedRunDispatchFacts } from "../../../services/heartbeat/queued-run-dispatch-order.js";
import type {
  CancelStaleQueuedRunOutcome,
  PromoteScheduledRetryOutcome,
} from "./types.js";

export type DueRetryRun = {
  runId: string;
  companyId: string;
  agentId?: string;
  quotaRecovery?: boolean;
  /** Parked by the per-provider limit: it takes the next free slot whatever its recheck time. */
  quotaRecoveryWaiting?: boolean;
  adapterType?: string;
};

/**
 * Quota recovery retries of one agent that may hold a provider slot. A queued
 * retry holds one only while its agent has a free run slot: one queued behind
 * the agent's own concurrency limit spends no quota and must not starve the
 * retries of other agents.
 */
export type ActiveQuotaRetry = {
  agentId?: string;
  adapterType: string;
  /** Running quota retries. Fakes without the agent fields count every active retry here. */
  activeCount?: number;
  queuedCount?: number;
  agentRunningCount?: number;
  agentMaxConcurrentRuns?: number;
  /** Priority rank of the agent's most urgent queued quota retry; null when none is queued. */
  bestQueuedPriorityRank?: number | null;
};

export type ListDueRetriesInput = {
  now: Date;
  cutoff: Date | null;
  limit: number;
};

export type EvaluateScheduledRetryGateInput = {
  runId: string;
  companyId: string;
  retryReasonOverride: string;
  now: Date;
};

/** Read-only scheduled-retry operations exposed to application use cases. */
export interface ScheduledRetryReader {
  nextScheduledRetryAt(input: { cutoff: Date | null }): Promise<number | null>;
  evaluateScheduledRetryGate(input: EvaluateScheduledRetryGateInput): Promise<GateDecision>;
  /**
   * Due retries in due order. `limit` caps ordinary retries only: every quota
   * retry that is due or waiting for a provider slot is returned, so the most
   * urgent one is never hidden behind a long backlog.
   */
  listDueRetries(input: ListDueRetriesInput): Promise<DueRetryRun[]>;
  listActiveQuotaRetries?(): Promise<ActiveQuotaRetry[]>;
  /** The facts the queued-run dispatch order sorts by, for quota retries of any agent. */
  loadQuotaRetryDispatchFacts?(input: { runIds: string[]; now: Date }): Promise<QueuedRunDispatchFacts[]>;
}

export type PromoteOrCancelDueRetryInput = {
  runId: string;
  companyId: string;
  now: Date;
};

export type CancelStaleQueuedRunInput = {
  runId: string;
  companyId: string;
  now: Date;
  expectedStatus: "queued" | "running";
  issueId?: string;
};

export type DispatchResolvedInteractionInput<T> = CancelStaleQueuedRunInput & {
  reservationId: string;
  recoveryLeaseOwner?: string;
  enforceContinuationOwnership?: boolean;
  dispatch: (markDispatchStarted: () => void) => Promise<T>;
};

export type DispatchResolvedInteractionOutcome<T> =
  | { dispatched: true; resultPromise: Promise<T> }
  | { dispatched: false; admissionBlockReason: string }
  | { dispatched: false; cancellation: CancelStaleQueuedRunOutcome };

/** Semantic database operations; persistence rows and transaction handles stay inside the adapter. */
export interface RunDispatchWriter {
  promoteOrCancelDueRetry(input: PromoteOrCancelDueRetryInput): Promise<PromoteScheduledRetryOutcome>;
  deferQuotaRecoveryRetry?(input: { runId: string; provider: string; limit: number; now: Date }): Promise<boolean>;
  /** Makes a parked quota retry due now, so the promotion gate accepts it. */
  releaseQuotaRecoveryRetry?(input: { runId: string; now: Date }): Promise<void>;
  cancelStaleQueuedRun(input: CancelStaleQueuedRunInput): Promise<CancelStaleQueuedRunOutcome>;
  dispatchResolvedInteractionIfCurrent<T>(
    input: DispatchResolvedInteractionInput<T>,
  ): Promise<DispatchResolvedInteractionOutcome<T>>;
}
