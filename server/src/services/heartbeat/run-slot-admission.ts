import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { and, eq, notInArray, sql } from "drizzle-orm";
import {
  externalOverlapSubqueriesSql,
  extractSingleSqlRow,
  resolveExternalOverlapCheck,
  type ExternalAdmissionTransaction,
} from "../../modules/external-agents/index.js";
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

function buildReplacedRunIds(run: ClaimingRun): string[] {
  const previousRunId = (run.contextSnapshot as Record<string, unknown> | null)?.previousRunId;
  return [run.id, run.retryOfRunId, typeof previousRunId === "string" ? previousRunId : null]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
}

function runningCountWhereSql(run: ClaimingRun) {
  const replaced = buildReplacedRunIds(run);
  return and(
    eq(heartbeatRuns.companyId, run.companyId),
    eq(heartbeatRuns.agentId, run.agentId),
    eq(heartbeatRuns.status, "running"),
    replaced.length > 0 ? notInArray(heartbeatRuns.id, replaced) : undefined,
  );
}

/**
 * Fork: holds an on-host claim while the instance runs as many as
 * `PAPERCLIP_MAX_CONCURRENT_RUNS` allows. Call it after the agent's own check.
 */
async function assertGlobalRunSlotFree(tx: Pick<Db, "select" | "execute">, run: ClaimingRun) {
  const globalLimit = globalMaxConcurrentRuns();
  if (globalLimit === null) return;
  const [agent] = await tx.select({ adapterType: agents.adapterType, adapterConfig: agents.adapterConfig })
    .from(agents).where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!agent || !runsOnHost(agent)) return;
  await lockGlobalRunSlots(tx);
  const globalCount = await countOnHostRunningRuns(tx, buildReplacedRunIds(run));
  if (globalCount >= globalLimit) throw new GlobalRunSlotsFull(run.agentId, globalCount, globalLimit);
}

export async function assertAgentRunSlotFree(tx: Pick<Db, "select" | "execute">, run: ClaimingRun) {
  const [row] = await tx
    .select({
      limit: maxConcurrentRunsSql(),
      count: sql<number>`(SELECT count(*)::int FROM ${heartbeatRuns} WHERE ${runningCountWhereSql(run)})`,
    })
    .from(agents)
    .where(and(eq(agents.id, run.agentId), eq(agents.companyId, run.companyId)));
  if (!row) return;
  const count = Number(row.count ?? 0);
  const limit = Number(row.limit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
  await assertGlobalRunSlotFree(tx, run);
}

export async function assertNoExternalOverlapAndRunSlotFree(
  tx: ExternalAdmissionTransaction,
  run: ClaimingRun,
): Promise<void> {
  const rows = await tx.execute<{
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
    runningCount: number;
    agentLimit: number | null;
  }>(sql`
    SELECT
      ${externalOverlapSubqueriesSql(run.companyId, run.agentId)},
      (
        SELECT count(*)::int FROM ${heartbeatRuns}
        WHERE ${runningCountWhereSql(run)}
      ) AS "runningCount",
      (
        SELECT ${maxConcurrentRunsSql()} FROM ${agents}
        WHERE ${agents.id} = ${run.agentId} AND ${agents.companyId} = ${run.companyId}
      ) AS "agentLimit"
  `);
  const row = extractSingleSqlRow<{
    hasHold: boolean;
    hasMuse: boolean;
    dotBindingId: string | null;
    hasClaimed: boolean;
    runningCount: number;
    agentLimit: number | null;
  }>(rows, "assertNoExternalOverlapAndRunSlotFree");
  await resolveExternalOverlapCheck(tx, run.companyId, run.agentId, {
    hasHold: Boolean(row.hasHold),
    hasMuse: Boolean(row.hasMuse),
    dotBindingId: row.dotBindingId ?? null,
    hasClaimed: Boolean(row.hasClaimed),
  });
  if (row.agentLimit == null) return;
  const count = Number(row.runningCount ?? 0);
  const limit = Number(row.agentLimit);
  if (count >= limit) throw new AgentRunSlotsFull(run.agentId, count, limit);
  await assertGlobalRunSlotFree(tx, run);
}
