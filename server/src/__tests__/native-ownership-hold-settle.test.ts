import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  createDb,
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
} from "@paperclipai/db";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { currentProcessSpaceHash } from "../services/controller-process-identity.js";
import { environmentService } from "../services/environments.js";
import { heartbeatService } from "../services/heartbeat.js";
import { PROCESS_IDENTITY_RECORDED, PROCESS_START_REQUESTED } from "../services/native-process-start-events.js";
import { settleNativeOwnershipHold } from "../services/native-runtime/native-ownership-hold-settlement.js";
import { currentProcessProbe, type OwnerProof } from "../services/owner-proof.js";
import { createOwnershipReportState, runOwnershipReconciliationPass } from "../services/recovery/ownership-invariant-report.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;
const KIND = "native_ownership_unverified_hold";
const EARLIER_SPACE = "c".repeat(32);
const kernelBoot = (processSpace: string, kernelBootId: string, machine = "a") => ({ schema: "paperclip.local_kernel.v1" as const,
  machineHash: machine.repeat(32), kernelBootId, processSpace });
const EARLIER_KERNEL = kernelBoot(EARLIER_SPACE, "11111111-1111-4111-8111-111111111111");

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill("SIGKILL"); });
  return pid;
}

/**
 * The shape of a run whose server was replaced while its local runner kept
 * working: the next server adopted the runner, requested a launch that recorded
 * no identity, got no authenticated answer and held the run. The host then
 * rebooted, and nothing re-judged the hold.
 */
