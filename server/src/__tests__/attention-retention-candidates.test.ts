import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, decisionRetention, heartbeatRunEvents, heartbeatRuns } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { ATTENTION_RETENTION_KIND_ORDER, listAttentionRetentionCandidates } from "../services/attention-retention.js";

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

  async function candidateSqlOf(scope: Parameters<typeof listAttentionRetentionCandidates>[1]) {
    const statements: { text: string; parameters: unknown[] }[] = [];
    const capture = createDb(externalUrl ?? temporary!.connectionString, { maxConnections: 1 });
    capture.$client.options.debug = (_connection: number, text: string, parameters: unknown[]) => { statements.push({ text, parameters }); };
    try {
      await listAttentionRetentionCandidates(capture, { ...scope, sourceKind: "failed_run" });
    } finally {
      await capture.$client.end({ timeout: 1 });
    }
    return statements.find(statement => statement.text.includes("with source_candidates"));
  }

  it("reads the run snapshot only for the page of candidates", async () => {
    const owner = await seedCompany();
    for (let index = 0; index < 3; index += 1) await exhaustedRun(owner, { issueId: randomUUID() });
    const candidateSql = (await candidateSqlOf({ companyId: owner.companyId }))?.text;
    expect(candidateSql).toBeDefined();
    // PostgreSQL computes a select list before it sorts and limits. The paged
    // subquery must therefore not mention the snapshot: selecting it there
    // reads the out-of-line value of every exhausted run, not of one page.
    const page = candidateSql!.slice(candidateSql!.indexOf("from (select"), candidateSql!.indexOf(") page"));
    expect(page).toContain("limit");
    expect(page).not.toContain("context_snapshot");
  });

  it("probes the exhaustion receipt per run only under an issue scope", async () => {
    const owner = await seedCompany();
    const issue = randomUUID();
    const scopedRun = await exhaustedRun(owner, { issueId: issue });
    await exhaustedRun(owner, { issueId: randomUUID() });
    // PostgreSQL does not turn an EXISTS that has an OFFSET into a join. Under an
    // issue scope that keeps the plan on the runs of the scoped issues. Without
    // a scope the join from the partial receipt index is the cheaper plan.
    const receipt = (candidateSql: string) =>
      candidateSql.slice(candidateSql.indexOf("from heartbeat_run_events e"), candidateSql.indexOf("company.status"));
    const scoped = (await candidateSqlOf({ companyId: owner.companyId, issueIds: [issue] }))!;
    expect(receipt(scoped.text)).toMatch(/like 'Bounded retry exhausted%' offset 0\)/);
    expect(receipt((await candidateSqlOf({ companyId: owner.companyId }))!.text)).not.toContain("offset");
    // The plan reads the receipt in a subplan of the run it filters, not in a join.
    const plan = (await db.$client.unsafe(`explain (costs off) ${scoped.text}`, scoped.parameters as never[]))
      .map(row => Object.values(row)[0]).join("\n");
    expect(plan).toMatch(/SubPlan \d+\n\s+->[^\n]* on heartbeat_run_events e/);
    expect(await failedRuns({ companyId: owner.companyId, issueIds: [issue] })).toEqual([{ sourceId: scopedRun, issueId: issue }]);
  });

  it("counts a run found by both its issue id and its task id once", async () => {
    const owner = await seedCompany();
    const issue = randomUUID(), other = randomUUID();
    const both = await exhaustedRun(owner, { issueId: issue, taskId: issue });
    const byTask = await exhaustedRun(owner, { taskId: issue });
    await exhaustedRun(owner, { issueId: other, taskId: issue });
    expect(await failedRuns({ companyId: owner.companyId, issueIds: [issue] }))
      .toEqual([both, byTask].sort().map(sourceId => ({ sourceId, issueId: issue })));
    expect(await failedRuns({ companyId: owner.companyId, issueIds: [issue, other] })).toHaveLength(3);
  });

  it("drops the runs of the issue half before it tests the snapshot in the task half", async () => {
    const owner = await seedCompany();
    const scoped = (await candidateSqlOf({ companyId: owner.companyId, issueIds: [randomUUID()] }))!.text;
    const taskHalf = scoped.slice(scoped.indexOf("select t.id from"));
    expect(taskHalf.indexOf("not in (select issue_runs.id from issue_runs)")).toBeGreaterThan(-1);
    expect(taskHalf.indexOf("not in (select issue_runs.id from issue_runs)"))
      .toBeLessThan(taskHalf.indexOf("offset 0) t"));
    expect(taskHalf.indexOf("offset 0) t")).toBeLessThan(taskHalf.indexOf("t.context_snapshot->>'issueId' is null"));
  });

  // The run scan the receipt-driven page replaced: every exhausted run of the
  // scope, in the text order of its id. The pages must add up to it.
  async function referenceFailedRuns(companyId?: string) {
    const company = companyId ? sql`and r.company_id = ${companyId}::uuid` : sql``;
    const rows = await db.execute(sql`select r.id::text as id from heartbeat_runs r
      inner join companies company on company.id = r.company_id
      left join decision_retention retention on retention.company_id = r.company_id
        and retention.source_kind = 'failed_run' and retention.source_id = r.id::text
      where r.status in ('failed', 'timed_out') and exists (select 1 from heartbeat_run_events e
          where e.company_id = r.company_id and e.run_id = r.id and e.event_type = 'lifecycle'
            and e.message like 'Bounded retry exhausted%')
        and company.status = 'active' ${company} and (retention.id is null or retention.keep = false)
        and retention.archived_at is null
      order by r.id::text`) as unknown as Array<{ id: string }>;
    return rows.map(row => row.id);
  }

  async function pagedFailedRuns(companyId?: string, sourceKind: "failed_run" | undefined = "failed_run") {
    const ids: string[] = [];
    let cursor: Parameters<typeof listAttentionRetentionCandidates>[2];
    for (;;) {
      const page = await listAttentionRetentionCandidates(db, { companyId, sourceKind }, cursor);
      expect(page.every(candidate => candidate.sourceKind === "failed_run")).toBe(true);
      ids.push(...page.map(candidate => candidate.sourceId));
      if (page.length < 100) return ids;
      cursor = { sourceKind: "failed_run", sourceId: page[page.length - 1]!.sourceId };
    }
  }

  it("pages runs without an issue scope from their receipts as the run scan did", async () => {
    const owner = await seedCompany();
    const decoy = await seedCompany();
    const statuses = ["failed", "timed_out", "succeeded"];
    const runs = await db.insert(heartbeatRuns).values(Array.from({ length: 450 }, (_, index) => ({
      ...owner, status: statuses[index % 3]!, contextSnapshot: { issueId: randomUUID() },
    }))).returning({ id: heartbeatRuns.id });
    const decoyRuns = await db.insert(heartbeatRuns).values(Array.from({ length: 30 }, () => ({
      ...decoy, status: "failed", contextSnapshot: {},
    }))).returning({ id: heartbeatRuns.id });
    const receipt = (run: string, who: { companyId: string; agentId: string }, seq: number, message = "Bounded retry exhausted after 3 attempts") =>
      ({ ...who, runId: run, seq, eventType: "lifecycle", message });
    await db.insert(heartbeatRunEvents).values([
      // Every fifth run has no receipt, every seventh has two.
      ...runs.filter((_, index) => index % 5 !== 0).map(run => receipt(run.id, owner, 1)),
      ...runs.filter((_, index) => index % 7 === 0).map(run => receipt(run.id, owner, 2)),
      // Neither an unrelated lifecycle event nor a receipt filed under another company counts.
      ...runs.filter((_, index) => index % 5 === 0).slice(0, 10).map(run => receipt(run.id, owner, 3, "Run failed")),
      ...runs.filter((_, index) => index % 5 === 0).slice(10, 20).map(run => receipt(run.id, decoy, 4)),
      ...decoyRuns.map(run => receipt(run.id, decoy, 1)),
    ]);
    const retention = { companyId: owner.companyId, sourceKind: "failed_run", sourceActivityAt: new Date() };
    await db.insert(decisionRetention).values([
      ...runs.slice(0, 40).filter((_, index) => index % 4 === 1).map(run => ({ ...retention, sourceId: run.id, keep: true })),
      ...runs.slice(40, 80).filter((_, index) => index % 4 === 1).map(run => ({ ...retention, sourceId: run.id, keep: false, archivedAt: new Date() })),
      ...runs.slice(80, 120).filter((_, index) => index % 4 === 1).map(run => ({ ...retention, sourceId: run.id, keep: false })),
    ]);

    const expected = await referenceFailedRuns(owner.companyId);
    expect(expected.length).toBeGreaterThan(200);
    expect(await pagedFailedRuns(owner.companyId)).toEqual(expected);
    expect(await pagedFailedRuns(owner.companyId, undefined)).toEqual(expected);
    const everyCompany = await referenceFailedRuns();
    expect(everyCompany.length).toBe(expected.length + decoyRuns.length);
    expect(await pagedFailedRuns()).toEqual(everyCompany);

    const unscoped = (await candidateSqlOf({ companyId: owner.companyId }))!.text;
    const page = unscoped.slice(unscoped.indexOf("from (select"), unscoped.indexOf(") page"));
    expect(page).toMatch(/^from \(select r\.id as id\s+from \(select distinct e\.company_id, e\.run_id from heartbeat_run_events e/);
    expect(page).toContain("r.company_id = receipt.company_id and r.id = receipt.run_id");
    expect(page).toMatch(/order by r\.id limit/);
  });

  it("orders a uuid as its text and the source kinds as the code does", async () => {
    // The keyset compares source_id as text while the failed_run page follows
    // the uuid order of the receipt index. Databases Paperclip creates use the
    // C collation; the ICU root collation is checked too where the server has it.
    const [icu] = await db.execute(sql`select 1 from pg_collation where collname = 'und-x-icu'`) as unknown as unknown[];
    const collations = [sql``, sql` collate "C"`, ...(icu ? [sql` collate "und-x-icu"`] : [])];
    const ids = sql.join(Array.from({ length: 2_000 }, () => sql`(${randomUUID()}::uuid)`), sql`, `);
    const byUuid = (await db.execute(sql`select id::text as id from (values ${ids}) v(id) order by v.id`) as unknown as Array<{ id: string }>)
      .map(row => row.id);
    const kindValues = sql.join([...ATTENTION_RETENTION_KIND_ORDER].reverse().map(kind => sql`(${kind}::text)`), sql`, `);
    for (const collation of collations) {
      const byText = (await db.execute(sql`select id::text as id from (values ${ids}) v(id) order by v.id::text${collation}`) as unknown as Array<{ id: string }>)
        .map(row => row.id);
      expect(byText).toEqual(byUuid);
      const kinds = (await db.execute(sql`select kind from (values ${kindValues}) v(kind) order by v.kind${collation}`) as unknown as Array<{ kind: string }>)
        .map(row => row.kind);
      expect(kinds).toEqual([...ATTENTION_RETENTION_KIND_ORDER]);
    }
  });
});
