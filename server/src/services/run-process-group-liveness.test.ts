import { describe, expect, it } from "vitest";
import type { ProcessTableRow } from "./process-table.js";
import { recordedGroupBelongsToRun, RUN_GROUP_SURVIVOR_GRACE_MS } from "./run-process-group-liveness.js";

const GROUP = 28_820;
const FINISHED_AT = Date.parse("2026-10-26T13:13:00.000Z");
const DAY_MS = 86_400_000;

const run = (patch: Partial<Parameters<typeof recordedGroupBelongsToRun>[0]> = {}) => ({
  processGroupId: GROUP, processStartedAt: new Date(FINISHED_AT - 3_600_000), finishedAt: new Date(FINISHED_AT), ...patch,
});
const member = (pid: number, startedAt: number, pgid = GROUP): ProcessTableRow => ({ pid, ppid: 1, pgid, startedAt });

describe("recordedGroupBelongsToRun", () => {
  it("reads a leaderless group whose members all started long after the run as another group", () => {
    expect(recordedGroupBelongsToRun(run(), [member(35_225, FINISHED_AT + 35 * DAY_MS), member(38_676, FINISHED_AT + 35 * DAY_MS),
      member(7, FINISHED_AT - DAY_MS, 7)])).toBe(false);
  });

  it("keeps a group with a member that started before the run finished", () => {
    expect(recordedGroupBelongsToRun(run(), [member(35_225, FINISHED_AT + 35 * DAY_MS), member(30_001, FINISHED_AT - 60_000)])).toBe(true);
  });

  it("keeps a group whose youngest evidence is within the grace period, and releases it one second later", () => {
    expect(recordedGroupBelongsToRun(run(), [member(30_001, FINISHED_AT + RUN_GROUP_SURVIVOR_GRACE_MS)])).toBe(true);
    expect(recordedGroupBelongsToRun(run(), [member(30_001, FINISHED_AT + RUN_GROUP_SURVIVOR_GRACE_MS + 1_000)])).toBe(false);
  });

  it("judges a live group leader like any other member", () => {
    // Recorded process 30_000 ran in the group of its wrapper, PID 28_820.
    expect(recordedGroupBelongsToRun(run(), [member(GROUP, FINISHED_AT - 7_200_000)])).toBe(true);
    // PID 28_820 was assigned again after the run: the run's group was empty by then.
    expect(recordedGroupBelongsToRun(run(), [member(GROUP, FINISHED_AT + DAY_MS), member(28_821, FINISHED_AT + DAY_MS)])).toBe(false);
  });

  it.each([
    ["no finish time", run({ finishedAt: null }), [member(35_225, FINISHED_AT + DAY_MS)]],
    ["an unreadable process table", run(), null],
    ["no member in the table", run(), [member(7, FINISHED_AT + DAY_MS, 7)]],
    ["a member with an unreadable start time", run(), [member(35_225, FINISHED_AT + DAY_MS), member(35_226, Number.POSITIVE_INFINITY)]],
    ["a process start recorded after the run finished", run({ processStartedAt: new Date(FINISHED_AT + 1_000) }),
      [member(35_225, FINISHED_AT + DAY_MS)]],
  ] as const)("keeps the group on %s", (_name, recorded, processes) => {
    expect(recordedGroupBelongsToRun(recorded, processes)).toBe(true);
  });

  it("does not need the recorded process start", () => {
    expect(recordedGroupBelongsToRun(run({ processStartedAt: null }), [member(35_225, FINISHED_AT + DAY_MS)])).toBe(false);
    expect(recordedGroupBelongsToRun(run({ processStartedAt: null }), [member(35_225, FINISHED_AT - 1_000)])).toBe(true);
  });
});
