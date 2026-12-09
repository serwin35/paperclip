import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { createForeignProcesses } from "../__tests__/helpers/foreign-processes.js";
import {
  acknowledgedNativeStopExecutionHasStopped, isAcknowledgedNativeReassignmentStop, isAcknowledgedNativeStop,
} from "./acknowledged-native-stop.js";
import { RUN_GROUP_SURVIVOR_GRACE_MS } from "./run-process-group-liveness.js";

const HOUR_MS = 3_600_000;
const run = { id: "run", companyId: "company", nativeIssueId: "issue", status: "cancelled", resultJson: {
  cancelledByActorType: "user", cancelledByUserId: "board", nativeCancellation: {
    schema: "paperclip.native-cancellation.v1", runId: "run", companyId: "company", issueId: "issue",
    scope: "run", reasonCode: "cancellation_run_only", dispatchState: "acknowledged", dispatched: true,
    intentAuditId: "intent", acknowledgementAuditId: "ack",
  },
} };
it("recognizes the native receipt used by the Stop button", () => {
  expect(isAcknowledgedNativeStop(run)).toBe(true);
});
it.each([{ runId: "other" }, { companyId: "other" }, { issueId: "other" }, { dispatchState: "pending" }, { dispatched: false },
  { scope: "subtree" }, { acknowledgementAuditId: undefined }])("refuses unrelated or incomplete receipts %j", change => {
  expect(isAcknowledgedNativeStop({ ...run, resultJson: { ...run.resultJson,
    nativeCancellation: { ...run.resultJson.nativeCancellation, ...change } } })).toBe(false);
});

it("recognizes an audited handoff without granting operator Stop semantics", () => {
  const handoff = { ...run, resultJson: { reassignmentStopRequested: true, nativeCancellation: run.resultJson.nativeCancellation } };
  expect(isAcknowledgedNativeReassignmentStop(handoff)).toBe(true);
  expect(isAcknowledgedNativeStop(handoff)).toBe(false);
  expect(isAcknowledgedNativeReassignmentStop({ ...handoff, status: "running" })).toBe(false);
  expect(isAcknowledgedNativeReassignmentStop(run)).toBe(false);
});
it.each([{ runId: "other" }, { companyId: "other" }, { issueId: "other" }, { dispatchState: "pending" }, { dispatched: false },
  { scope: "subtree" }, { acknowledgementAuditId: undefined }])("requires an audited handoff receipt %j", change => {
  expect(isAcknowledgedNativeReassignmentStop({ ...run, resultJson: { reassignmentStopRequested: true,
    nativeCancellation: { ...run.resultJson.nativeCancellation, ...change } } })).toBe(false);
});

describe.skipIf(process.platform === "win32")("acknowledged native Stop: recorded process ids reused by other processes", () => {
  const { detachedProcess, leaderlessGroup, cleanup } = createForeignProcesses();
  afterEach(() => cleanup());
  /** No environment lease: the run's recorded local process ids decide. */
  const noLeases = { select: () => ({ from: () => ({ where: async () => [] }) }) } as unknown as Db;
  const stopped = (recorded: { processPid: number; processGroupId: number | null; processStartedAt: Date; finishedAt: Date }) =>
    ({ ...run, ...recorded });

  it("treats a run whose group id only later processes hold as stopped", async () => {
    const other = await leaderlessGroup();
    const finishedAt = new Date(other.survivorStartedAt - RUN_GROUP_SURVIVOR_GRACE_MS - 60_000);
    await expect(acknowledgedNativeStopExecutionHasStopped(noLeases, stopped({ processPid: other.groupId,
      processGroupId: other.groupId, processStartedAt: new Date(finishedAt.getTime() - HOUR_MS), finishedAt }))).resolves.toBe(true);
  });

  it("treats a run whose PID and group another process now leads as stopped", async () => {
    const other = await detachedProcess();
    const finishedAt = new Date(other.startedAt - 30 * 24 * HOUR_MS);
    await expect(acknowledgedNativeStopExecutionHasStopped(noLeases, stopped({ processPid: other.pid,
      processGroupId: other.pid, processStartedAt: new Date(finishedAt.getTime() - HOUR_MS), finishedAt }))).resolves.toBe(true);
  });

  it("keeps a run whose group has a member started before the run finished", async () => {
    const survivor = await leaderlessGroup();
    await expect(acknowledgedNativeStopExecutionHasStopped(noLeases, stopped({ processPid: survivor.groupId,
      processGroupId: survivor.groupId, processStartedAt: new Date(survivor.survivorStartedAt - 60_000),
      finishedAt: new Date(survivor.survivorStartedAt + 1_000) }))).resolves.toBe(false);
  });

  it.each([["its group", true], ["no recorded group", false]] as const)(
    "keeps the run's own live process with %s whose start was recorded at spawn time", async (_name, withGroup) => {
      const own = await detachedProcess();
      // The runner records `new Date()` after spawn() returns; `lstart` has whole seconds.
      const recordedAt = own.startedAt + 700;
      await expect(acknowledgedNativeStopExecutionHasStopped(noLeases, stopped({ processPid: own.pid,
        processGroupId: withGroup ? own.pid : null, processStartedAt: new Date(recordedAt),
        finishedAt: new Date(recordedAt + 1_000) }))).resolves.toBe(false);
    });
});
