import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, decisionRetention, heartbeatRunEvents, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { listAttentionRetentionCandidates } from "../services/attention-retention.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATTENTION_RETENTION_CANDIDATES_TEST_DATABASE_URL");
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("attention retention failed-run candidates", () => {
  let db!: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;

  beforeAll(async () => {
    if (!externalUrl) temporary = await startEmbeddedPostgresTestDatabase("attention-retention-candidates-");
    db = createDb(externalUrl ?? temporary!.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Retention", issuePrefix: `R${companyId.slice(0, 6)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    return { companyId, agentId };
  }

  async function exhaustedRun(owner: { companyId: string; agentId: string }, contextSnapshot: Record<string, unknown>,
    input: { status?: string; exhausted?: boolean } = {}) {
    const [run] = await db.insert(heartbeatRuns).values({ ...owner, status: input.status ?? "failed", contextSnapshot })
      .returning({ id: heartbeatRuns.id });
    if (input.exhausted !== false) {
      await db.insert(heartbeatRunEvents).values({ ...owner, runId: run.id, seq: 1, eventType: "lifecycle",
        message: "Bounded retry exhausted after 3 attempts" });
    }
    return run.id;
  }

  const failedRuns = async (scope: Parameters<typeof listAttentionRetentionCandidates>[1]) =>
    (await listAttentionRetentionCandidates(db, { ...scope, sourceKind: "failed_run" }))
      .map(candidate => ({ sourceId: candidate.sourceId, issueId: candidate.issueId }));

  it("matches a scoped issue the way the reported issue id is derived", async () => {
    const owner = await seedCompany();
    const issue = randomUUID(), other = randomUUID();
    // A large snapshot is stored out of line, as production snapshots are.
    const padding = Array.from({ length: 400 }, () => randomUUID()).join("");
    const byIssue = await exhaustedRun(owner, { issueId: issue, padding });
    const byTask = await exhaustedRun(owner, { taskId: issue });
    const byTaskUnderNullIssue = await exhaustedRun(owner, { issueId: null, taskId: issue });
    const issueWins = await exhaustedRun(owner, { issueId: issue, taskId: other });
    // The reported issue id of these runs is not `issue`, so the scope excludes them.
    await exhaustedRun(owner, { issueId: other, taskId: issue });
    await exhaustedRun(owner, { issueId: "", taskId: issue });
    await exhaustedRun(owner, { padding });
    await exhaustedRun(owner, { issueId: issue }, { exhausted: false });
    await exhaustedRun(owner, { issueId: issue }, { status: "succeeded" });
    const decoy = await seedCompany();
    const decoyRun = await exhaustedRun(decoy, { issueId: issue });

    const expected = [byIssue, byTask, byTaskUnderNullIssue, issueWins].sort()
      .map(sourceId => ({ sourceId, issueId: issue }));
    expect(await failedRuns({ companyId: owner.companyId, issueId: issue })).toEqual(expected);
    expect(await failedRuns({ companyId: owner.companyId, issueIds: [randomUUID(), issue] })).toEqual(expected);
    expect(await failedRuns({ issueIds: [issue] })).toEqual(
      [...expected, { sourceId: decoyRun, issueId: issue }].sort((a, b) => a.sourceId.localeCompare(b.sourceId)));
    expect(await failedRuns({ companyId: owner.companyId, issueId: randomUUID() })).toEqual([]);
  });

  it("reports the derived issue id and skips kept or archived runs without a scoped issue", async () => {
    const owner = await seedCompany();
    const issue = randomUUID(), task = randomUUID();
    const byIssue = await exhaustedRun(owner, { issueId: issue, taskId: task });
    const byTask = await exhaustedRun(owner, { taskId: task });
    const unlinked = await exhaustedRun(owner, {});
    const kept = await exhaustedRun(owner, { issueId: issue });
    const archived = await exhaustedRun(owner, { issueId: issue });
    const retention = { companyId: owner.companyId, sourceKind: "failed_run", sourceActivityAt: new Date() };
    await db.insert(decisionRetention).values([
      { ...retention, sourceId: kept, keep: true },
      { ...retention, sourceId: archived, keep: false, archivedAt: new Date() },
      { ...retention, sourceId: byTask, keep: false },
    ]);

    expect(await failedRuns({ companyId: owner.companyId })).toEqual([
      { sourceId: byIssue, issueId: issue }, { sourceId: byTask, issueId: task }, { sourceId: unlinked, issueId: null },
    ].sort((a, b) => a.sourceId.localeCompare(b.sourceId)));
  });

  it("reads the run snapshot only for the page of candidates", async () => {
    const owner = await seedCompany();
    for (let index = 0; index < 3; index += 1) await exhaustedRun(owner, { issueId: randomUUID() });
    const statements: string[] = [];
    const capture = createDb(externalUrl ?? temporary!.connectionString, { maxConnections: 1 });
    capture.$client.options.debug = (_connection: number, query: string) => { statements.push(query); };
    try {
      await listAttentionRetentionCandidates(capture, { companyId: owner.companyId, sourceKind: "failed_run" });
    } finally {
      await capture.$client.end({ timeout: 1 });
    }
    const candidateSql = statements.find(statement => statement.includes("with source_candidates"));
    expect(candidateSql).toBeDefined();
    // PostgreSQL computes a select list before it sorts and limits. The paged
    // subquery must therefore not mention the snapshot: selecting it there
    // reads the out-of-line value of every exhausted run, not of one page.
    const page = candidateSql!.slice(candidateSql!.indexOf("from (select"), candidateSql!.indexOf(") page"));
    expect(page).toContain("limit");
    expect(page).not.toContain("context_snapshot");
  });
});
