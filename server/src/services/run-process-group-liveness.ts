import { logger } from "../middleware/logger.js";
import { readProcessStartedAt } from "./hot-restart.js";
import { listProcessTable, type ProcessTableRow } from "./process-table.js";

/**
 * How long after a run finished a process may start and still count as that
 * run's: room for a surviving child to start a successor, plus clock slack.
 *
 * Known gap. A child that outlives the run and starts a process later than
 * this leaves, once every older member has exited, a group of late members
 * only, which is read as someone else's group. The same happens if the clock
 * was set back by more than this between a child's start and the run's end.
 * The group leader (the agent process) is gone in both cases; what is missed
 * is a background process, the kind this check already cannot see once a child
 * calls `setsid()` or `setpgid()`.
 */
export const RUN_GROUP_SURVIVOR_GRACE_MS = 600_000;

type RecordedRunGroup = { processGroupId: number | null; processStartedAt: Date | null; finishedAt: Date | null };

/**
 * Whether a live process group carrying a finished run's recorded id may still
 * hold that run's processes. Group ids are PIDs and are reused, so a live id
 * alone proves nothing. The kernel never reassigns a PID while a group with
 * that id has members, so the run's own group has had members ever since the
 * run: a group whose members all started later than the grace period after
 * `finishedAt` is a different one. Missing or inconsistent evidence always
 * counts as the run's group.
 *
 * `processes` is one host process table, or `null` when it could not be read.
 * It may be older than the caller's liveness probe: members that appear later
 * started later still, so they cannot turn a different group into the run's.
 */
export function recordedGroupBelongsToRun(run: RecordedRunGroup, processes: readonly ProcessTableRow[] | null): boolean {
  if (!run.processGroupId || !run.finishedAt || !processes) return true;
  const finishedAt = run.finishedAt.getTime();
  // A process cannot start after its own run finished: the clocks disagree.
  if (run.processStartedAt && run.processStartedAt.getTime() > finishedAt) return true;
  const members = processes.filter(row => row.pgid === run.processGroupId);
  // Alive for the caller, absent here: this table cannot judge the group.
  if (!members.length) return true;
  const latestRunStart = finishedAt + RUN_GROUP_SURVIVOR_GRACE_MS;
  return members.some(row => !Number.isFinite(row.startedAt) || row.startedAt <= latestRunStart);
}

/**
 * What one process table says about a finished run's recorded group: whether it
 * may still hold the run's processes, and when its oldest member started
 * (`null` when the table cannot judge the group). See `recordedGroupBelongsToRun`.
 */
export function judgeRecordedRunGroup(run: RecordedRunGroup, processes: readonly ProcessTableRow[] | null):
  { belongs: boolean; oldestMemberStartedAt: number | null } {
  const members = run.processGroupId && processes ? processes.filter(row => row.pgid === run.processGroupId) : [];
  const starts = members.map(row => row.startedAt).filter(Number.isFinite);
  return {
    belongs: recordedGroupBelongsToRun(run, processes),
    oldestMemberStartedAt: starts.length ? Math.min(...starts) : null,
  };
}

/**
 * How far an observed process start may lie from the recorded one for the same
 * process. The two come from different clocks and precisions: `ps -o lstart=`
 * and Linux `btime` have whole seconds, and a start the adapter or runner
 * records itself is `new Date()` taken after `spawn()` returned, which under
 * heavy load can be more than a second after the fork.
 *
 * Erring large is the safe direction: a PID reused within this window of the
 * previous start is read as the same process and keeps its block, which was
 * the behaviour before any start comparison. Reaching that needs the whole PID
 * space to wrap within seconds.
 *
 * Known gap (Linux): the start is derived from `btime`, which the kernel moves
 * on every wall-clock step (NTP step, VM resume). After a step larger than this
 * window the same process reads as a different one. macOS reads the immutable
 * `p_start`, so it is not affected.
 */
export const PROCESS_START_MATCH_TOLERANCE_MS = 5_000;

/** Whether an observed start identifies the recorded process. Unreadable times count as the same process. */
export function sameProcessStart(observed: Date, recorded: Date): boolean {
  const difference = Math.abs(observed.getTime() - recorded.getTime());
  return !Number.isFinite(difference) || difference <= PROCESS_START_MATCH_TOLERANCE_MS;
}

/** Host probes behind `recordedRunProcessesAlive`. Create one set per evaluation so the process table is read once. */
export type RunProcessProbes = {
  /** True only when the OS reports no such process (`ESRCH`); a negative id probes a group. */
  absent(pid: number): boolean;
  /** The process start as an ISO string, or `null` when it cannot be read. */
  readStartedAt(pid: number): Promise<string | null>;
  /** One host process table, or `null` when it cannot be read. */
  processTable(): Promise<readonly ProcessTableRow[] | null>;
};

export function createRunProcessProbes(): RunProcessProbes {
  let table: Promise<ProcessTableRow[] | null> | undefined;
  return {
    absent(pid) {
      try { process.kill(pid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    },
    readStartedAt: pid => readProcessStartedAt(pid).catch(() => null),
    processTable: () => (table ??= listProcessTable().catch(() => null)),
  };
}

export type RecordedRunProcesses = RecordedRunGroup & { id: string; processPid: number | null };

/**
 * Whether a finished run's recorded process and process group still run on
 * this host. Probes never signal or stop anything.
 *
 * - The PID counts only while its start matches the recorded one
 *   (`sameProcessStart`); an unreadable start keeps it alive.
 * - A PID now held by another process that also led the recorded group means
 *   the group id was reused as well.
 * - A live group without its recorded process is the run's only while
 *   `recordedGroupBelongsToRun` says so. Releasing it leaves an `info` log.
 */
export async function recordedRunProcessesAlive(run: RecordedRunProcesses, probes: RunProcessProbes = createRunProcessProbes()):
  Promise<{ processAlive: boolean; groupAlive: boolean }> {
  let processAlive = Boolean(run.processPid && !probes.absent(run.processPid));
  let groupAlive = Boolean(run.processGroupId && !probes.absent(-run.processGroupId));
  if (processAlive && run.processStartedAt) {
    const observed = await probes.readStartedAt(run.processPid!);
    if (observed && !sameProcessStart(new Date(observed), run.processStartedAt)) {
      processAlive = false;
      if (run.processGroupId === run.processPid) groupAlive = false;
    }
  }
  if (groupAlive && !processAlive) {
    const judged = judgeRecordedRunGroup(run, await probes.processTable());
    if (!judged.belongs) {
      groupAlive = false;
      logReleasedRunGroup(run, judged.oldestMemberStartedAt);
    }
  }
  return { processAlive, groupAlive };
}

/** Task lists repeat the same judgement on every read, so each release is logged once per server process. */
const loggedRunGroupReleases = new Set<string>();
const LOGGED_RUN_GROUP_RELEASES_MAX = 1_000;

function logReleasedRunGroup(run: RecordedRunProcesses, oldestMemberStartedAt: number | null) {
  const key = `${run.id}:${run.processGroupId}:${oldestMemberStartedAt}`;
  if (loggedRunGroupReleases.has(key)) return;
  loggedRunGroupReleases.add(key);
  if (loggedRunGroupReleases.size > LOGGED_RUN_GROUP_RELEASES_MAX) {
    loggedRunGroupReleases.delete(loggedRunGroupReleases.values().next().value!);
  }
  logger.info({
    runId: run.id,
    pgid: run.processGroupId,
    oldestMemberStartedAt: oldestMemberStartedAt === null ? null : new Date(oldestMemberStartedAt).toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
  }, "Run process group id now belongs to later processes; treating the run's group as gone");
}
