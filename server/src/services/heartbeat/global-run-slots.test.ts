import { describe, expect, it } from "vitest";
import { createGlobalRunSlotLine, globalMaxConcurrentRuns, runsOnHost } from "./global-run-slots.js";

describe("globalMaxConcurrentRuns", () => {
  it("reads an integer of at least 1", () => {
    expect(globalMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: "8" })).toBe(8);
    expect(globalMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: " 1 " })).toBe(1);
  });

  it("applies no cap when the variable is unset, empty, or not an integer of at least 1", () => {
    for (const value of [undefined, "", "  ", "0", "-2", "2.5", "eight", "8 runs"]) {
      expect(globalMaxConcurrentRuns({ PAPERCLIP_MAX_CONCURRENT_RUNS: value })).toBeNull();
    }
  });
});

describe("runsOnHost", () => {
  it("counts local adapters and runner providers that run on this host", () => {
    expect(runsOnHost({ adapterType: "claude_local", adapterConfig: {} })).toBe(true);
    expect(runsOnHost({ adapterType: "process", adapterConfig: {} })).toBe(true);
    expect(runsOnHost({ adapterType: "paperclip_runner", adapterConfig: { provider: "acpx" } })).toBe(true);
    expect(runsOnHost({ adapterType: "paperclip_runner", adapterConfig: {} })).toBe(true);
  });

  it("leaves out adapters and runner providers that run off this host", () => {
    expect(runsOnHost({ adapterType: "http", adapterConfig: {} })).toBe(false);
    expect(runsOnHost({ adapterType: "openclaw_gateway", adapterConfig: {} })).toBe(false);
    expect(runsOnHost({ adapterType: "cursor_cloud", adapterConfig: {} })).toBe(false);
    expect(runsOnHost({ adapterType: "paperclip_runner", adapterConfig: { provider: "claude_managed" } })).toBe(false);
  });
});

describe("createGlobalRunSlotLine", () => {
  it("owes free slots to the agents waiting ahead first", () => {
    const line = createGlobalRunSlotLine();
    line.settle("a", { waitsForSlot: true, started: 0 });
    line.settle("b", { waitsForSlot: true, started: 0 });

    expect(line.slotsFor("a", 1)).toBe(1);
    expect(line.slotsFor("b", 1)).toBe(0);
    expect(line.slotsFor("b", 2)).toBe(1);
    // An agent outside the line comes after everyone in it.
    expect(line.slotsFor("finished", 2)).toBe(0);
    expect(line.slotsFor("finished", 3)).toBe(1);
    expect(line.next(1)).toEqual(["a"]);
    expect(line.next(0)).toEqual([]);
  });

  it("keeps a waiting agent's place until it starts a run, then sends it to the back", () => {
    const line = createGlobalRunSlotLine();
    line.settle("a", { waitsForSlot: true, started: 0 });
    line.settle("b", { waitsForSlot: true, started: 0 });
    line.settle("a", { waitsForSlot: true, started: 0 });
    expect(line.next(2)).toEqual(["a", "b"]);

    line.settle("a", { waitsForSlot: true, started: 1 });
    expect(line.next(2)).toEqual(["b", "a"]);
  });

  it("drops an agent that no longer waits for a slot", () => {
    const line = createGlobalRunSlotLine();
    line.settle("a", { waitsForSlot: true, started: 0 });
    line.settle("b", { waitsForSlot: true, started: 0 });
    line.settle("a", { waitsForSlot: false, started: 1 });
    line.settle("c", { waitsForSlot: false, started: 0 });

    expect(line.next(5)).toEqual(["b"]);
    expect(line.size).toBe(1);
  });
});
