import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { GlobalRunSlotsFull, assertAgentRunSlotFree } from "../services/heartbeat/run-slot-admission.ts";
import { runningProcesses } from "../adapters/index.ts";

// Each execution waits until the test releases its run, so the runs the
// scheduler starts stay "running" while the test counts them.
const executionGate = vi.hoisted(() => {
  const waiting = new Map<string, () => void>();
  const released = new Set<string>();
  let open = false;
  return {
    wait(runId: string) {
      if (open || released.has(runId)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiting.set(runId, resolve);
      });
    },
    release(runId: string) {
      released.add(runId);
      waiting.get(runId)?.();
      waiting.delete(runId);
    },
    releaseAll() {
      // Runs whose execution starts later do not wait either.
      open = true;
      for (const [runId, resolve] of waiting) {
        released.add(runId);
        resolve();
      }
      waiting.clear();
    },
    reset() {
      open = false;
      waiting.clear();
      released.clear();
    },
  };
});

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (ctx: { runId: string }) => {
    await executionGate.wait(ctx.runId);
    return {
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Global run cap test run.",
      provider: "test",
      model: "test-model",
    };
  }),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres global run cap tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type TestAgent = { companyId: string; agentId: string };

describeEmbeddedPostgres("heartbeat scheduler with PAPERCLIP_MAX_CONCURRENT_RUNS", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-global-run-cap-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  beforeEach(() => {
    // A fresh service per test: the line of waiting agents lives in it.
    heartbeat = heartbeatService(db);
    executionGate.reset();
  });

  afterEach(async () => {
    executionGate.releaseAll();
    await heartbeat.drainActiveRunExecutions();
    vi.unstubAllEnvs();
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    await db.execute(sql`truncate table ${companies} cascade`);
    // Draining released runs outlasts the default 30 s on a loaded host.
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  async function insertAgent(input: {
    queuedRuns: number;
    maxConcurrentRuns?: number;
    adapterType?: string;
    adapterConfig?: Record<string, unknown>;
  }): Promise<TestAgent> {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Global Cap Co",
      status: "active",
      issuePrefix: `G${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Global Cap Agent",
      role: "engineer",
      status: "idle",
      adapterType: input.adapterType ?? "claude_local",
      adapterConfig: input.adapterConfig ?? {},
      runtimeConfig: {
        heartbeat: { enabled: true, intervalSec: 60, wakeOnDemand: true, maxConcurrentRuns: input.maxConcurrentRuns ?? 1 },
      },
      permissions: {},
    });
    for (let index = 0; index < input.queuedRuns; index += 1) {
      await insertRun({ companyId, agentId }, "queued", new Date(Date.now() - (input.queuedRuns - index) * 1_000));
    }
    return { companyId, agentId };
  }

  async function insertRun(agent: TestAgent, status: "queued" | "running", createdAt = new Date()) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId: agent.companyId,
      agentId: agent.agentId,
      source: "on_demand",
      triggerDetail: "manual",
      status: status === "queued" ? "queued" : "claimed",
      runId,
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      payload: { manualUserWake: true },
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: agent.companyId,
      agentId: agent.agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status,
      wakeupRequestId,
      createdAt,
      startedAt: status === "running" ? new Date() : null,
    });
    return runId;
  }

  async function runIds(agent: TestAgent, status: string) {
    const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.agentId, agent.agentId), eq(heartbeatRuns.status, status)))
      .orderBy(heartbeatRuns.createdAt);
    return rows.map((row) => row.id);
  }

  async function countAll(status: string) {
    const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(eq(heartbeatRuns.status, status));
    return rows.length;
  }

  // Finishing a run takes a while on a loaded host. Waiting for it apart from
  // the next start tells a slow finish from a line that does not move.
  async function finishRun(runId: string) {
    executionGate.release(runId);
    await vi.waitFor(async () => {
      const [row] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      expect(row?.status).toBe("succeeded");
    }, { timeout: 60_000, interval: 100 });
  }

  async function waitForRunning(agent: TestAgent) {
    await vi.waitFor(async () => {
      expect(await runIds(agent, "running")).toHaveLength(1);
    }, { timeout: 30_000, interval: 50 });
  }

  it("starts exactly the cap across agents and starts the next agent when any run finishes", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS", "2");
    const testAgents = [
      await insertAgent({ queuedRuns: 1 }),
      await insertAgent({ queuedRuns: 1 }),
      await insertAgent({ queuedRuns: 1 }),
    ];

    await heartbeat.resumeQueuedRuns();

    expect(await countAll("running")).toBe(2);
    expect(await countAll("queued")).toBe(1);
    const started: TestAgent[] = [];
    for (const agent of testAgents) if ((await runIds(agent, "running")).length > 0) started.push(agent);
    const waiting = testAgents.find((agent) => !started.includes(agent))!;

    const [finishing] = await runIds(started[0], "running");
    await finishRun(finishing);

    await waitForRunning(waiting);
    expect(await countAll("running")).toBe(2);
    expect(await countAll("queued")).toBe(0);
  }, 120_000);

  it("hands a freed slot to the agent waiting longest, not to the agent whose run finished", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS", "1");
    const busy = await insertAgent({ queuedRuns: 2 });
    const held = await insertAgent({ queuedRuns: 1 });

    await heartbeat.resumeQueuedRunsForAgent(busy.companyId, busy.agentId);
    await heartbeat.resumeQueuedRunsForAgent(held.companyId, held.agentId);
    const [busyFirst] = await runIds(busy, "running");
    expect(busyFirst).toBeDefined();
    expect(await runIds(held, "queued")).toHaveLength(1);

    await finishRun(busyFirst);

    await waitForRunning(held);
    expect(await runIds(busy, "running")).toHaveLength(0);
    expect(await runIds(busy, "queued")).toHaveLength(1);

    // The agent that gave up its turn is next in line.
    const [heldRun] = await runIds(held, "running");
    await finishRun(heldRun);
    await waitForRunning(busy);
    expect(await countAll("queued")).toBe(0);
  }, 180_000);

  it("starts no more than the cap when dispatch passes for different agents run at once", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS", "1");
    const testAgents = [
      await insertAgent({ queuedRuns: 1 }),
      await insertAgent({ queuedRuns: 1 }),
      await insertAgent({ queuedRuns: 1 }),
    ];

    await Promise.all(testAgents.map((agent) => heartbeat.resumeQueuedRunsForAgent(agent.companyId, agent.agentId)));

    expect(await countAll("running")).toBe(1);
    expect(await countAll("queued")).toBe(2);
  });

  it("lets only one of two overlapping claim transactions take the last slot", async () => {
    const first = await insertAgent({ queuedRuns: 1 });
    const second = await insertAgent({ queuedRuns: 1 });
    const claimingRuns = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.status, "queued"));
    const claimInOverlappingTransaction = (run: typeof heartbeatRuns.$inferSelect) => db.transaction(async (tx) => {
      await assertAgentRunSlotFree(tx as unknown as typeof db, run);
      // Hold the transaction open so the other claim reads the count meanwhile.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, run.id));
    });

    // Without the cap both claims pass: each agent has its own free slot.
    const uncapped = await Promise.allSettled(claimingRuns.map(claimInOverlappingTransaction));
    expect(uncapped.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);

    await db.update(heartbeatRuns).set({ status: "queued" });
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS", "1");
    const capped = await Promise.allSettled(claimingRuns.map(claimInOverlappingTransaction));

    expect(capped.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = capped.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(GlobalRunSlotsFull);
    expect((await runIds(first, "running")).length + (await runIds(second, "running")).length).toBe(1);
    await db.update(heartbeatRuns).set({ status: "cancelled" });
  });

  it("starts every agent as before when the variable is unset", async () => {
    const testAgents = [
      await insertAgent({ queuedRuns: 1 }),
      await insertAgent({ queuedRuns: 1 }),
      await insertAgent({ queuedRuns: 1 }),
    ];

    await heartbeat.resumeQueuedRuns();

    expect(await countAll("running")).toBe(testAgents.length);
  });

  it("keeps runs above a newly set cap running and holds new starts", async () => {
    await insertAgent({ queuedRuns: 1 });
    await insertAgent({ queuedRuns: 1 });
    await heartbeat.resumeQueuedRuns();
    expect(await countAll("running")).toBe(2);

    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS", "1");
    const late = await insertAgent({ queuedRuns: 1 });
    await heartbeat.resumeQueuedRuns();

    expect(await countAll("running")).toBe(2);
    expect(await countAll("cancelled")).toBe(0);
    expect(await runIds(late, "queued")).toHaveLength(1);
  });

  it("neither counts nor holds runs of adapters that run off this host", async () => {
    vi.stubEnv("PAPERCLIP_MAX_CONCURRENT_RUNS", "1");
    const remote = await insertAgent({ queuedRuns: 0, adapterType: "http" });
    await insertRun(remote, "running");
    const cloudRunner = await insertAgent({ queuedRuns: 0, adapterType: "paperclip_runner",
      adapterConfig: { provider: "cursor_cloud" } });
    await insertRun(cloudRunner, "running");
    const local = await insertAgent({ queuedRuns: 1 });

    await heartbeat.resumeQueuedRunsForAgent(local.companyId, local.agentId);

    expect(await runIds(local, "running")).toHaveLength(1);
  });
});
