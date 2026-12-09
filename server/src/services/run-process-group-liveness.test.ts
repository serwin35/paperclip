import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listProcessTable, type ProcessTableRow } from "./process-table.js";
import {
  createRunProcessProbes, PROCESS_START_MATCH_TOLERANCE_MS, recordedGroupBelongsToRun, recordedRunProcessesAlive,
  RUN_GROUP_SURVIVOR_GRACE_MS, sameProcessStart, type RecordedRunProcesses, type RunProcessProbes,
} from "./run-process-group-liveness.js";

const { info } = vi.hoisted(() => ({ info: vi.fn() }));
vi.mock("../middleware/logger.js", () => ({ logger: { info } }));
vi.mock("./process-table.js", () => ({ listProcessTable: vi.fn(async () => []) }));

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

describe("sameProcessStart", () => {
  const recorded = new Date("2026-12-09T12:00:00.740Z");
  it.each([
    ["the same second, read without milliseconds", "2026-12-09T12:00:00.000Z", true],
    ["an observed start later than the record", "2026-12-09T12:00:01.000Z", true],
    ["exactly the tolerance earlier", new Date(recorded.getTime() - PROCESS_START_MATCH_TOLERANCE_MS).toISOString(), true],
    ["exactly the tolerance later", new Date(recorded.getTime() + PROCESS_START_MATCH_TOLERANCE_MS).toISOString(), true],
    ["one millisecond past the tolerance, earlier", new Date(recorded.getTime() - PROCESS_START_MATCH_TOLERANCE_MS - 1).toISOString(), false],
    ["one millisecond past the tolerance, later", new Date(recorded.getTime() + PROCESS_START_MATCH_TOLERANCE_MS + 1).toISOString(), false],
    ["an unparsable observation", "not a date", true],
  ] as const)("judges %s", (_name, observed, same) => {
    expect(sameProcessStart(new Date(observed), recorded)).toBe(same);
  });
});

describe("recordedRunProcessesAlive", () => {
  const PID = 41_000;
  const SPAWNED_AT = Date.parse("2026-12-09T12:00:00.740Z");
  const RUN_FINISHED_AT = SPAWNED_AT + 3_600_000;

  beforeEach(() => info.mockClear());

  /** Probes over a fixed host: `live` ids answer the signal probe; groups are probed as negative ids. */
  function host(state: { live: number[]; startedAt?: Record<number, string | null>; table?: ProcessTableRow[] | null }) {
    const probes = {
      absent: vi.fn((pid: number) => !state.live.includes(pid)),
      readStartedAt: vi.fn(async (pid: number) => state.startedAt?.[pid] ?? null),
      processTable: vi.fn(async () => state.table ?? null),
    } satisfies RunProcessProbes;
    return probes;
  }
  const finishedRun = (patch: Partial<RecordedRunProcesses> = {}): RecordedRunProcesses => ({
    id: `run-${randomUUID()}`, processPid: PID, processGroupId: PID, processStartedAt: new Date(SPAWNED_AT),
    finishedAt: new Date(RUN_FINISHED_AT), ...patch,
  });

  it("keeps the run's own process whose start was recorded at spawn time with milliseconds", async () => {
    const probes = host({ live: [PID, -PID], startedAt: { [PID]: "2026-12-09T12:00:00.000Z" } });
    await expect(recordedRunProcessesAlive(finishedRun(), probes)).resolves.toEqual({ processAlive: true, groupAlive: true });
    expect(probes.processTable).not.toHaveBeenCalled();
  });

  it("keeps the run's own process when spawn() returned seconds after the fork", async () => {
    const probes = host({ live: [PID, -PID], startedAt: { [PID]: "2026-12-09T12:00:00.000Z" } });
    await expect(recordedRunProcessesAlive(finishedRun({ processStartedAt: new Date("2026-12-09T12:00:03.100Z") }), probes))
      .resolves.toEqual({ processAlive: true, groupAlive: true });
  });

  it("keeps a live process of a run that recorded no group", async () => {
    const probes = host({ live: [PID], startedAt: { [PID]: "2026-12-09T12:00:00.000Z" } });
    await expect(recordedRunProcessesAlive(finishedRun({ processGroupId: null }), probes))
      .resolves.toEqual({ processAlive: true, groupAlive: false });
  });

  it("drops a PID and the group it leads once another process holds that PID", async () => {
    const probes = host({ live: [PID, -PID], startedAt: { [PID]: "2026-12-10T08:00:00.000Z" } });
    await expect(recordedRunProcessesAlive(finishedRun(), probes)).resolves.toEqual({ processAlive: false, groupAlive: false });
    expect(probes.processTable).not.toHaveBeenCalled();
  });

  it("keeps the PID when its start cannot be read", async () => {
    const probes = host({ live: [PID, -PID], startedAt: { [PID]: null } });
    await expect(recordedRunProcessesAlive(finishedRun(), probes)).resolves.toEqual({ processAlive: true, groupAlive: true });
  });

  it("releases a leaderless group of late members once and logs it once", async () => {
    const run = finishedRun();
    const lateStart = RUN_FINISHED_AT + 35 * DAY_MS;
    const state = { live: [-PID], table: [member(35_225, lateStart + 5_000, PID), member(35_226, lateStart, PID)] };
    await expect(recordedRunProcessesAlive(run, host(state))).resolves.toEqual({ processAlive: false, groupAlive: false });
    expect(info).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith({
      runId: run.id, pgid: PID, oldestMemberStartedAt: new Date(lateStart).toISOString(), finishedAt: new Date(RUN_FINISHED_AT).toISOString(),
    }, expect.stringContaining("treating the run's group as gone"));
    await expect(recordedRunProcessesAlive(run, host(state))).resolves.toEqual({ processAlive: false, groupAlive: false });
    expect(info).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a member started within the grace period", { table: [member(35_225, RUN_FINISHED_AT + RUN_GROUP_SURVIVOR_GRACE_MS)] }, {}],
    ["an unreadable process table", { table: null }, {}],
    ["no finish time", { table: [member(35_225, RUN_FINISHED_AT + DAY_MS, PID)] }, { finishedAt: null }],
  ] as const)("keeps a leaderless group on %s", async (_name, state, patch) => {
    const table = state.table?.map(row => ({ ...row, pgid: PID })) ?? null;
    const probes = host({ live: [-PID], table });
    await expect(recordedRunProcessesAlive(finishedRun(patch), probes)).resolves.toEqual({ processAlive: false, groupAlive: true });
    expect(info).not.toHaveBeenCalled();
  });

  it("reads the host process table at most once per probe set", async () => {
    const probes = createRunProcessProbes();
    await Promise.all([probes.processTable(), probes.processTable()]);
    await probes.processTable();
    expect(listProcessTable).toHaveBeenCalledTimes(1);
  });
});
