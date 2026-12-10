import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("native_pending_workspace_export on the shared ownership path", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";
  const kind = () => OWNABLE_KINDS.find(candidate => candidate.id === "native_pending_workspace_export")!;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-native-pending-workspace-export-");
    db = createDb(temporary.connectionString);
    companyId = randomUUID();
    agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "NPX",
      requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Coder", role: "engineer", status: "idle",
      adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
  }, 60_000);

  afterEach(async () => { await db.delete(heartbeatRuns); });
  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  const runValues = (runnerProfileJson: Record<string, unknown>) => ({ id: randomUUID(), companyId, agentId,
    invocationSource: "assignment", status: "failed", runtimeMode: "native", finishedAt: new Date(), runnerProfileJson });
  async function run(runnerProfileJson: Record<string, unknown>) {
    const values = runValues(runnerProfileJson);
    await db.insert(heartbeatRuns).values(values);
    return values.id;
  }
  const reference = (state: "prepared" | "finalized") => ({ nativeWorkspaceSync: {
    schema: "paperclip.native-workspace-sync/v1", state, descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64),
    finalHostSha256: null, workspaceId: randomUUID(), leaseId: randomUUID(), providerLeaseId: "provider-lease",
    remoteCwd: "/workspace", resourceDisposition: null } });

  it("lists only the runs whose sync reference is still prepared, owned by the run", async () => {
    const prepared = await run(reference("prepared"));
    await run(reference("finalized"));
    await run({});
    // Not a sync reference (readNativeWorkspaceSyncReference needs a workspace id), so nothing to export.
    await run({ nativeWorkspaceSync: { state: "prepared" } });
    const listed = await kind().listInProgress!(db, 200, 0);
    expect(listed.truncated).toBe(false);
    expect(listed.records.map(record => record.recordId)).toEqual([prepared]);
    expect(listed.records[0]!.owner).toMatchObject({ kind: "run" });
  }, 60_000);

  it("finds them through the workspace index, not by reading every run's profile", async () => {
    const profile = { adapterDispatch: { adapterType: "paperclip_runner" }, padding: "x".repeat(4_000) };
    for (let batch = 0; batch < 10; batch += 1) {
      await db.insert(heartbeatRuns).values(Array.from({ length: 300 }, () => runValues(profile)));
    }
    await run(reference("prepared"));
    await db.$client`analyze heartbeat_runs`;
    const planDb = createDb(temporary!.connectionString, { maxConnections: 1 });
    try {
      const { queries } = await captureClientQueries(planDb, () => kind().listInProgress!(planDb, 200, 0));
      const listing = queries.find(query => query.query.includes('from "heartbeat_runs"'));
      expect(listing).toBeDefined();
      const nodes = await explainGenericPlan(planDb, listing!);
      expect(nodes.some(node => node.index === "heartbeat_runs_company_native_workspace_idx"), JSON.stringify(nodes)).toBe(true);
      expect(nodes.some(node => node.type === "Seq Scan" && node.relation === "heartbeat_runs"), JSON.stringify(nodes)).toBe(false);
    } finally {
      await planDb.$client.end();
    }
  }, 120_000);
});
