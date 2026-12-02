import type { ProcessTableRow } from "./process-table.js";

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
