import { agents, heartbeatRuns, type Db } from "@paperclipai/db";
import { and, eq, notInArray, sql, type SQL } from "drizzle-orm";
import { logger } from "../../middleware/logger.js";

/**
 * Fork: an instance-wide cap on runs that execute on this host.
 *
 * `PAPERCLIP_MAX_CONCURRENT_RUNS` (an integer >= 1) caps how many runs of
 * on-host adapters run at once across every agent and company. It applies
 * together with each agent's own `maxConcurrentRuns`. It only limits new
 * starts: runs above the cap keep running, and the runs over it stay queued.
 * Unset (or invalid) keeps the upstream behaviour, where only the per-agent
 * limit applies.
 */
export const GLOBAL_MAX_CONCURRENT_RUNS_ENV = "PAPERCLIP_MAX_CONCURRENT_RUNS";

// Adapters whose runs execute off this host do not load it, so the cap
// neither counts nor holds them. Anything not listed here counts.
const OFF_HOST_ADAPTER_TYPES = ["http", "openclaw_gateway", "cursor_cloud"];
const OFF_HOST_RUNNER_PROVIDERS = ["cursor_cloud", "claude_managed", "aws_agentcore"];

const GLOBAL_RUN_SLOTS_LOCK_KEY = "paperclip:global-run-slots";

let warnedInvalidValue: string | null = null;

export function globalMaxConcurrentRuns(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env[GLOBAL_MAX_CONCURRENT_RUNS_ENV]?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  if (warnedInvalidValue !== raw) {
    warnedInvalidValue = raw;
    logger.warn({ value: raw }, `${GLOBAL_MAX_CONCURRENT_RUNS_ENV} is not an integer >= 1; no instance-wide run cap applies`);
  }
  return null;
}

export function runsOnHost(agent: { adapterType: string; adapterConfig: unknown }): boolean {
  if (OFF_HOST_ADAPTER_TYPES.includes(agent.adapterType)) return false;
  if (agent.adapterType !== "paperclip_runner") return true;
  const config = agent.adapterConfig;
  const provider = config && typeof config === "object" ? (config as Record<string, unknown>).provider : null;
  return !(typeof provider === "string" && OFF_HOST_RUNNER_PROVIDERS.includes(provider));
}

/** `runsOnHost`, read in SQL on the `agents` table. */
function runsOnHostSql(): SQL {
  const list = (values: string[]) => sql.join(values.map(value => sql`${value}`), sql`, `);
  return sql`not (${agents.adapterType} in (${list(OFF_HOST_ADAPTER_TYPES)})
    or (${agents.adapterType} = 'paperclip_runner'
      and coalesce(${agents.adapterConfig}->>'provider', '') in (${list(OFF_HOST_RUNNER_PROVIDERS)})))`;
}

export async function countOnHostRunningRuns(db: Pick<Db, "select">, excludeRunIds: string[] = []): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(heartbeatRuns)
    .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
    .where(and(
      eq(heartbeatRuns.status, "running"),
      runsOnHostSql(),
      excludeRunIds.length > 0 ? notInArray(heartbeatRuns.id, excludeRunIds) : undefined,
    ));
  return Number(row?.count ?? 0);
}

/**
 * Serializes every on-host claim of the instance until the transaction ends,
 * so the count a claim reads and the run it marks `running` commit together.
 * Taken after the agent's own admission lock, always in that order.
 */
export async function lockGlobalRunSlots(tx: Pick<Db, "execute">) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${GLOBAL_RUN_SLOTS_LOCK_KEY}, 0))`);
}

/**
 * Hands freed instance-wide slots to the agents that waited longest for one.
 *
 * Every finished run asks only its own agent to start the next queued run.
 * Without this line the agent that just finished would take the freed slot
 * every time, and agents held by the cap would wait for as long as the
 * running agents keep work queued.
 */
export function createGlobalRunSlotLine() {
  // Insertion order is the waiting order.
  const waiting = new Set<string>();
  return {
    /** Free slots this agent may take: those not owed to agents waiting ahead of it. */
    slotsFor(agentId: string, freeSlots: number) {
      let ahead = 0;
      for (const id of waiting) {
        if (id === agentId) break;
        ahead += 1;
      }
      return Math.max(0, freeSlots - ahead);
    },
    /**
     * Records how a dispatch pass ended. An agent that still waits for a slot
     * keeps its place, unless it started a run, which sends it to the back.
     * Any other outcome leaves the line.
     */
    settle(agentId: string, outcome: { waitsForSlot: boolean; started: number }) {
      if (!outcome.waitsForSlot || outcome.started > 0) waiting.delete(agentId);
      if (outcome.waitsForSlot && !waiting.has(agentId)) waiting.add(agentId);
    },
    /** The agents owed the given number of free slots, front of the line first. */
    next(freeSlots: number) {
      return [...waiting].slice(0, Math.max(0, freeSlots));
    },
    get size() {
      return waiting.size;
    },
  };
}
