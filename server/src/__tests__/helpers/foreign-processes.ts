import { spawn } from "node:child_process";
import { once } from "node:events";
import { readProcessStartedAt } from "../../services/hot-restart.js";

/**
 * Real host processes that stand in for processes that took over a finished
 * run's recorded PID or group id. Call `cleanup()` after each test.
 */
export function createForeignProcesses() {
  const spawned: number[] = [];
  const startedAt = async (pid: number) => new Date((await readProcessStartedAt(pid))!).getTime();

  return {
    startedAt,

    /** A detached process: it leads its own group, as a local run's process does. */
    async detachedProcess() {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { stdio: "ignore", detached: true });
      await once(child, "spawn");
      spawned.push(child.pid!);
      return { pid: child.pid!, startedAt: await startedAt(child.pid!) };
    },

    /** A group that outlived its leader: `sh` leaves `sleep` in its group and exits. */
    async leaderlessGroup() {
      const leader = spawn("/bin/sh", ["-c", "sleep 300 >/dev/null 2>&1 & echo $!"],
        { stdio: ["ignore", "pipe", "ignore"], detached: true });
      let stdout = "";
      leader.stdout!.on("data", chunk => { stdout += String(chunk); });
      await once(leader, "close");
      const survivorPid = Number(stdout.trim());
      if (!(survivorPid > 0)) throw new Error(`Leaderless group fixture printed no PID: ${JSON.stringify(stdout)}`);
      spawned.push(survivorPid);
      return { groupId: leader.pid!, survivorPid, survivorStartedAt: await startedAt(survivorPid) };
    },

    cleanup() {
      for (const pid of spawned.splice(0)) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    },
  };
}
