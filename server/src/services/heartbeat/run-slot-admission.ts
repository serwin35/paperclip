import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { countOnHostRunningRuns, globalMaxConcurrentRuns, lockGlobalRunSlots, runsOnHost } from "./global-run-slots.js";
import { maxConcurrentRunsSql } from "./timer-policy.js";

export class AgentRunSlotsFull extends Error {
  constructor(readonly agentId: string, readonly running: number, readonly limit: number) {
    super("The agent already runs as many runs at once as it allows.");
    this.name = "AgentRunSlotsFull";
  }
}

/** Fork: the instance-wide cap (`PAPERCLIP_MAX_CONCURRENT_RUNS`) is reached. */
export class GlobalRunSlotsFull extends AgentRunSlotsFull {
  constructor(agentId: string, running: number, limit: number) {
    super(agentId, running, limit);
    this.message = "The instance already runs as many on-host runs at once as it allows.";
    this.name = "GlobalRunSlotsFull";
  }
}

type ClaimingRun = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "agentId" | "retryOfRunId" | "contextSnapshot">;

export async function assertAgentRunSlotFree(tx: Pick<Db, "select" | "execute">, run: ClaimingRun) {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  const replaced = [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
  const [running] = await tx.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, run.companyId), eq(heartbeatRuns.agentId, run.agentId), eq(heartbeatRuns.status, "running"),
    notInArray(heartbeatRuns.id, replaced)));
  const [agent] = await tx.select({ limit: maxConcurrentRunsSql(), adapterType: agents.adapterType, adapterConfig: agents.adapterConfig })
    .from(agents).where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent) return;
  const count = Number(running?.count ?? 0);
  const limit = Number(agent.limit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
  const globalLimit = globalMaxConcurrentRuns();
  if (globalLimit === null || !runsOnHost(agent)) return;
  await lockGlobalRunSlots(tx);
  const globalCount = await countOnHostRunningRuns(tx, replaced);
  if (globalCount >= globalLimit) throw new GlobalRunSlotsFull(run.agentId, globalCount, globalLimit);
}
