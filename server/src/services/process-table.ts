import { execFile } from "node:child_process";

/** One process of this host. `startedAt` is epoch milliseconds, whole seconds. */
export type ProcessTableRow = { pid: number; ppid: number; pgid: number; startedAt: number };

/**
 * Every process on this host, from one `ps` call. Start times are read in UTC,
 * so they do not depend on this server's time zone, on a zone change since it
 * started, or on the repeated hour at the end of daylight saving time.
 *
 * A start time that cannot be parsed is `Infinity`: no caller may read it as
 * proof that a process is older or newer than anything. Throws when `ps` fails
 * (always on Windows) or the table misses this very process.
 */
export async function listProcessTable(): Promise<ProcessTableRow[]> {
  const stdout = await new Promise<string>((resolve, reject) => execFile("ps", ["-A", "-o", "pid=,ppid=,pgid=,lstart="],
    { encoding: "utf8", timeout: 5_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
    (error, output) => error ? reject(error) : resolve(output)));
  const rows: ProcessTableRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const startedAt = Date.parse(`${match[4]} UTC`);
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]),
      startedAt: Number.isFinite(startedAt) ? startedAt : Number.POSITIVE_INFINITY });
  }
  if (!rows.some(row => row.pid === process.pid)) throw new Error("process_table_incomplete");
  return rows;
}
