import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { createForeignProcesses } from "../__tests__/helpers/foreign-processes.js";
import { agentExecutionStopBlocker } from "./agent-execution-stop.js";
import { RUN_GROUP_SURVIVOR_GRACE_MS } from "./run-process-group-liveness.js";

const HOUR_MS = 3_600_000;

describe.skipIf(process.platform === "win32")("agent execution stop: recorded process ids reused by other processes", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  const { detachedProcess, leaderlessGroup, cleanup } = createForeignProcesses();

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-agent-execution-stop-");
    db = createDb(temporary.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => temporary?.cleanup());

  beforeEach(async () => {
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Execution stop", issuePrefix: `ES${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Pausing agent", adapterType: "codex_local", status: "running" });
  });
  afterEach(() => cleanup());

  /** A finished run of the agent, with the process ids it recorded while it ran. */
  async function finishedRun(recorded: { processPid: number; processGroupId: number; processStartedAt: Date; finishedAt: Date }) {
    await db.insert(heartbeatRuns).values({ id: randomUUID(), companyId, agentId, status: "failed", runtimeMode: "native",
      startedAt: recorded.processStartedAt, ...recorded });
  }

  it("ignores a recorded PID and group that another process now leads", async () => {
    const other = await detachedProcess();
    const finishedAt = new Date(other.startedAt - 30 * 24 * HOUR_MS);
    await finishedRun({ processPid: other.pid, processGroupId: other.pid,
      processStartedAt: new Date(finishedAt.getTime() - HOUR_MS), finishedAt });
    await expect(agentExecutionStopBlocker(db, [agentId])).resolves.toBeNull();
  });

  it("ignores a recorded group that only processes started long after the run occupy", async () => {
    const other = await leaderlessGroup();
    // The leader is gone, the group id is live: the state that kept an agent in `pausing`.
    expect(() => process.kill(other.groupId, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(process.kill(-other.groupId, 0)).toBe(true);
    const finishedAt = new Date(other.survivorStartedAt - RUN_GROUP_SURVIVOR_GRACE_MS - 60_000);
    await finishedRun({ processPid: other.groupId, processGroupId: other.groupId,
      processStartedAt: new Date(finishedAt.getTime() - HOUR_MS), finishedAt });
    await expect(agentExecutionStopBlocker(db, [agentId])).resolves.toBeNull();
  });

  it("ignores that group when the recorded PID is live but belongs to another process", async () => {
    const other = await leaderlessGroup();
    const finishedAt = new Date(other.survivorStartedAt - RUN_GROUP_SURVIVOR_GRACE_MS - 60_000);
    // The run's process ran in the group of its wrapper; both ids were assigned again.
    await finishedRun({ processPid: other.survivorPid, processGroupId: other.groupId,
      processStartedAt: new Date(finishedAt.getTime() - HOUR_MS), finishedAt });
    await expect(agentExecutionStopBlocker(db, [agentId])).resolves.toBeNull();
  });

  it("keeps blocking on a child that outlived the run's process in its group", async () => {
    const survivor = await leaderlessGroup();
    await finishedRun({ processPid: survivor.groupId, processGroupId: survivor.groupId,
      processStartedAt: new Date(survivor.survivorStartedAt - 60_000), finishedAt: new Date(survivor.survivorStartedAt + 1_000) });
    await expect(agentExecutionStopBlocker(db, [agentId])).resolves.toBe("run_process_alive");
  });

  it("keeps blocking on a group member started within the grace period after the run", async () => {
    const survivor = await leaderlessGroup();
    const finishedAt = new Date(survivor.survivorStartedAt - RUN_GROUP_SURVIVOR_GRACE_MS + 1_000);
    await finishedRun({ processPid: survivor.groupId, processGroupId: survivor.groupId,
      processStartedAt: new Date(finishedAt.getTime() - HOUR_MS), finishedAt });
    await expect(agentExecutionStopBlocker(db, [agentId])).resolves.toBe("run_process_alive");
  });

  it("keeps blocking on the run's own live process", async () => {
    const own = await detachedProcess();
    await finishedRun({ processPid: own.pid, processGroupId: own.pid,
      processStartedAt: new Date(own.startedAt), finishedAt: new Date(own.startedAt + 1_000) });
    await expect(agentExecutionStopBlocker(db, [agentId])).resolves.toBe("run_process_alive");
  });

  it("keeps blocking on the run's own live process whose start was recorded at spawn time", async () => {
    const own = await detachedProcess();
    // The runner records `new Date()` after spawn() returns; `lstart` has whole seconds.
    const recordedAt = own.startedAt + 700;
    await finishedRun({ processPid: own.pid, processGroupId: own.pid,
      processStartedAt: new Date(recordedAt), finishedAt: new Date(recordedAt + 1_000) });
    await expect(agentExecutionStopBlocker(db, [agentId])).resolves.toBe("run_process_alive");
  });

  it("reports a live run after reused ids of the agent's older runs", async () => {
    const other = await leaderlessGroup();
    const own = await detachedProcess();
    const finishedAt = new Date(other.survivorStartedAt - RUN_GROUP_SURVIVOR_GRACE_MS - 60_000);
    await finishedRun({ processPid: other.groupId, processGroupId: other.groupId,
      processStartedAt: new Date(finishedAt.getTime() - HOUR_MS), finishedAt });
    await finishedRun({ processPid: own.pid, processGroupId: own.pid,
      processStartedAt: new Date(own.startedAt), finishedAt: new Date(own.startedAt + 1_000) });
    await expect(agentExecutionStopBlocker(db, [agentId])).resolves.toBe("run_process_alive");
  });
});
