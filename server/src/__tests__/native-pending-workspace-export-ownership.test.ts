import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { OWNABLE_KINDS } from "../services/recovery/ownership-registry.js";

const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

suite("native_pending_workspace_export on the shared ownership path", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";
  let agentId = "";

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

  afterAll(async () => { await db?.$client.end(); await temporary?.cleanup(); });

  async function run(runnerProfileJson: Record<string, unknown>) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId, agentId, invocationSource: "assignment", status: "failed",
      runtimeMode: "native", finishedAt: new Date(), runnerProfileJson });
    return id;
  }
  const reference = (state: "prepared" | "finalized") => ({ nativeWorkspaceSync: {
    schema: "paperclip.native-workspace-sync/v1", state, descriptorSha256: "a".repeat(64), baselineSha256: "b".repeat(64),
    finalHostSha256: null, workspaceId: randomUUID(), leaseId: randomUUID(), providerLeaseId: "provider-lease",
    remoteCwd: "/workspace", resourceDisposition: null } });

  it("lists only the runs whose sync reference is still prepared, owned by the run", async () => {
    const prepared = await run(reference("prepared"));
    await run(reference("finalized"));
    await run({});
    const kind = OWNABLE_KINDS.find(candidate => candidate.id === "native_pending_workspace_export")!;
    const listed = await kind.listInProgress!(db, 200, 0);
    expect(listed.truncated).toBe(false);
    expect(listed.records.map(record => record.recordId)).toEqual([prepared]);
    expect(listed.records[0]!.owner).toMatchObject({ kind: "run" });
  }, 60_000);
});