suite("ownership-unverified holds on the shared ownership path", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let companyId = "", agentId = "", environmentId = "";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-native-ownership-hold-");
    db = createDb(temporary.connectionString);
    heartbeat = heartbeatService(db);
    companyId = randomUUID(); agentId = randomUUID();
    const responsibleUserId = randomUUID();
    await db.insert(authUsers).values({ id: responsibleUserId, name: "Board", email: `${responsibleUserId}@example.test`,
      emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "OUH",
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: responsibleUserId });
    await db.insert(agents).values({ id: agentId, companyId, name: "Coder", role: "engineer", status: "running",
      adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    environmentId = (await environmentService(db).ensureLocalEnvironment()).id;
  }, 30_000);

  afterEach(async () => {
    await db.update(heartbeatRuns).set({ status: "cancelled", finishedAt: new Date() }).where(eq(heartbeatRuns.status, "running"));
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
    await db.delete(activityLog);
    await db.execute(sql`truncate table environment_leases, native_run_finalizations, heartbeat_run_events,
      agent_wakeup_requests, heartbeat_runs, issue_recovery_actions, issues cascade`);
  });

  afterAll(async () => { await temporary?.cleanup(); });

  async function heldRun(options: { run?: Partial<typeof heartbeatRuns.$inferInsert>; pid?: number;
    coordinator?: Partial<typeof nativeRunFinalizations.$inferInsert>; leaseProvider?: string } = {}) {
    const issueId = randomUUID(), runId = randomUUID(), pid = options.pid ?? await exitedPid();
    const startedAt = new Date("2026-12-10T12:12:48.000Z"), heldAt = new Date("2026-12-10T12:52:18.000Z");
    await db.insert(issues).values({ id: issueId, companyId, title: "Held work", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "automation", issueId,
      nativeIssueId: issueId, status: "running", runtimeMode: "native", nativePhase: "terminal_failure",
      errorCode: "native_execution_ownership_unverified", error: "Native execution ownership could not be verified",
      startedAt, updatedAt: heldAt, nextEventSeq: 3, contextSnapshot: { issueId },
      processPid: pid, processGroupId: pid, processStartedAt: startedAt, processHostHash: EARLIER_SPACE,
      controllerProcess: { bootId: randomUUID(), pid: 1999, hostHash: EARLIER_SPACE,
        processStartedAt: "2026-12-10T07:41:01.000Z", localKernelBoot: EARLIER_KERNEL },
      ...options.run });
    await db.insert(heartbeatRunEvents).values([
      { companyId, agentId, runId, seq: 1, eventType: PROCESS_IDENTITY_RECORDED, payload: { hostname: hostname(),
        targetKind: "local", processPid: pid, processGroupId: pid, processStartedAt: startedAt.toISOString() } },
      { companyId, agentId, runId, seq: 2, eventType: PROCESS_START_REQUESTED, payload: { hostname: hostname(),
        requestedAt: heldAt.toISOString(), providerAttempt: 1 } },
    ]);
    await db.insert(nativeRunFinalizations).values({ runId, companyId, issueId, phase: "terminal_failure", attempt: 1,
      recoveryState: "blocked", failureCode: "native_adopted_runner_authentication_timeout", controllerGeneration: 2,
      controllerBootId: randomUUID(), controllerPid: 13077, controllerHostHash: EARLIER_SPACE,
      controllerProcessStartedAt: new Date("2026-12-10T12:51:16.000Z"), ...options.coordinator });
    await db.insert(environmentLeases).values({ companyId, environmentId, issueId, heartbeatRunId: runId, status: "active",
      leasePolicy: "ephemeral", provider: options.leaseProvider ?? "local", metadata: { driver: "local" } });
    await db.update(issues).set({ checkoutRunId: runId, executionRunId: runId }).where(eq(issues.id, issueId));
    return { issueId, runId, pid };
  }

  /** One reconciler pass of a server in the kernel this host booted after the hold. */
  const pass = async (machine = "a") => (await runOwnershipReconciliationPass(db, { state: createOwnershipReportState(),
    kinds: OWNABLE_KINDS.filter(kind => kind.id === KIND),
    probe: { ...currentProcessProbe(), deployment: null,
      localKernelBoot: kernelBoot(currentProcessSpaceHash(), "22222222-2222-4222-8222-222222222222", machine) } })).kinds[0]!;

  it("ends the hold of a run from before a host restart through ordinary recovery, even when its PID was reused", async () => {
    const f = await heldRun({ pid: process.pid });
    // Without the kernel proof, recovery leaves the run and its task alone.
    expect(await heartbeat.reapOrphanedRuns()).toEqual({ reaped: 0, runIds: [] });
    expect(await heartbeat.getRun(f.runId)).toMatchObject({ status: "running", errorCode: "native_execution_ownership_unverified" });

    expect(await pass()).toMatchObject({ inProgress: 1, settled: 1, reasons: { kernel_restarted: 1 } });
    expect(await heartbeat.getRun(f.runId)).toMatchObject({ status: "running", errorCode: null, processPid: null,
      processGroupId: null, processStartedAt: null });
    expect(await db.select({ payload: heartbeatRunEvents.payload }).from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.runId, f.runId), eq(heartbeatRunEvents.eventType, "native.local_process_stopped"))))
      .toEqual([{ payload: { processPid: f.pid, processGroupId: f.pid, processStartedAt: "2026-12-10T12:12:48.000Z",
        basis: "kernel_restarted" } }]);

    expect(await heartbeat.reapOrphanedRuns()).toEqual({ reaped: 1, runIds: [f.runId] });
    expect(await heartbeat.getRun(f.runId)).toMatchObject({ status: "failed", errorCode: "process_lost" });
    const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    expect(task!.executionRunId).not.toBe(f.runId);
    expect(await db.select({ status: environmentLeases.status }).from(environmentLeases)
      .where(eq(environmentLeases.heartbeatRunId, f.runId))).not.toContainEqual({ status: "active" });
    expect(await pass()).toMatchObject({ inProgress: 0, settled: 0 });
  });

  it.each([
    { name: "a dead runner PID in the same kernel", options: () => ({
      run: { processHostHash: currentProcessSpaceHash() }, coordinator: { controllerHostHash: currentProcessSpaceHash() } }) },
    { name: "a controller that claimed the run after the restart", options: () => ({
      coordinator: { controllerHostHash: currentProcessSpaceHash() } }) },
    { name: "a run recorded on another machine", machine: "b" },
    { name: "a run without recorded kernel evidence", options: () => ({ run: { controllerProcess: { bootId: randomUUID(),
      pid: 1999, hostHash: EARLIER_SPACE, processStartedAt: "2026-12-10T07:41:01.000Z" } } }) },
    { name: "a run in a remote environment", options: () => ({ leaseProvider: "daytona" }) },
    { name: "a run with a remote workspace", options: () => ({ run: { runnerProfileJson: { remoteWorkspace: { provider: "ssh" } } } }) },
    { name: "a coordinator that has not ended", options: () => ({ coordinator: { phase: "observed" } }) },
  ] as Array<{ name: string; machine?: string; options?: () => Parameters<typeof heldRun>[0] }>)(
    "keeps holding $name", async ({ machine, options }) => {
      const f = await heldRun(options?.());
      const before = await heartbeat.getRun(f.runId);
      expect(await pass(machine)).toMatchObject({ inProgress: 1, settled: 0, watched: 0,
        verdicts: { gone: 0, alive: 0, unprovable: 1 } });
      expect(await heartbeat.reapOrphanedRuns()).toEqual({ reaped: 0, runIds: [] });
      expect(await heartbeat.getRun(f.runId)).toMatchObject({ status: "running", errorCode: before!.errorCode,
        processPid: f.pid, processStartedAt: before!.processStartedAt });
      const [task] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      expect(task).toMatchObject({ executionRunId: f.runId, checkoutRunId: f.runId });
    });

  it("settles only the exact identity it proved, and only on a restarted kernel", async () => {
    const f = await heldRun();
    const kind = OWNABLE_KINDS.find(candidate => candidate.id === KIND)!;
    const [record] = (await kind.listInProgress!(db, 10, 0)).records;
    const settle = (reason: OwnerProof["reason"]) => settleNativeOwnershipHold(db, record!, { now: new Date(),
      proof: { verdict: "gone", reason } });
    expect(await settle("pid_dead")).toEqual({ settled: false, reason: "kernel_restart_not_proven" });
    await db.update(heartbeatRuns).set({ processPid: f.pid + 1 }).where(eq(heartbeatRuns.id, f.runId));
    expect(await settle("kernel_restarted")).toEqual({ settled: false, reason: "hold_changed_since_proof" });
    await db.update(heartbeatRuns).set({ processPid: f.pid }).where(eq(heartbeatRuns.id, f.runId));
    // Two servers reconcile at once: one of them ends the hold.
    const outcomes = await Promise.all([settle("kernel_restarted"), settle("kernel_restarted")]);
    expect(outcomes.filter(outcome => outcome.settled)).toHaveLength(1);
  });
});
