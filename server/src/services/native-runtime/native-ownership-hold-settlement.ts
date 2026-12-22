import { and, eq, inArray, isNull, ne, not, sql } from "drizzle-orm";
import { heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { currentProcessSpaceHash } from "../controller-process-identity.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { notifyLiveRunRecovery } from "../live-run-recovery-notifications.js";
import { appendLocalProcessStop } from "../native-local-process-stop.js";
import type { OwnerProof } from "../owner-proof.js";
import type { InProgressRecord, SettleOutcome } from "../recovery/ownership-registry.js";
import { runProcessOwnerStamp } from "./native-owner-stamps.js";
import { nativeRunnerOwnershipNotHeldCondition } from "./native-runner-ownership.js";

/**
 * Ownership of `native_ownership_unverified_hold`.
 *
 * A server that adopts a retained local runner and gets no authenticated
 * answer holds the run: it stays `running`, and recovery, Stop and the task's
 * next run all wait. A dead PID in the same kernel never ends that hold, because
 * the runner's provider can outlive it. A restarted kernel does end it: no
 * process of the earlier kernel is left.
 *
 * A hold names an owner only when every process that could act for the run
 * belonged to one earlier process space: the recorded runner, and the last
 * controller that claimed the coordinator (only a claimed controller launches a
 * runner, so this also covers a launch that never recorded its identity). Every
 * other hold keeps no owner and stays until an operator resolves it. Remote runs
 * never qualify: their processes do not stop with this host.
 */
function earlierProcessSpaceHolds(db: Db, runIds: readonly string[]) {
  return db.select({
    id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId,
    processPid: heartbeatRuns.processPid, processGroupId: heartbeatRuns.processGroupId,
    processStartedAt: heartbeatRuns.processStartedAt, processHostHash: heartbeatRuns.processHostHash,
    controllerProcess: heartbeatRuns.controllerProcess,
  }).from(heartbeatRuns).innerJoin(nativeRunFinalizations, and(eq(nativeRunFinalizations.runId, heartbeatRuns.id),
    eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId)))
    .where(and(inArray(heartbeatRuns.id, [...runIds]), not(nativeRunnerOwnershipNotHeldCondition()),
      // The authentication timeout always ends the coordinator. A hold over an
      // unfinished coordinator has another cause that a restart does not remove.
      eq(nativeRunFinalizations.phase, "terminal_failure"), isNull(nativeRunFinalizations.leaseOwner),
      eq(nativeRunFinalizations.controllerHostHash, heartbeatRuns.processHostHash),
      ne(heartbeatRuns.processHostHash, currentProcessSpaceHash()),
      sql`${heartbeatRuns.runnerProfileJson}->'nativeWorkspaceSync' is null`,
      sql`${heartbeatRuns.runnerProfileJson}->'remoteWorkspace' is null`,
      sql`not exists (select 1 from environment_leases lease where lease.company_id = ${heartbeatRuns.companyId}
        and lease.heartbeat_run_id = ${heartbeatRuns.id} and lease.provider is distinct from 'local')`));
}

const holdStamp = (row: Parameters<typeof runProcessOwnerStamp>[0]) => runProcessOwnerStamp(row, "native_ownership_unverified_hold");

export async function classifyNativeOwnershipHoldOwners(db: Db, records: readonly InProgressRecord[]): Promise<InProgressRecord[]> {
  if (!records.length) return [];
  const rows = await earlierProcessSpaceHolds(db, records.map(record => record.recordId));
  const byRun = new Map(rows.map(row => [row.id, row]));
  return records.map(record => {
    const row = byRun.get(record.recordId);
    return row ? { ...record, owner: { kind: "process", stamp: holdStamp(row) } } : record;
  });
}

/**
 * Ends the hold of a run whose kernel restarted and hands the run back to
 * ordinary recovery, which fails it as `process_lost`, releases its task and
 * starts the agent's next run. The stop is recorded before the process identity
 * is cleared, so a reused PID cannot hold the run or its successor again.
 */
export async function settleNativeOwnershipHold(db: Db, record: InProgressRecord,
  context: { now: Date; proof: OwnerProof }): Promise<SettleOutcome> {
  const { now, proof } = context;
  if (proof.reason !== "kernel_restarted") return { settled: false, reason: "kernel_restart_not_proven" };
  if (record.owner.kind !== "process") return { settled: false, reason: "owner_not_a_process" };
  const proven = JSON.stringify(record.owner.stamp);
  return db.transaction(async transaction => {
    const tx = transaction as unknown as Db;
    const [run] = await earlierProcessSpaceHolds(tx, [record.recordId]).for("update", { skipLocked: true });
    // Busy, resolved by an operator, or claimed again since the proof.
    if (!run || JSON.stringify(holdStamp(run)) !== proven) return { settled: false, reason: "hold_changed_since_proof" };
    await appendLocalProcessStop(tx, { ...run, processStartedAt: run.processStartedAt?.toISOString() ?? null }, "kernel_restarted");
    await notifyLiveRunRecovery(tx, { companyId: run.companyId, runId: run.id, agentId: run.agentId });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.accounting, run.companyId);
    await tx.update(heartbeatRuns).set({ error: null, errorCode: null, processPid: null, processGroupId: null,
      processStartedAt: null, updatedAt: now })
      .where(eq(heartbeatRuns.id, run.id));
    return { settled: true, reason: proof.reason };
  });
}
