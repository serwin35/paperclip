import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { readProcessStartedAt } from "./hot-restart.js";
import { listProcessTable } from "./process-table.js";

describe.skipIf(process.platform === "win32")("listProcessTable", () => {
  it("lists this process and reports the same start time as the single-process reader", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore", detached: true });
    await once(child, "spawn");
    try {
      const rows = await listProcessTable();
      expect(rows.find(row => row.pid === process.pid)).toMatchObject({ ppid: process.ppid });
      const row = rows.find(candidate => candidate.pid === child.pid);
      expect(row).toMatchObject({ ppid: process.pid, pgid: child.pid });
      // `lstart` has whole seconds; Linux reads `/proc` to 10 ms. Same second either way.
      const readerStartedAt = new Date((await readProcessStartedAt(child.pid!))!).getTime();
      expect(Math.abs(row!.startedAt - readerStartedAt)).toBeLessThan(1_000);
    } finally {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  });
});
