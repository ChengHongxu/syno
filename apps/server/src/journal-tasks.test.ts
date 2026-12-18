import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPool, migrate, withReadClient, withSystemClient, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import { accessSubjects, allSubjectsViewNodeSql, OperationRegistry, subjectParams, type CollectionField, type JournalConfigView, type NodeMetaView, type OperationTransaction, type RecordView, type SavedViewSpec } from "@syno/operations";
import { ulid } from "@syno/shared";
import { handleMcp } from "./mcp.js";
import { queryFixture } from "./test-fixtures.js";

const ownerUrl = process.env.SYNO_RLS_TEST_OWNER_URL;
const appUrl = process.env.SYNO_RLS_TEST_APP_URL;
const skip = !ownerUrl || !appUrl ? "Set SYNO_RLS_TEST_OWNER_URL and SYNO_RLS_TEST_APP_URL for the PostgreSQL integration tests" : false;
let ws: string;
let otherWs: string;
let owner: string;
let otherOwner: string;
let invoker: string;
let agent: string;
let main: string;
let privateSpace: string;
let confidential: string;
const registry = new OperationRegistry();
const principals = new Map<string, PrincipalRow>();
let admin: ReturnType<typeof createPool>;
let pool: ReturnType<typeof createPool>;

type Diary = { node: NodeMetaView | null; created: boolean; prevDate: string | null; nextDate: string | null };
type Pending = { proposal: { id: string; riskClass: number; riskReasons: string[] } };
type DiaryList = { items: Array<{
  id: string; spaceId: string; journalDate: string; excerpt?: string; nodeType: "record" | "doc";
  collectionId: string | null; collectionTitle: string | null; isLegacy: boolean;
}> };
type JournalDb = { collection: NodeMetaView; config: JournalConfigView; created: boolean };
type Migration = { config: JournalConfigView; migrated: number; skipped: number; cleanedFolders: number };
type QueriedCollection = { rows: RecordView[]; fields: CollectionField[]; savedViews?: SavedViewSpec[] };

before(async () => {
  if (!ownerUrl || !appUrl) return;
  await migrate(ownerUrl, () => {});
  admin = createPool(ownerUrl);
  pool = createPool(appUrl);
});

beforeEach(async () => {
  if (skip) return;
  ws = ulid();
  otherWs = ulid();
  owner = ulid();
  otherOwner = ulid();
  invoker = ulid();
  agent = ulid();
  main = ulid();
  privateSpace = ulid();
  confidential = ulid();
  await queryFixture(admin, "insert into workspaces (id, slug, name) values ($1,$1,'Journal'), ($2,$2,'Other tenant')", [ws, otherWs]);
  const result = await queryFixture<PrincipalRow>(admin,
    `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, trust_level)
     values ($1,$5,'human','owner','作者',null,4), ($2,$5,'human','invoker','访客',null,0),
       ($3,$5,'agent','agent','Agent',$1,4), ($4,$6,'human','owner','Other author',null,4) returning *`,
    [owner, invoker, agent, otherOwner, ws, otherWs],
  );
  for (const principal of result.rows) principals.set(principal.id, principal);
  await queryFixture(admin,
    `insert into spaces (id, workspace_id, name, sort_key, created_by, default_sensitivity) values
     ($1,$4,'公共空间','A',$5,'normal'), ($2,$4,'私有空间','B',$5,'normal'), ($3,$4,'保密空间','C',$5,'confidential')`,
    [main, privateSpace, confidential, ws, owner],
  );
  await queryFixture(admin,
    `insert into grants (id, workspace_id, subject, relation, object, granted_by) values
     ($1,$5,'principal:'||$6,'owner','workspace:'||$5,$6),
     ($2,$5,'principal:'||$7,'viewer','space:'||$9,$6),
     ($3,$5,'principal:'||$8,'editor','space:'||$9,$6),
     ($4,$5,'principal:'||$8,'editor','space:'||$10,$6)`,
    [ulid(), ulid(), ulid(), ulid(), ws, owner, invoker, agent, main, confidential],
  );
});

afterEach(async () => {
  if (skip) return;
  principals.clear();
  await withSystemClient(admin, async (c) => {
    await c.query("delete from changes where workspace_id = $1 and proposal_id is not null", [ws]);
    await c.query("delete from proposals where workspace_id = $1", [ws]);
    await c.query("delete from workspaces where id = any($1::text[])", [[ws, otherWs]]);
  });
});

after(async () => {
  await pool?.end();
  await admin?.end();
});

async function run<T = unknown>(op: string, input: Record<string, unknown> = {}, actor = owner, by?: string,
  transaction?: OperationTransaction): Promise<T> {
  return await registry.execute(op, input, {
    principal: principals.get(actor)!, actByPrincipal: by ? principals.get(by) : null,
    credentialId: null, sessionId: null, pool, traceId: ulid(), audit: { audited: false },
  }, transaction) as T;
}

async function createNode(input: Record<string, unknown>): Promise<NodeMetaView> {
  const { node } = await run<{ node: NodeMetaView }>("node.create", input);
  return node;
}

async function journalDb(spaceId: string, title = "日记", sensitivity?: string) {
  return createNode({ spaceId, title, sensitivity, type: "collection", props: { synoJournalDb: true, schema: { fields: [
    { id: "title", name: "标题", type: "text", primary: true }, { id: "journal_date", name: "日期", type: "date" },
  ] } } });
}

async function countChanges() {
  return (await queryFixture<{ count: number }>(admin, "select count(*)::int as count from changes where workspace_id = $1", [ws])).rows[0]!.count;
}

async function waitForBlockedTransaction(pid: number) {
  const deadline = Date.now() + 5000;
  while (true) {
    const { rowCount } = await pool.query(`select 1 from pg_stat_activity
      where datname = current_database() and $1 = any(pg_blocking_pids(pid))`, [pid]);
    if (rowCount) return;
    assert.ok(Date.now() < deadline, "The concurrent operation did not wait on the transaction");
    await delay(10);
  }
}

test("personal preferences enforce FORCE RLS with a nonprivileged PostgreSQL runtime role", { skip }, async () => {
  const { rows: [role] } = await pool.query(`select current_user as name, rolsuper, rolbypassrls,
    relrowsecurity, relforcerowsecurity, relowner = r.oid as owns_table,
    current_setting('server_version_num')::int as version
    from pg_roles r cross join pg_class c where r.rolname = current_user and c.oid = 'user_daily_prefs'::regclass`);
  assert.ok(role!.version >= 180000);
  assert.deepEqual({ ...role, version: undefined }, {
    name: "syno_app", rolsuper: false, rolbypassrls: false, relrowsecurity: true, relforcerowsecurity: true,
    owns_table: false, version: undefined,
  });
  await withWorkspaceClient(pool, otherWs, (c) => c.query(
    "insert into user_daily_prefs (principal_id, workspace_id, journal_tag) values ($1, $2, 'Other tenant')", [otherOwner, otherWs],
  ));
  assert.deepEqual((await pool.query("select workspace_id from user_daily_prefs")).rows, []);
  assert.deepEqual((await admin.query("select workspace_id from user_daily_prefs")).rows, []);
  await withWorkspaceClient(pool, ws, async (c) => {
    assert.equal((await c.query("select 1 from user_daily_prefs where principal_id = $1", [otherOwner])).rowCount, 0);
    assert.equal((await c.query("update user_daily_prefs set journal_tag = '' where principal_id = $1", [otherOwner])).rowCount, 0);
    assert.equal((await c.query("delete from user_daily_prefs where principal_id = $1", [otherOwner])).rowCount, 0);
  });
  await assert.rejects(withWorkspaceClient(pool, ws, (c) => c.query(
    "insert into user_daily_prefs (principal_id, workspace_id) values ($1, $2)", [owner, otherWs],
  )), { code: "42501" });
  await assert.rejects(withWorkspaceClient(pool, otherWs, (c) => c.query(
    "update user_daily_prefs set workspace_id = $1 where principal_id = $2", [ws, otherOwner],
  )), { code: "42501" });
  const other = await withReadClient(pool, otherWs, (c) => c.query("select journal_tag from user_daily_prefs"));
  assert.deepEqual(other.rows, [{ journal_tag: "Other tenant" }]);
});

test("the journal collection migration can be reapplied without dropping legacy columns or duplicating the index", { skip }, async () => {
  const sql = await readFile(new URL("../../../packages/db/migrations/0041_journal_collection_model.sql", import.meta.url), "utf8");
  await admin.query(sql);
  await admin.query(sql);
  const { rows } = await admin.query<{ column_name: string; is_nullable: string }>(`select column_name, is_nullable
    from information_schema.columns where table_name = 'user_daily_prefs' and column_name like 'journal_%_id' order by column_name`);
  assert.deepEqual(rows.map(({ column_name, is_nullable }) => [column_name, is_nullable]), [
    ["journal_collection_id", "YES"], ["journal_date_field_id", "YES"], ["journal_parent_id", "YES"],
    ["journal_space_id", "YES"], ["journal_template_id", "YES"],
  ]);
  const { rows: indexes } = await admin.query("select indexdef from pg_indexes where indexname = 'nodes_ws_parent_record_journal_date_idx'");
  assert.equal(indexes.length, 1);
  assert.match(indexes[0]!.indexdef, /workspace_id, parent_id\).*WHERE.*record.*deleted_at IS NULL.*journal_date/);
  const collection = await journalDb(main);
  await withWorkspaceClient(pool, ws, async (c) => {
    await c.query(`insert into nodes (id, workspace_id, space_id, parent_id, type, title, sort_key, props, created_by, updated_by)
      select $2 || ':' || day, $1, $3, $2, 'record', '', day::text,
        jsonb_build_object('journal_date', jsonb_build_object('start', (date '2028-01-01' + day)::text)), $4, $4
      from generate_series(0, 4999) day`, [ws, collection.id, main, owner]);
    const subjects = accessSubjects(principals.get(owner)!);
    const { rows: plan } = await c.query<{ "QUERY PLAN": string }>(`explain (costs off) select n.id, n.props from nodes n
      where n.workspace_id = $1 and n.space_id = $2 and n.parent_id = $3 and n.type = 'record' and n.deleted_at is null
        and n.props ? 'journal_date' and ${allSubjectsViewNodeSql(subjectParams(subjects, 5), "n")}
        and left(coalesce(n.props->'journal_date'->>'start', n.props->>'journal_date'), 10) = $4
      order by n.created_at, n.id limit 1`, [ws, main, collection.id, "2028-04-05", ...subjects]);
    const explain = plan.map((line) => line["QUERY PLAN"]).join("\n");
    assert.match(explain, /nodes_ws_parent_record_journal_date_idx/);
    assert.match(explain, /Index Cond: .*workspace_id.*parent_id/);
  });
});

test("configuration validates bindings and hides archived, deleted or unauthorized resources", { skip }, async () => {
  const defaults = await run<JournalConfigView>("journal.getConfig");
  assert.deepEqual(defaults, {
    journalSpaceId: null, journalTemplateId: null, journalTag: "日记",
    journalCollectionId: null, journalCollectionSpaceId: null, journalCollectionTitle: null, journalDateFieldId: null, legacyJournalCount: 0,
    taskCollectionId: null, taskCollectionSpaceId: null, taskCollectionTitle: null,
    taskStatusFieldId: null, taskDueDateFieldId: null, calendarShowLunar: true, calendarShowWeekNumbers: true,
  });
  const board = await createNode({ spaceId: privateSpace, type: "collection", title: "个人待办", props: { schema: { fields: [
    { id: "choice", name: "选择", type: "select" }, { id: "progress", name: "进度", type: "status" },
    { id: "due", name: "截止", type: "date" }, { id: "next", name: "下次", type: "date" },
  ] } } });
  const { template } = await run<{ template: { id: string } }>("template.create", { name: "个人模板", spaceId: privateSpace });
  await assert.rejects(run("journal.updateConfig", { journalTag: "line\nbreak" }), { code: "bad_request" });
  const updated = await run<JournalConfigView>("journal.updateConfig", {
    journalCollectionId: board.id, journalDateFieldId: "next", journalSpaceId: main, journalTemplateId: template.id, journalTag: " # 我的日记 ",
    taskCollectionId: board.id, taskStatusFieldId: "choice", taskDueDateFieldId: "next",
    calendarShowLunar: false, calendarShowWeekNumbers: false,
  });
  assert.deepEqual(updated, { ...defaults, journalSpaceId: privateSpace, journalCollectionId: board.id,
    journalCollectionSpaceId: privateSpace, journalCollectionTitle: "个人待办", journalDateFieldId: "next",
    journalTemplateId: template.id, journalTag: "我的日记", taskCollectionId: board.id, taskCollectionSpaceId: privateSpace,
    taskCollectionTitle: "个人待办", taskStatusFieldId: "choice", taskDueDateFieldId: "next",
    calendarShowLunar: false, calendarShowWeekNumbers: false });
  const { rows: [change] } = await queryFixture(admin, `select inverse from changes where workspace_id = $1
    and op = 'journal.updateConfig' order by seq desc limit 1`, [ws]);
  assert.equal(change!.inverse.kind, "journal.updateConfig");
  assert.equal(change!.inverse.journalTag, "日记");
  const fallback = await run<JournalConfigView>("journal.updateConfig", { journalDateFieldId: "progress", taskStatusFieldId: "due", taskDueDateFieldId: "progress" });
  assert.equal(fallback.journalDateFieldId, "due");
  assert.equal(fallback.taskStatusFieldId, "progress");
  assert.equal(fallback.taskDueDateFieldId, "due");
  const hidden = { ...defaults, journalTag: "我的日记", calendarShowLunar: false, calendarShowWeekNumbers: false };
  assert.deepEqual(await run("journal.getConfig", {}, owner, invoker), hidden);
  assert.deepEqual(await run("journal.getConfig", {}, invoker), defaults);
  await assert.rejects(run("journal.updateConfig", { taskCollectionId: board.id }, invoker), { code: "not_found" });
  await assert.rejects(run("journal.updateConfig", { journalTag: "delegate" }, owner, invoker), { code: "forbidden" });
  await assert.rejects(run("journal.initTaskBoard", { spaceId: main }, agent, invoker), { code: "forbidden" });
  const date = "2026-12-25";
  const legacy = await createNode({ spaceId: privateSpace, title: date, props: { journalDate: date } });
  assert.equal((await run<JournalConfigView>("journal.getConfig")).legacyJournalCount, 1);
  const boundError = { code: "not_found", message: "已绑定的日记数据库不可用，请在设置中重新选择" };
  await assert.rejects(run("journal.getOrCreate", { date }, owner, invoker), boundError);
  const before = await countChanges();
  await queryFixture(admin, "update spaces set archived_at = now() where id = $1", [privateSpace]);
  assert.deepEqual(await run("journal.getConfig"), hidden);
  await assert.rejects(run("journal.getOrCreate", { date }), boundError);
  await assert.rejects(run("journal.getOrCreate", { date, spaceId: privateSpace }), { code: "not_found" });
  assert.deepEqual(await run("journal.listRange", { from: date, to: date }), { items: [] });
  assert.deepEqual(await run("journal.listRange", { from: date, to: date, spaceId: privateSpace }), { items: [] });
  await queryFixture(admin, "update spaces set archived_at = null, deleted_at = now() where id = $1", [privateSpace]);
  await assert.rejects(run("journal.getOrCreate", { date }), boundError);
  await queryFixture(admin, "update spaces set deleted_at = null where id = $1", [privateSpace]);
  await queryFixture(admin, "update nodes set deleted_at = now() where id = any($1::text[])", [[board.id, legacy.id]]);
  await queryFixture(admin, "delete from workspace_templates where id = $1", [template.id]);
  assert.deepEqual(await run("journal.getConfig"), { ...hidden, journalSpaceId: privateSpace });
  await assert.rejects(run("journal.getOrCreate", { date }), boundError);
  assert.equal(await countChanges(), before);
  assert.deepEqual(await run("journal.updateConfig", { journalCollectionId: null, journalSpaceId: null, taskCollectionId: null, journalTag: "日记",
    calendarShowLunar: true, calendarShowWeekNumbers: true }), defaults);
});

test("task initialization reuses collection fields, views, date filters and record tags", { skip }, async () => {
  const { collection, config, created } = await run<{ collection: NodeMetaView; config: JournalConfigView; created: boolean }>("journal.initTaskBoard");
  assert.equal(created, true);
  assert.equal(collection.title, "任务");
  assert.equal(collection.spaceId, main);
  assert.equal(collection.props.synoTaskBoard, true);
  assert.equal(config.taskCollectionId, collection.id);
  assert.equal(config.taskStatusFieldId, "status");
  assert.equal(config.taskDueDateFieldId, "due_date");
  const { fields, savedViews } = await run<QueriedCollection>("collection.query", { collectionId: collection.id });
  assert.deepEqual(fields.map(({ id, type }) => [id, type]), [
    ["name", "text"], ["status", "status"], ["priority", "select"], ["due_date", "date"], ["assignee", "person"],
  ]);
  assert.equal(fields[0]!.primary, true);
  assert.deepEqual(savedViews!.map(({ name, layout }) => [name, layout]), [
    ["看板", "kanban"], ["全部待办", "list"], ["今日到期", "list"],
  ]);
  assert.equal(savedViews![0]!.groupBy, "status");
  assert.deepEqual(savedViews!.map(({ id }) => id), ["board", "open", "today"]);
  assert.deepEqual(savedViews![1]!.sorts, [{ field: "due_date", dir: "asc" }]);
  const todayFilters = savedViews![2]!.filters!;
  assert.equal(todayFilters[0]!.value, "$today");
  const today = new Date().toISOString().slice(0, 10);
  const { record } = await run<{ record: RecordView }>("record.create", {
    collectionId: collection.id, values: { name: "今天", due_date: today, status: "待办" }, tags: [" # 指派 ", "指派"],
  });
  assert.deepEqual(record.tags, ["指派"]);
  assert.equal(record.title, "今天");
  for (const [name, due_date, status] of [["今天已完成", today, "已完成"], ["早已完成", "2020-01-01", "待办"]]) {
    await run("record.create", { collectionId: collection.id, values: { name, due_date, status } });
  }
  for (const query of [{}, { recordId: record.id }, { filters: [{ field: "status", op: "eq", value: "待办" }] }, { filters: todayFilters }]) {
    const { rows } = await run<QueriedCollection>("collection.query", { collectionId: collection.id, ...query });
    assert.deepEqual(rows.find(({ id }) => id === record.id)?.tags, ["指派"]);
    if (query.filters === todayFilters) assert.deepEqual(rows.map(({ id }) => id), [record.id]);
  }
  const changed = await run<{ record: RecordView }>("record.update", { recordId: record.id, values: { status: "进行中" }, props: { tags: ["跟进"] } });
  assert.deepEqual(changed.record.tags, ["跟进"]);
  assert.deepEqual(changed.record.props.tags, ["跟进"]);
  const restricted = await run<{ record: RecordView }>("record.update", { recordId: record.id, tags: ["仅人类"] });
  assert.deepEqual(restricted.record.tags, ["仅人类"]);
  await queryFixture(admin, "update principals set deny_tags = array['仅人类'] where id = $1", [agent]);
  const hidden = await run<QueriedCollection>("collection.query", { collectionId: collection.id, recordId: record.id }, agent);
  assert.deepEqual(hidden.rows, []);
  await queryFixture(admin, "update principals set deny_tags = '{}' where id = $1", [agent]);
  const bound = await run<{ collection: NodeMetaView; config: JournalConfigView; created: boolean }>("journal.initTaskBoard", { collectionId: collection.id }, invoker);
  assert.equal(bound.created, false);
  assert.equal(bound.collection.id, collection.id);
  assert.equal(bound.config.taskCollectionTitle, "任务");
  await assert.rejects(run("journal.initTaskBoard", { spaceId: main }, invoker), { code: "forbidden" });
  const replacement = await createNode({ spaceId: main, type: "collection", title: "另一套字段", props: { schema: { fields: [
    { id: "status", name: "旧字段名", type: "select" }, { id: "phase", name: "流程", type: "status" },
    { id: "deadline", name: "截止", type: "date" }, { id: "due_date", name: "旧日期", type: "date" },
  ] } } });
  await run("journal.updateConfig", { taskStatusFieldId: "status", taskDueDateFieldId: "due_date" });
  const rebound = await run<JournalConfigView>("journal.updateConfig", { taskCollectionId: replacement.id });
  assert.equal(rebound.taskStatusFieldId, "phase");
  assert.equal(rebound.taskDueDateFieldId, "deadline");
});

test("a viewer's personal journal binding does not impose unique due dates on a task board", { skip }, async () => {
  const { collection } = await run<JournalDb>("journal.initTaskBoard", { spaceId: main });
  const prefs = await run<JournalConfigView>("journal.updateConfig", { journalCollectionId: collection.id }, invoker);
  assert.equal(prefs.journalCollectionId, collection.id);
  assert.equal(prefs.journalDateFieldId, "due_date");

  const day = "2028-04-02";
  const [first, second, third] = await Promise.all([day, day, "2028-04-03"].map((dueDate, i) =>
    run<{ record: RecordView }>("record.create", {
      collectionId: collection.id, values: { due_date: dueDate, name: `Task ${i + 1}` },
    }, agent)));
  assert.ok(first && second && third);
  assert.notEqual(first.record.id, second.record.id);
  const { record } = await run<{ record: RecordView }>("record.update", {
    recordId: third.record.id, values: { due_date: day },
  }, agent);
  assert.equal(record.props.due_date, day);
});

test("journal initialization creates the default views and binds a visible collection with a date field", { skip }, async () => {
  await assert.rejects(run("journal.initJournalDb", { spaceId: main }, invoker), { code: "forbidden" });
  await assert.rejects(run("journal.initJournalDb", { spaceId: main }, agent, invoker), { code: "forbidden" });
  const noDates = await createNode({ spaceId: main, type: "collection", title: "无日期", props: { schema: { fields: [] } } });
  const missingDates = { code: "bad_request", message: "所选日记数据库需要包含至少一个日期字段" };
  await assert.rejects(run("journal.initJournalDb", { collectionId: noDates.id }), missingDates);
  await assert.rejects(run("journal.updateConfig", { journalCollectionId: noDates.id }), missingDates);
  await assert.rejects(run("journal.getOrCreate", { collectionId: noDates.id, date: "2031-01-01" }), missingDates);
  await run("journal.initTaskBoard", { spaceId: privateSpace });
  const { collection, config, created } = await run<JournalDb>("journal.initJournalDb", { title: "手记" });
  assert.equal(created, true);
  assert.equal(collection.title, "手记");
  assert.equal(collection.spaceId, privateSpace);
  assert.equal(collection.props.synoJournalDb, true);
  assert.equal(collection.props.icon, undefined);
  assert.equal(config.journalCollectionId, collection.id);
  assert.equal(config.journalDateFieldId, "journal_date");
  const { fields, savedViews } = await run<QueriedCollection>("collection.query", { collectionId: collection.id });
  assert.deepEqual(fields, [
    { id: "title", name: "标题", type: "text", primary: true }, { id: "journal_date", name: "日期", type: "date" },
  ]);
  assert.deepEqual(savedViews!.map(({ id, name, layout, sorts }) => [id, name, layout, sorts]), [
    ["stream", "全部日记", "list", [{ field: "journal_date", dir: "desc" }]],
    ["table", "表格", "table", [{ field: "journal_date", dir: "desc" }]],
  ]);
  const publicCollection = await journalDb(main, "共享日记");
  const bound = await run<JournalDb>("journal.initJournalDb", { collectionId: publicCollection.id }, invoker);
  assert.equal(bound.created, false);
  assert.equal(bound.config.journalCollectionTitle, "共享日记");
  await assert.rejects(run("journal.initJournalDb", { collectionId: collection.id }, invoker), { code: "forbidden" });
  await run("collection.updateSchema", { collectionId: collection.id, fields: [fields[0]] });
  await assert.rejects(run("journal.getOrCreate", { date: "2026-12-09", createIfMissing: false }),
    { code: "not_found", message: "已绑定的日记数据库不可用，请在设置中重新选择" });
});

test("unbound journal lookups prefer the same editable space as creation", { skip }, async () => {
  const date = "2026-12-09";
  const viewerDiary = await run<Diary>("journal.getOrCreate", { date, spaceId: main });
  const editorDiary = await run<Diary>("journal.getOrCreate", { date, spaceId: privateSpace });
  const read = { date, createIfMissing: false };
  assert.equal((await run<Diary>("journal.getOrCreate", read, invoker)).node!.id, viewerDiary.node!.id);
  const opened = await run<Diary>("journal.getOrCreate", { date }, invoker);
  assert.equal(opened.node!.id, viewerDiary.node!.id);
  assert.equal(opened.created, false);
  await assert.rejects(run("journal.getOrCreate", { date: "2026-12-10" }, invoker), { code: "forbidden" });
  await run("grant.create", { subject: `principal:${invoker}`, relation: "editor", object: `space:${privateSpace}` });
  assert.equal((await run<Diary>("journal.getOrCreate", read, invoker)).node!.id, editorDiary.node!.id);
  assert.equal((await run<Diary>("journal.getOrCreate", { date }, invoker)).node!.id, editorDiary.node!.id);
});

test("concurrent diary creation binds one collection, creates one record per date and keeps lookups by date", { skip }, async () => {
  const date = "2026-12-10";
  assert.deepEqual(await run("journal.getOrCreate", { date, spaceId: main, createIfMissing: false }),
    { node: null, created: false, prevDate: null, nextDate: null });
  const concurrent = await Promise.all(Array.from({ length: 5 }, () => run<Diary>("journal.getOrCreate", { date })));
  assert.equal(concurrent.filter(({ created }) => created).length, 1);
  assert.equal(new Set(concurrent.map(({ node }) => node!.id)).size, 1);
  const node = concurrent[0]!.node!;
  assert.equal(node.type, "record");
  assert.deepEqual(node.props, { title: date, journal_date: date, tags: ["日记"] });
  const config = await run<JournalConfigView>("journal.getConfig");
  assert.equal(config.journalSpaceId, main);
  assert.equal(config.journalCollectionId, node.parentId);
  assert.equal(config.journalDateFieldId, "journal_date");
  const results = await Promise.all([
    ...Array.from({ length: 3 }, () => run<Diary>("journal.getOrCreate", { date: "2027-01-11", spaceId: main })),
    ...Array.from({ length: 2 }, () => run<Diary>("journal.getOrCreate", { date: "2027-01-11", collectionId: node.parentId })),
    run<Diary>("journal.getOrCreate", { date: "2027-01-12", spaceId: main }),
  ]);
  assert.equal(results.filter(({ created }) => created).length, 2);
  assert.equal(new Set(results.slice(0, 5).map(({ node }) => node!.id)).size, 1);
  const { nodes } = await run<{ nodes: NodeMetaView[] }>("node.list", { spaceId: main, excludeTypes: ["record"] });
  assert.deepEqual(nodes.map(({ id, type, title, parentId }) => [id, type, title, parentId]), [[node.parentId, "collection", "日记", null]]);
  await run("node.updateTitle", { nodeId: node.id, title: "周记" });
  const before = await countChanges();
  const again = await run<Diary>("journal.getOrCreate", { date, spaceId: main }, invoker);
  assert.equal(again.node!.id, node.id);
  assert.equal(again.node!.title, "周记");
  assert.equal(again.created, false);
  assert.deepEqual(await run("journal.getOrCreate", { date: "2026-12-11", createIfMissing: false }), {
    node: null, created: false, prevDate: "2026-12-10", nextDate: "2027-01-11",
  });
  assert.equal(await countChanges(), before);
  for (const invalidDate of ["2026-02-30", "2026-13-01", "2026-2-03", "2026-02-03\n", "0000-01-01"]) {
    await assert.rejects(run("journal.getOrCreate", { date: invalidDate }), { code: "bad_request" });
  }
  assert.equal((await run<Diary>("journal.getOrCreate", { date: "2028-02-29", createIfMissing: false })).node, null);
});

test("diary templates interpolate the body, links and writable fields while retaining the chosen title and date", { skip }, async () => {
  const linkTarget = await createNode({ spaceId: main, title: "链接目标" });
  const custom = await createNode({ spaceId: main, title: "自定义日记", type: "collection", props: { schema: { fields: [
    { id: "name", name: "标题", type: "text", primary: true },
    { id: "first_date", name: "备用日期", type: "date" }, { id: "day", name: "日期", type: "date" },
    { id: "summary", name: "摘要", type: "text" },
  ] } } });
  const { template } = await run<{ template: { id: string } }>("template.create", {
    name: "日记模板", spaceId: main, contentMd: `日期 {{date}}，空间 {{space}}，作者 {{author}}，标题 {{title}}。心情 {{mood}}。 [链接](/p/${linkTarget.id})`,
    variables: [{ name: "mood", defaultValue: "平静", required: true }, { name: "date", defaultValue: "wrong" },
      { name: "title", required: true }],
    defaultProps: { name: "spoofed", day: "2000-01-01", journalFolder: "root", other: "ignored",
      summary: "{{date}} {{space}} {{mood}}", tags: ["模板", "# 日记"] },
  });
  await run("journal.updateConfig", { journalCollectionId: custom.id, journalDateFieldId: "day", journalTemplateId: template.id });
  const { node } = await run<Diary>("journal.getOrCreate", { date: "2026-12-14" });
  assert.deepEqual(node!.props, { name: "2026-12-14", day: "2026-12-14", summary: "2026-12-14 公共空间 平静", tags: ["模板", "日记"] });
  const { rows: links } = await queryFixture(admin, "select target_node_id from node_links where source_node_id = $1", [node!.id]);
  assert.deepEqual(links, [{ target_node_id: linkTarget.id }]);
  const doc = await run<{ text: string }>("node.get", { nodeId: node!.id });
  assert.match(doc.text, /日期 2026-12-14，空间 公共空间，作者 作者，标题 2026-12-14。心情 平静/);
  await run("journal.updateConfig", { journalTemplateId: null, journalTag: "" });
  const untagged = await run<Diary>("journal.getOrCreate", { date: "2026-12-15" });
  assert.deepEqual(untagged.node!.tags, []);
  const { template: missingValue } = await run<{ template: { id: string } }>("template.create", {
    name: "必填模板", variables: [{ name: "mood", required: true }],
  });
  const { node: dateObject } = await run<{ node: NodeMetaView }>("record.create", { collectionId: custom.id,
    values: { day: { start: "2026-12-20T08:30", end: "2026-12-21", includeTime: true } } });
  assert.equal((await run<Diary>("journal.getOrCreate", { date: "2026-12-20", collectionId: custom.id })).node!.id, dateObject.id);
  const { items } = await run<DiaryList>("journal.listRange", { from: "2026-12-20", to: "2026-12-20", collectionId: custom.id });
  assert.deepEqual(items.map(({ id, journalDate }) => [id, journalDate]), [[dateObject.id, "2026-12-20"]]);
  await assert.rejects(run("journal.getOrCreate", { date: "2026-12-16", templateId: missingValue.id }),
    { code: "bad_request", message: "模板缺少必填变量: mood" });
});

test("journal and record writes prefer the title field over preceding text without an explicit primary", { skip }, async () => {
  const collection = await createNode({ spaceId: main, type: "collection", title: "日记库", props: { schema: { fields: [
    { id: "memo", name: "备注", type: "text" }, { id: "title", name: "标题", type: "text" },
    { id: "day", name: "日期", type: "date" },
  ] } } });
  const { record } = await run<{ record: RecordView }>("record.create", {
    collectionId: collection.id, values: { memo: "普通备注", title: "普通标题" },
  });
  assert.equal(record.title, "普通标题");

  const { template } = await run<{ template: { id: string } }>("template.create", {
    name: "摘要模板", defaultProps: { memo: "模板备注", title: "模板标题" },
  });
  const date = "2028-05-01";
  const { node } = await run<Diary>("journal.getOrCreate", { collectionId: collection.id, templateId: template.id, date });
  assert.deepEqual([node?.title, node?.props.title, node?.props.memo], [date, date, "模板备注"]);
  const { node: renamed } = await run<{ node: NodeMetaView }>("node.updateTitle", { nodeId: node!.id, title: "日记补题" });
  assert.deepEqual([renamed.title, renamed.props.title, renamed.props.memo], ["日记补题", "日记补题", "模板备注"]);
  const editedMemo = await run<{ record: RecordView }>("record.update", { recordId: node!.id, values: { memo: "修改备注" } });
  assert.equal(editedMemo.record.title, "日记补题");
  const editedTitle = await run<{ record: RecordView }>("record.update", { recordId: node!.id, values: { title: "表格标题" } });
  assert.equal(editedTitle.record.title, "表格标题");

  const legacy = await createNode({ spaceId: main, title: "旧日记标题", props: {
    journalDate: "2028-05-02", memo: "旧日记备注", title: "旧模板标题",
  } });
  const migration = await run<Migration>("journal.migrateLegacy", { collectionId: collection.id });
  assert.equal(migration.migrated, 1);
  const migrated = await run<{ node: NodeMetaView }>("node.get", { nodeId: legacy.id });
  assert.deepEqual([migrated.node.title, migrated.node.props.title, migrated.node.props.memo], ["旧日记标题", "旧日记标题", "旧日记备注"]);
});

test("renaming a record through either node operation requires L3 when the primary field is sensitive", { skip }, async () => {
  const collection = await createNode({ spaceId: main, type: "collection", title: "敏感标题库", props: { schema: { fields: [
    { id: "memo", name: "备注", type: "text" }, { id: "title", name: "敏感标题", type: "text", sensitive: true },
  ] } } });
  const { record } = await run<{ record: RecordView }>("record.create", { collectionId: collection.id, values: { title: "原有标题" } });
  const get = () => run<{ node: NodeMetaView }>("node.get", { nodeId: record.id });
  for (const op of ["node.updateTitle", "node.updateDocument"]) {
    const before = (await get()).node;
    const input = { nodeId: record.id, expectedRevision: before.revision };
    const same = await run<{ node: NodeMetaView }>(op, { ...input, title: before.title }, agent);
    assert.equal(same.node.title, before.title);
    const nextTitle = `${before.title}（修改）`;
    const { proposal } = await run<Pending>(op, { ...input, expectedRevision: same.node.revision, title: nextTitle }, agent);
    assert.equal(proposal.riskClass, 3);
    assert.match(proposal.riskReasons.join(" "), /触及敏感字段.*敏感标题/);
    assert.equal((await get()).node.props.title, before.title);
    assert.equal((await run<{ status: string }>("proposal.approve", { proposalId: proposal.id })).status, "approved");
    const updated = (await get()).node;
    assert.deepEqual([updated.title, updated.props.title], [nextTitle, nextTitle]);
  }
});

test("a marked journal bound to its second date still rejects collisions on its default date", { skip }, async () => {
  const collection = await createNode({ spaceId: main, type: "collection", title: "双日期日记库", props: {
    synoJournalDb: true, schema: { fields: [
      { id: "title", name: "标题", type: "text" }, { id: "journal_date", name: "默认日期", type: "date" },
      { id: "personal_date", name: "绑定日期", type: "date" },
    ] },
  } });
  await run("journal.updateConfig", { journalCollectionId: collection.id, journalDateFieldId: "personal_date" });
  const existing = "2028-05-10";
  await run("record.create", { collectionId: collection.id, values: { journal_date: existing, personal_date: "2028-05-11" } });
  const { template } = await run<{ template: { id: string } }>("template.create", {
    name: "重复日期模板", defaultProps: { journal_date: { start: `${existing}T08:30`, includeTime: true } },
  });
  const date = "2028-05-12";
  await assert.rejects(run("journal.getOrCreate", { date, templateId: template.id }), { code: "conflict" });
  assert.equal((await run<Diary>("journal.getOrCreate", { date, createIfMissing: false })).node, null);
  const { node } = await run<Diary>("journal.getOrCreate", { date });
  assert.equal(node?.props.personal_date, date);
  assert.equal(node?.props.journal_date, undefined);

  const duplicate = await createNode({ spaceId: main, title: "默认日期与现有记录重复", props: {
    journalDate: "2028-05-13", journal_date: existing,
  } });
  const sharedDay = "2028-05-15";
  await createNode({ spaceId: main, title: "第一篇同默认日期的旧日记", props: { journalDate: "2028-05-14", journal_date: sharedDay } });
  await createNode({ spaceId: main, title: "第二篇同默认日期的旧日记", props: { journalDate: "2028-05-16", journal_date: sharedDay } });
  const migration = await run<Migration>("journal.migrateLegacy");
  assert.deepEqual([migration.migrated, migration.skipped], [1, 2]);
  assert.equal((await run<{ node: NodeMetaView }>("node.get", { nodeId: duplicate.id })).node.type, "doc");
  const { rows } = await run<QueriedCollection>("collection.query", { collectionId: collection.id });
  assert.equal(rows.filter(({ props }) => props.journal_date === existing).length, 1);
  assert.equal(rows.filter(({ props }) => props.journal_date === sharedDay).length, 1);
});

test("Agent journal requests enforce target, delegation, risk, circuit breaker and tag boundaries", { skip }, async () => {
  const existingDate = "2027-01-29";
  const date = "2027-01-30";
  const fresh = { date };
  await assert.rejects(run("journal.getOrCreate", fresh, agent), /必须显式指定/);
  await assert.rejects(run("journal.getOrCreate", { ...fresh, spaceId: privateSpace }, agent), { code: "forbidden" });
  await assert.rejects(run("journal.getOrCreate", { ...fresh, spaceId: confidential }, agent, invoker), { code: "forbidden" });
  await assert.rejects(run("journal.getOrCreate", { ...fresh, spaceId: main }, agent, invoker), { code: "forbidden" });
  const written = await run<Diary>("journal.getOrCreate", { date: existingDate, spaceId: main });
  const sharedRead = await run<Diary>("journal.getOrCreate", { date: existingDate, spaceId: main }, agent, invoker);
  assert.equal(sharedRead.node!.id, written.node!.id);
  const restricted = await journalDb(main, "受限日记", "restricted");
  const restrictedRequest = await run<Pending>("journal.getOrCreate", { ...fresh, collectionId: restricted.id }, agent);
  assert.equal(restrictedRequest.proposal.riskClass, 3);
  const parent = await journalDb(confidential, "年度复盘");
  await assert.rejects(run("journal.getOrCreate", { ...fresh, collectionId: parent.id, spaceId: main }, agent), { code: "bad_request" });
  await run("grant.create", { subject: `principal:${invoker}`, relation: "editor", object: `space:${confidential}` });
  await queryFixture(admin,
    "insert into agent_space_trust (workspace_id, principal_id, space_id, trust_level) values ($1,$2,$3,1)", [ws, agent, confidential],
  );
  const humanCreated = await run<Diary>("journal.getOrCreate", { date: existingDate, collectionId: parent.id });
  const before = await countChanges();
  const existing = await run<Diary>("journal.getOrCreate", { date: existingDate, collectionId: parent.id }, agent, invoker);
  assert.equal(existing.node!.id, humanCreated.node!.id);
  assert.equal(existing.created, false);
  assert.equal(await countChanges(), before);

  const pending = await run<Pending>("journal.getOrCreate", { ...fresh, spaceId: confidential }, agent, invoker);
  assert.equal(pending.proposal.riskClass, 2);
  const { rows: [proposal] } = await queryFixture(admin, "select title from proposals where id = $1", [pending.proposal.id]);
  assert.equal(proposal!.title, `在「年度复盘」创建 ${date} 的日记`);
  const { rows: pendingChanges } = await queryFixture(admin,
    "select node_id, payload->>'collectionId' as collection_id from changes where proposal_id = $1", [pending.proposal.id]);
  assert.deepEqual(pendingChanges, [{ node_id: parent.id, collection_id: parent.id }]);
  const diariesForApproval = () => queryFixture(admin,
    "select id, created_by from nodes where workspace_id = $1 and parent_id = $3 and props->>'journal_date' = $2", [ws, date, parent.id],
  );
  assert.equal((await diariesForApproval()).rows.length, 0);
  let direct: Promise<Diary> | undefined;
  const approval = await withWorkspaceClient(pool, ws, async (c) => {
    // Hold the approval's parent lock until the competing request is waiting on it.
    const { rows: [lock] } = await c.query<{ pid: number }>(
      "select pg_backend_pid() as pid from nodes where id = $1 for update", [parent.id],
    );
    direct = run<Diary>("journal.getOrCreate", { date, collectionId: parent.id });
    void direct.catch(() => {});
    const deadline = Date.now() + 5000;
    while (true) {
      const { rowCount } = await pool.query(`select 1 from pg_stat_activity
        where datname = current_database() and $1 = any(pg_blocking_pids(pid))`, [lock!.pid]);
      if (rowCount) break;
      assert.ok(Date.now() < deadline, "The direct journal request did not wait on the parent lock");
      await delay(10);
    }
    return run<{ status: string }>("proposal.approve", { proposalId: pending.proposal.id }, owner, undefined, (replay) => replay(c));
  }).finally(async () => { await direct; });
  assert.equal(approval.status, "approved");
  assert.equal((await direct)?.created, false);
  const { rows: diaries } = await diariesForApproval();
  assert.equal(diaries.length, 1);
  assert.equal(diaries[0]!.created_by, agent);
  assert.equal((await direct)?.node?.id, diaries[0]!.id);
  const { rows: changes } = await queryFixture(admin,
    "select proposal_id, principal_id, act_by, risk_class from changes where workspace_id = $1 and node_id = $2 and op = 'journal.getOrCreate'",
    [ws, diaries[0]!.id],
  );
  assert.deepEqual(changes, [{ proposal_id: pending.proposal.id, principal_id: agent, act_by: invoker, risk_class: 2 }]);
  await queryFixture(admin, "update agent_space_trust set frozen_until = now() + interval '1 hour' where principal_id = $1 and space_id = $2", [agent, confidential]);
  await assert.rejects(run("journal.getOrCreate", { date: "2027-01-31", collectionId: parent.id }, agent), /熔断/);
  await queryFixture(admin, "update principals set deny_tags = array['日记'] where id = $1", [agent]);
  await assert.rejects(run("journal.getOrCreate", { date: "2027-01-31", spaceId: main }, agent), { code: "forbidden" });
  const deniedRead = await run<Diary>("journal.getOrCreate", { date: existingDate, spaceId: main, createIfMissing: false }, agent);
  assert.deepEqual(deniedRead, { node: null, created: false, prevDate: null, nextDate: null });
});

test("journal writes in verified collections and effective public shares require L3 approval", { skip }, async () => {
  const { node } = await run<Diary>("journal.getOrCreate", { date: "2027-04-01", spaceId: main });
  const collectionId = node!.parentId!;
  await run("share.create", { targetType: "node", targetId: collectionId, includeChildren: false });
  const directShare = await run<Pending>("journal.getOrCreate", { date: "2027-04-02", spaceId: main }, agent);
  assert.equal(directShare.proposal.riskClass, 3);
  assert.deepEqual(directShare.proposal.riskReasons, ["内容处于公开分享范围"]);

  await run("share.create", { targetType: "node", targetId: collectionId, includeChildren: true });
  const sharedCollection = await run<Pending>("journal.getOrCreate", { date: "2027-04-03", spaceId: main }, agent);
  assert.equal(sharedCollection.proposal.riskClass, 3);
  assert.deepEqual(sharedCollection.proposal.riskReasons, ["内容处于公开分享范围"]);
  const sameDate = await run<Diary>("journal.getOrCreate", { date: "2027-04-01", spaceId: main }, agent);
  assert.equal(sameDate.node!.id, node!.id);
  assert.equal(sameDate.created, false);

  const verified = await journalDb(main, "已验证日记");
  await run("node.setReviewState", { nodeId: verified.id, reviewState: "verified" });
  const verifiedCollection = await run<Pending>("journal.getOrCreate", { date: "2027-05-02", collectionId: verified.id }, agent);
  assert.equal(verifiedCollection.proposal.riskClass, 3);
  assert.deepEqual(verifiedCollection.proposal.riskReasons, ["目标已标记为「已验证」"]);

  const restrictedToSpace = await journalDb(main, "空间日记");
  await run("share.create", { targetType: "space", targetId: main });
  const sharedSpace = await run<Pending>("journal.getOrCreate", { date: "2027-06-01", collectionId: restrictedToSpace.id }, agent);
  assert.equal(sharedSpace.proposal.riskClass, 3);
  assert.deepEqual(sharedSpace.proposal.riskReasons, ["内容处于公开分享范围"]);
});

test("nearby diary dates and range excerpts use the visibility intersection and redact protected blocks", { skip }, async () => {
  const { collection } = await run<JournalDb>("journal.initJournalDb");
  await run("journal.getOrCreate", { date: "2027-01-12" });
  const hiddenForAgent = ulid();
  const hiddenForInvoker = ulid();
  const { node: subjectDoc } = await run<Diary>("journal.getOrCreate", { date: "2028-03-01" });
  assert.ok(subjectDoc);
  await run("node.setBlocks", { nodeId: subjectDoc.id, blocks: [
    { type: "paragraph", id: hiddenForAgent, text: "agent-secret" },
    { type: "paragraph", id: hiddenForInvoker, text: "invoker-secret" },
    { type: "paragraph", text: `可见内容 ${"字".repeat(240)}` },
  ] });
  for (const [blockId, subject] of [[hiddenForAgent, `principal:${agent}`], [hiddenForInvoker, `principal:${invoker}`]]) {
    await run("blockAcl.upsert", { nodeId: subjectDoc.id, blockId, subject, effect: "deny_read" });
  }
  const { node: deniedDate } = await run<{ node: NodeMetaView }>("record.create", { collectionId: collection.id,
    tags: ["拒绝"], values: { journal_date: "2028-02-29" } });
  const other = await createNode({ spaceId: privateSpace, title: "私有日记", props: { journalDate: "2028-03-02" } });
  const { node: visibleAfter } = await run<Diary>("journal.getOrCreate", { date: "2028-03-03" });
  assert.ok(visibleAfter);
  await createNode({ spaceId: main, title: "旧数据的非法日期", props: { journalDate: "2028-02-30" } });
  await queryFixture(admin, "update principals set deny_tags = array['拒绝'] where id = $1", [agent]);
  const scope = { from: "2028-02-28", to: "2028-03-03" };
  const all = await run<DiaryList>("journal.listRange", scope);
  assert.deepEqual(all.items.map(({ id }) => id), [deniedDate.id, subjectDoc.id, other.id, visibleAfter.id]);
  assert.deepEqual(all.items.map(({ nodeType, collectionId, collectionTitle, isLegacy }) => [nodeType, collectionId, collectionTitle, isLegacy]), [
    ["record", collection.id, "日记", false], ["record", collection.id, "日记", false],
    ["doc", null, null, true], ["record", collection.id, "日记", false],
  ]);
  assert.ok(all.items.every((item) => !("excerpt" in item)));
  assert.deepEqual((await run<DiaryList>("journal.listRange", { ...scope, collectionId: collection.id, limit: 2 })).items
    .map(({ id }) => id), [deniedDate.id, subjectDoc.id]);
  assert.deepEqual((await run<DiaryList>("journal.listRange", { ...scope, spaceId: privateSpace })).items.map(({ id }) => id), [other.id]);
  const { items } = await run<DiaryList>("journal.listRange", { ...scope, includeExcerpt: true }, agent, invoker);
  assert.deepEqual(items.map(({ id }) => id), [subjectDoc.id, visibleAfter.id]);
  assert.equal(items[0]!.excerpt!.length, 200);
  assert.match(items[0]!.excerpt!, /^可见内容/);
  assert.doesNotMatch(items[0]!.excerpt!, /agent-secret|invoker-secret/);
  assert.match((await run<DiaryList>("journal.listRange", { ...scope, includeExcerpt: true }, owner)).items[1]!.excerpt!, /agent-secret.*invoker-secret/);
  const nearby = await run<Diary>("journal.getOrCreate", { date: "2028-03-01", spaceId: main, createIfMissing: false }, agent, invoker);
  assert.equal(nearby.node!.id, subjectDoc.id);
  assert.equal(nearby.prevDate, "2027-01-12");
  assert.equal(nearby.nextDate, "2028-03-03");
  await assert.rejects(run("journal.listRange", { from: "2028-03-03", to: "2028-03-02" }), { code: "bad_request" });
  await assert.rejects(run("journal.listRange", { from: "2027-01-01", to: "2028-02-06" }), { code: "bad_request" });
  await assert.rejects(run("journal.listRange", { ...scope, limit: 401 }), { code: "bad_request" });
});

test("legacy migration keeps node IDs, body, collaboration state, links, revisions and block ACLs", { skip }, async () => {
  const root = await createNode({ spaceId: main, title: "日记", props: { journalFolder: "root" } });
  const year = await createNode({ parentId: root.id, title: "2028", props: { journalFolder: "year", journalPeriod: "2028" } });
  const month = await createNode({ parentId: year.id, title: "2028-02", props: { journalFolder: "month", journalPeriod: "2028-02" } });
  const blockId = ulid();
  const date = "2028-02-29";
  const legacy = await createNode({ parentId: month.id, title: "闰日笔记", tags: ["保留"],
    props: { journalDate: date, journalPeriod: "2028-02", cover: "cover-id", icon: "图标", pageStyle: { wide: true }, favorite: true },
    blocks: [{ id: blockId, type: "paragraph", text: "私密正文" }, { type: "paragraph", text: "公开正文" }],
  });
  await run("blockAcl.upsert", { nodeId: legacy.id, blockId, subject: `principal:${invoker}`, effect: "deny_read" });
  await queryFixture(admin, "insert into node_collab (node_id, workspace_id, state) values ($1, $2, $3)",
    [legacy.id, ws, Buffer.from([1, 2, 3])]);
  await queryFixture(admin, "insert into node_links (workspace_id, source_node_id, target_node_id, block_id) values ($1,$2,$3,$4), ($1,$3,$2,$4)",
    [ws, legacy.id, root.id, blockId]);
  await run("node.createRevision", { nodeId: legacy.id });
  const saved = async () => {
    const { rows: [state] } = await queryFixture(admin, `select
      (select row_to_json(c) from node_collab c where node_id = $1) as collaboration,
      (select jsonb_agg(l order by source_node_id) from node_links l where source_node_id = $1 or target_node_id = $1) as links,
      (select jsonb_agg(a order by id) from block_acl a where node_id = $1) as acl,
      (select jsonb_agg(r order by id) from node_revisions r where node_id = $1) as revisions`, [legacy.id]);
    return state!;
  };
  const before = await saved();
  const { rows: [original] } = await queryFixture(admin, "select doc, revision from nodes where id = $1", [legacy.id]);
  assert.equal((await run<JournalConfigView>("journal.getConfig")).legacyJournalCount, 1);
  const result = await run<Migration>("journal.migrateLegacy");
  assert.deepEqual([result.migrated, result.skipped, result.cleanedFolders], [1, 0, 3]);
  assert.equal(result.config.legacyJournalCount, 0);
  const collectionId = result.config.journalCollectionId!;
  assert.deepEqual(await saved(), before);
  const { rows: [converted] } = await queryFixture(admin, "select type, parent_id, props, doc, plain_text, revision from nodes where id = $1", [legacy.id]);
  assert.equal(converted!.type, "record");
  assert.equal(converted!.parent_id, collectionId);
  assert.equal(Number(converted!.revision), Number(original!.revision) + 1);
  assert.deepEqual(converted!.doc, original!.doc);
  assert.match(converted!.plain_text, /公开正文/);
  assert.deepEqual(converted!.props, { title: "闰日笔记", journal_date: date, tags: ["保留"],
    cover: "cover-id", icon: "图标", pageStyle: { wide: true }, favorite: true });
  const { items } = await run<DiaryList>("journal.listRange", { from: date, to: date, includeExcerpt: true }, invoker);
  assert.equal(items[0]!.id, legacy.id);
  assert.equal(items[0]!.excerpt, "公开正文");
  const { nodes } = await run<{ nodes: NodeMetaView[] }>("node.list", { spaceId: main, excludeTypes: ["record"] });
  assert.deepEqual(nodes.map(({ id, title, type }) => [id, title, type]), [[collectionId, "日记", "collection"]]);
  const retry = await run<Migration>("journal.migrateLegacy");
  assert.deepEqual([retry.config.journalCollectionId, retry.migrated, retry.skipped, retry.cleanedFolders], [collectionId, 0, 0, 0]);
});

test("legacy migration skips conflicts and nodes with children, and scopes cleanup to empty editable folders", { skip }, async () => {
  const { collection } = await run<JournalDb>("journal.initJournalDb", { spaceId: main });
  const conflictDate = "2028-03-01";
  await run("journal.getOrCreate", { date: conflictDate });
  const written = await createNode({ spaceId: privateSpace, title: "有正文的目录", props: { journalFolder: "root" },
    blocks: [{ type: "paragraph", text: "请保留这页" }] });
  const empty = await createNode({ parentId: written.id, title: "空年份", props: { journalFolder: "year" } });
  const nested = await createNode({ parentId: empty.id, title: "空月份", props: { journalFolder: "month" } });
  const legacy = await createNode({ parentId: nested.id, title: "可跨空间迁移", props: { journalDate: "2028-03-04" } });
  const conflict = await createNode({ spaceId: privateSpace, title: "日期冲突", props: { journalDate: conflictDate } });
  const withChild = await createNode({ spaceId: privateSpace, title: "有子页", props: { journalDate: "2028-03-02" } });
  await createNode({ parentId: withChild.id, title: "务必保留" });
  const elsewhere = await createNode({ spaceId: main, title: "范围外", props: { journalDate: "2028-03-03" } });
  await assert.rejects(run("journal.migrateLegacy", { collectionId: collection.id }, invoker), { code: "forbidden" });
  await assert.rejects(run("journal.migrateLegacy", { collectionId: collection.id }, agent, invoker), { code: "forbidden" });
  const result = await run<Migration>("journal.migrateLegacy", { collectionId: collection.id, spaceId: privateSpace });
  assert.deepEqual([result.migrated, result.skipped, result.cleanedFolders, result.config.legacyJournalCount], [1, 2, 2, 3]);
  const { rows: surviving } = await queryFixture(admin, "select id from nodes where id = any($1) and deleted_at is null and type = 'doc'", [
    [conflict.id, withChild.id, elsewhere.id, written.id, empty.id, nested.id],
  ]);
  assert.deepEqual(new Set(surviving.map(({ id }) => id)), new Set([conflict.id, withChild.id, elsewhere.id, written.id]));
  assert.equal((await run<Diary>("journal.getOrCreate", { date: "2028-03-04", createIfMissing: false })).node!.id, legacy.id);
});

test("journal risk traverses more than sixteen ancestors for sensitivity, verification and sharing", { skip }, async () => {
  const root = await createNode({ spaceId: main, title: "深层祖先", sensitivity: "restricted" });
  await run("node.setReviewState", { nodeId: root.id, reviewState: "verified" });
  await run("share.create", { targetType: "node", targetId: root.id, includeChildren: true });
  const ancestors = Array.from({ length: 18 }, () => ulid());
  await queryFixture(admin, `insert into nodes (id, workspace_id, space_id, parent_id, type, title, sort_key, created_by, updated_by)
    select id, $1, $2, parent_id, 'doc', id, 'A', $3, $3 from unnest($4::text[], $5::text[]) as chain(id, parent_id)`,
    [ws, main, owner, ancestors, [root.id, ...ancestors.slice(0, -1)]]);
  const { collection } = await run<JournalDb>("journal.initJournalDb", { spaceId: main });
  await run("node.move", { nodeId: collection.id, parentId: ancestors.at(-1) });
  const result = await run<Pending>("journal.getOrCreate", { date: "2028-04-01", collectionId: collection.id }, agent);
  assert.equal(result.proposal.riskClass, 3);
  assert.deepEqual(result.proposal.riskReasons, ["目标为严格受限内容", "目标已标记为「已验证」", "内容处于公开分享范围"]);
});

test("batched proposal preflight finishes locking all journal destinations before taking the audit lock", { skip }, async () => {
  const first = await journalDb(main, "一号库");
  const second = await journalDb(main, "二号库");
  let batch: Promise<Pending> | undefined;
  try {
    await withWorkspaceClient(pool, ws, async (c) => {
      const { rows: [blocker] } = await c.query<{ pid: number }>(
        "select pg_backend_pid() as pid from nodes where id = $1 for update", [second.id]);
      batch = run<Pending>("proposal.create", { changes: [
        { op: "journal.getOrCreate", input: { collectionId: first.id, date: "2028-04-02" } },
        { op: "journal.getOrCreate", input: { collectionId: second.id, date: "2028-04-03" } },
      ] }, agent);
      void batch.catch(() => {});
      await waitForBlockedTransaction(blocker!.pid);
      await c.query("set local lock_timeout = '3s'");
      const written = await run<Diary>("journal.getOrCreate", { collectionId: second.id, date: "2028-04-04" }, owner,
        undefined, (operation) => operation(c));
      assert.equal(written.created, true);
    });
  } catch (error) {
    await batch?.catch(() => {});
    throw error;
  }
  const result = await batch!;
  const { rows } = await queryFixture(admin, `select node_id, payload->>'collectionId' as collection_id,
    payload->>'spaceId' as space_id from changes where proposal_id = $1 order by seq`, [result.proposal.id]);
  assert.deepEqual(rows, [first, second].map(({ id }) => ({ node_id: id, collection_id: id, space_id: main })));
  assert.equal((await run<{ status: string }>("proposal.approve", { proposalId: result.proposal.id })).status, "approved");
});

test("mixed approval acquires journal space locks before the first replay audit", { skip }, async () => {
  const titleNode = await createNode({ spaceId: main, title: "原始标题" });
  const collection = await journalDb(confidential);
  const { share } = await run<{ share: { id: string } }>("share.create", { targetType: "space", targetId: confidential });
  const date = "2028-04-05";
  const { proposal } = await run<Pending>("proposal.create", { changes: [
    { op: "node.updateTitle", input: { nodeId: titleNode.id, title: "审批标题" } },
    { op: "journal.getOrCreate", input: { collectionId: collection.id, date } },
  ] }, agent);

  let approval: Promise<{ status: string }> | undefined;
  try {
    await withWorkspaceClient(pool, ws, async (c) => {
      const { rows: [blocker] } = await c.query<{ pid: number }>(
        "select pg_backend_pid() as pid from spaces where id = $1 for update", [confidential],
      );
      approval = run("proposal.approve", { proposalId: proposal.id });
      void approval.catch(() => {});
      await waitForBlockedTransaction(blocker!.pid);
      await c.query("set local lock_timeout = '3s'");
      await run("share.update", { shareId: share.id, allowIndexing: false }, owner, undefined, (operation) => operation(c));
    });
  } catch (error) {
    await approval?.catch(() => {});
    throw error;
  }
  assert.equal((await approval!)?.status, "approved");
  const { node } = await run<{ node: NodeMetaView }>("node.get", { nodeId: titleNode.id });
  assert.equal(node.title, "审批标题");
  const diary = await run<Diary>("journal.getOrCreate", { collectionId: collection.id, date, createIfMissing: false });
  assert.equal(diary.node?.parentId, collection.id);
});

test("permanent collection deletion requires rebinding until explicitly unbound", { skip }, async () => {
  const { collection } = await run<JournalDb>("journal.initJournalDb", { spaceId: main });
  await run("node.delete", { nodeId: collection.id, permanent: true });
  const fallback = await journalDb(main, "其他日记库");
  const date = "2028-04-05";
  const boundError = { code: "not_found", message: "已绑定的日记数据库不可用，请在设置中重新选择" };
  await assert.rejects(run("journal.getOrCreate", { date }), boundError);
  await assert.rejects(run("journal.getOrCreate", { date, createIfMissing: false }), boundError);
  await run("journal.updateConfig", { journalCollectionId: null });
  assert.equal((await run<Diary>("journal.getOrCreate", { date })).node?.parentId, fallback.id);
});

test("a proposal to initialize a journal keeps that intent on replay", { skip }, async () => {
  const date = "2028-04-06";
  await queryFixture(admin, "update spaces set default_sensitivity = 'restricted' where id = any($1::text[])", [[main, confidential]]);
  const secondDate = "2028-04-07";
  const obsolete = await createNode({ spaceId: main, type: "collection", title: "没有日期字段的旧库",
    props: { synoJournalDb: true, schema: { fields: [{ id: "title", name: "标题", type: "text" }] } } });
  const bootstrapping = await run<Pending>("proposal.create", { changes: [date, secondDate].map((day) => ({
    op: "journal.getOrCreate", input: { spaceId: main, date: day },
  })) }, agent);
  assert.equal((await run<{ status: string }>("proposal.approve", { proposalId: bootstrapping.proposal.id })).status, "approved");
  const { items } = await run<DiaryList>("journal.listRange", { spaceId: main, from: date, to: secondDate });
  assert.deepEqual(items.map(({ journalDate }) => journalDate), [date, secondDate]);
  assert.equal(new Set(items.map(({ collectionId }) => collectionId)).size, 1);
  assert.notEqual(items[0]?.collectionId, obsolete.id);
  const pending = await run<Pending>("journal.getOrCreate", { spaceId: confidential, date }, agent);
  const { rows: [change] } = await queryFixture(admin, "select payload from changes where proposal_id = $1", [pending.proposal.id]);
  assert.deepEqual(change!.payload, { spaceId: confidential, date, createIfMissing: true, createCollection: true });
  await journalDb(confidential, "后来建的库");
  await assert.rejects(run("proposal.approve", { proposalId: pending.proposal.id }), { code: "conflict" });
  assert.equal((await run<Diary>("journal.getOrCreate", { spaceId: confidential, date, createIfMissing: false })).node, null);
  await assert.rejects(run("proposal.create", { changes: [{ op: "journal.migrateLegacy", input: {} }] }), { code: "forbidden" });
  await assert.rejects(run("journal.migrateLegacy", { spaceId: confidential }, agent), { code: "forbidden" });
});

test("migration that creates a journal database takes the audit lock after changing node placement", { skip }, async () => {
  const legacy = await createNode({ spaceId: main, title: "旧日记", props: { journalDate: "2028-04-09" } });
  const source = await createNode({ spaceId: main, title: "普通页面" });
  const parent = await createNode({ spaceId: main, title: "普通目录" });

  let migration: Promise<Migration> | undefined;
  try {
    await withWorkspaceClient(pool, ws, async (c) => {
      const { rows: [blocker] } = await c.query<{ pid: number }>(
        "select pg_backend_pid() as pid from workspaces where id = $1 for no key update", [ws],
      );
      migration = run("journal.migrateLegacy", { spaceId: main });
      void migration.catch(() => {});
      await waitForBlockedTransaction(blocker!.pid);
      await c.query("set local lock_timeout = '3s'");
      await run("node.move", { nodeId: source.id, parentId: parent.id }, owner, undefined, (operation) => operation(c));
    });
  } catch (error) {
    await migration?.catch(() => {});
    throw error;
  }
  const result = await migration!;
  assert.equal(result.migrated, 1);
  const { node } = await run<{ node: NodeMetaView }>("node.get", { nodeId: legacy.id });
  assert.equal(node.type, "record");
  assert.equal(node.parentId, result.config.journalCollectionId);
});

test("legacy migration retains source classification and skips newly exposed content", { skip }, async () => {
  await queryFixture(admin, `update spaces set default_sensitivity = 'restricted', default_tags = array['源空间标签'] where id = $1`, [privateSpace]);
  const legacy = await createNode({ spaceId: privateSpace, title: "保密记录", sensitivity: "public", tags: ["原有标签"],
    props: { journalDate: "2028-04-07" } });
  const target = await journalDb(main, "私有目标");
  const result = await run<Migration>("journal.migrateLegacy", { collectionId: target.id, spaceId: privateSpace });
  assert.equal(result.migrated, 1);
  const { rows: [converted] } = await queryFixture(admin, "select sensitivity, tags from nodes where id = $1", [legacy.id]);
  assert.deepEqual(converted, { sensitivity: "restricted", tags: ["原有标签", "源空间标签"] });

  const publicTarget = await journalDb(main, "已公开目标");
  await run("share.create", { targetType: "node", targetId: publicTarget.id, includeChildren: false });
  const privateSource = await createNode({ spaceId: privateSpace, title: "仍私有", props: { journalDate: "2028-04-08" } });
  const publicSource = await createNode({ spaceId: privateSpace, title: "已公开", props: { journalDate: "2028-04-09" } });
  await run("share.create", { targetType: "node", targetId: publicSource.id, includeChildren: false });
  const second = await run<Migration>("journal.migrateLegacy", { collectionId: publicTarget.id, spaceId: privateSpace });
  assert.deepEqual([second.migrated, second.skipped], [1, 1]);
  const { rows } = await queryFixture(admin, "select id, type, parent_id from nodes where id = any($1::text[]) order by id", [[privateSource.id, publicSource.id]]);
  assert.deepEqual(rows, [{ id: privateSource.id, type: "doc", parent_id: null }, { id: publicSource.id, type: "record", parent_id: publicTarget.id }]);
});

test("migration normalizes schema values, preserves page metadata and synchronizes relations", { skip }, async () => {
  const target = await journalDb(main);
  const related = await createNode({ spaceId: main, type: "collection", title: "关联库",
    props: { schema: { fields: [{ id: "title", name: "标题", type: "text" }] } } });
  const { record: relatedRecord } = await run<{ record: RecordView }>("record.create", { collectionId: related.id, values: { title: "关联记录" } });
  const { fields } = await run<{ fields: CollectionField[] }>("collection.updateSchema", { collectionId: target.id, fields: [
    { id: "title", name: "标题", type: "text", primary: true }, { id: "journal_date", name: "日期", type: "date" },
    { id: "points", name: "计数", type: "number" }, { id: "related", name: "关联", type: "relation",
      options: { bidirectional: true, targetCollectionId: related.id } },
    { id: "reference", name: "单向关联", type: "relation", relationTarget: related.id },
  ] });
  const inverseId = fields.find(({ id }) => id === "related")?.syncedPropertyId;
  assert.ok(inverseId);
  const legacy = await createNode({ spaceId: main, title: "旧日记", tags: ["既有"], props: {
    journalDate: "2028-04-10", points: 12, related: [relatedRecord.id], reference: relatedRecord.id,
    orphanProperty: "旧模板残留", coverPos: 40,
  } });
  const invalid = await createNode({ spaceId: main, title: "待检查", props: { journalDate: "2028-04-11", points: "不可解析" } });
  const staleRelation = await createNode({ spaceId: main, title: "失效关联", props: { journalDate: "2028-04-12", related: [ulid()] } });
  const wrongCollection = await createNode({ spaceId: main, type: "collection", title: "其他关联库",
    props: { schema: { fields: [{ id: "title", name: "标题", type: "text" }] } } });
  const { record: wrongRecord } = await run<{ record: RecordView }>("record.create", { collectionId: wrongCollection.id });
  const invalidReferences = await Promise.all([ulid(), wrongRecord.id].map((reference, i) =>
    createNode({ spaceId: main, title: "无效单向关联", props: { journalDate: `2028-04-1${3 + i}`, reference } })));
  const migration = await run<Migration>("journal.migrateLegacy", { collectionId: target.id });
  assert.deepEqual([migration.migrated, migration.skipped], [1, 4]);
  for (const original of invalidReferences) {
    const { rows: [preserved] } = await queryFixture(admin, "select type, props from nodes where id = $1", [original.id]);
    assert.equal(preserved!.type, "doc");
    assert.deepEqual(preserved!.props, original.props);
  }
  const { rows: [stale] } = await queryFixture(admin, "select type, props from nodes where id = $1", [staleRelation.id]);
  assert.equal(stale!.type, "doc");
  assert.deepEqual(stale!.props.related, staleRelation.props.related);
  const { rows: [row] } = await run<QueriedCollection>("collection.query", { collectionId: target.id });
  assert.equal(row!.id, legacy.id);
  assert.equal(row!.props.points, 12);
  assert.equal(row!.props.reference, relatedRecord.id);
  assert.equal(row!.props.coverPos, 40);
  assert.equal(row!.props.orphanProperty, undefined);
  const { rows: [old] } = await queryFixture(admin, "select type, props from nodes where id = $1", [invalid.id]);
  assert.equal(old!.type, "doc");
  assert.equal(old!.props.points, "不可解析");
  const { rows: [mirror] } = await run<QueriedCollection>("collection.query", { collectionId: related.id });
  assert.equal(mirror!.props[inverseId], legacy.id);
  const { rows: edges } = await queryFixture(admin, "select src_node, dst_node from edges where kind = 'rel_field' and src_node = any($1::text[]) order by src_node", [[legacy.id, relatedRecord.id]]);
  assert.equal(edges.length, 3);
  const { node } = await run<{ node: NodeMetaView }>("node.updateTitle", { nodeId: legacy.id, title: "重命名" });
  assert.equal(node.title, "重命名");
  assert.equal(node.props.title, "重命名");
  const { rows: [search] } = await queryFixture(admin, "select plain_text from nodes where id = $1", [legacy.id]);
  assert.match(search!.plain_text, /重命名/);
  const { record } = await run<{ record: RecordView }>("record.update", { recordId: legacy.id, tags: ["修改"] });
  assert.equal(record.title, "重命名");
  assert.equal(record.props.title, "重命名");
  const sameTitle = await run<{ record: RecordView }>("record.update", { recordId: legacy.id, values: { title: "重命名", points: 13 } });
  assert.equal(sameTitle.record.title, "重命名");
  assert.equal(sameTitle.record.props.points, 13);
  assert.deepEqual(record.tags, ["修改"]);
  const { record: renamed } = await run<{ record: RecordView }>("record.update", { recordId: legacy.id, values: { title: "表格中重命名" } });
  assert.equal(renamed.title, "表格中重命名");
  const fallback = await run<{ node: NodeMetaView }>("node.updateTitle", { nodeId: relatedRecord.id, title: "关联记录改名" });
  assert.equal(fallback.node.props.title, fallback.node.title);
});

test("journal bindings reject schema fields that share page metadata keys", { skip }, async () => {
  for (const field of [{ id: "cover", name: "日期", type: "date" }, { id: "icon", name: "主字段", type: "text", primary: true }]) {
    const collection = await createNode({ spaceId: main, type: "collection", title: "字段冲突", props: { schema: { fields: [
      field, { id: "journal_date", name: "日记日期", type: "date" },
    ] } } });
    await assert.rejects(run("journal.initJournalDb", { collectionId: collection.id }), { code: "bad_request" });
    await assert.rejects(run("journal.updateConfig", { journalCollectionId: collection.id }), { code: "bad_request" });
  }
});

test("ordinary record creates and updates serialize with journal creation and migration", { skip }, async () => {
  const { collection } = await run<JournalDb>("journal.initJournalDb", { spaceId: main });
  const date = "2028-04-12";
  const duplicate = await Promise.allSettled([
    run<Diary>("journal.getOrCreate", { date }),
    run("record.create", { collectionId: collection.id, values: { journal_date: { start: `${date}T13:00:00Z` } } }),
  ]);
  assert.equal(duplicate[0]!.status, "fulfilled");
  if (duplicate[1]!.status === "rejected") assert.equal(duplicate[1]!.reason.code, "conflict");
  const dateToMigrate = "2028-04-13";
  await createNode({ spaceId: main, title: "旧日记", props: { journalDate: dateToMigrate } });
  const { record } = await run<{ record: RecordView }>("record.create", { collectionId: collection.id, values: { journal_date: "2028-04-14" } });
  const updated = await Promise.allSettled([
    run<Migration>("journal.migrateLegacy"),
    run("record.update", { recordId: record.id, values: { journal_date: dateToMigrate } }),
    run("record.create", { collectionId: collection.id, values: { journal_date: "2028-04-15" } }),
  ]);
  assert.equal(updated[0]!.status, "fulfilled");
  assert.equal(updated[2]!.status, "fulfilled");
  if (updated[1]!.status === "rejected") assert.equal(updated[1]!.reason.code, "conflict");
  const { items } = await run<DiaryList>("journal.listRange", { from: date, to: "2028-04-15", collectionId: collection.id });
  assert.equal(items.filter(({ journalDate }) => journalDate === date).length, 1);
  assert.equal(items.filter(({ journalDate }) => journalDate === dateToMigrate).length, 1);
  const { rows: [keys] } = await queryFixture(admin, "select count(*)::int as total, count(distinct sort_key)::int as distinct_keys from nodes where parent_id = $1", [collection.id]);
  assert.equal(keys!.total, keys!.distinct_keys);
});

test("legacy journal excerpts honor block ACL before migration", { skip }, async () => {
  const date = "2028-04-16";
  const hidden = ulid();
  const legacy = await createNode({ spaceId: main, title: "旧日记", props: { journalDate: date }, blocks: [
    { id: hidden, type: "paragraph", text: "私密段落" }, { type: "paragraph", text: "公开段落" },
  ] });
  await run("blockAcl.upsert", { nodeId: legacy.id, blockId: hidden, subject: `principal:${invoker}`, effect: "deny_read" });
  const { items } = await run<DiaryList>("journal.listRange", { from: date, to: date, includeExcerpt: true }, agent, invoker);
  assert.deepEqual(items.map(({ id, isLegacy, excerpt }) => [id, isLegacy, excerpt]), [[legacy.id, true, "公开段落"]]);
});

test("opposing node moves prevent cycles without a database deadlock", { skip }, async () => {
  const a = await createNode({ spaceId: main, title: "A" });
  const b = await createNode({ spaceId: main, title: "B" });
  const outcomes = await Promise.allSettled([
    run("node.move", { nodeId: a.id, parentId: b.id }), run("node.move", { nodeId: b.id, parentId: a.id }),
  ]);
  assert.equal(outcomes.filter(({ status }) => status === "fulfilled").length, 1);
  const rejected = outcomes.find((r) => r.status === "rejected");
  assert.equal(rejected?.reason.code, "bad_request");
});

for (const mode of ["direct", "approval"] as const) {
  test(`opposing moves across two ancestor chains cannot create a cycle (${mode})`, { skip }, async () => {
    const a = await createNode({ spaceId: main, title: "A" });
    const a1 = await createNode({ parentId: a.id, title: "A1" });
    const b = await createNode({ spaceId: main, title: "B" });
    const b1 = await createNode({ parentId: b.id, title: "B1" });
    const opposite = { nodeId: b.id, parentId: a1.id };
    const pending = mode === "approval" ? await run<Pending>("proposal.create", {
      changes: [{ op: "node.move", input: opposite }],
    }, agent) : null;
    let opposingMove: Promise<unknown> | undefined;
    try {
      await withWorkspaceClient(pool, ws, async (c) => {
        await run("node.move", { nodeId: a.id, parentId: b1.id }, owner, undefined, (operation) => operation(c));
        const { rows: [blocker] } = await c.query<{ pid: number }>("select pg_backend_pid() as pid");
        opposingMove = pending ? run("proposal.approve", { proposalId: pending.proposal.id }) : run("node.move", opposite);
        void opposingMove.catch(() => {});
        await waitForBlockedTransaction(blocker!.pid);
      });
    } catch (error) {
      await opposingMove?.catch(() => {});
      throw error;
    }
    await assert.rejects(opposingMove!, { code: "conflict" });
    const { rows } = await queryFixture<{ id: string; parent_id: string | null }>(admin,
      "select id, parent_id from nodes where id = any($1::text[])", [[a.id, a1.id, b.id, b1.id]],
    );
    const parents = new Map(rows.map(({ id, parent_id }) => [id, parent_id]));
    assert.deepEqual([parents.get(a.id), parents.get(a1.id), parents.get(b.id), parents.get(b1.id)], [b1.id, a.id, null, b.id]);
  });
}

test("journal MCP and OpenAPI catalogs expose their declared operations", { skip }, async () => {
  const mcpResource = "http://localhost:8787/mcp";
  const response = await handleMcp({ jsonrpc: "2.0", id: 1, method: "tools/list" }, undefined, {
    registry, pool, mcpResource, resolve: async () => ({ principal: principals.get(owner)!, credentialId: ulid(), authKind: "pat" }),
  });
  assert.equal(response.status, 200);
  const tools = (response.body as { result: { tools: Array<{ name: string }> } }).result.tools;
  assert.deepEqual(tools.filter(({ name }) => name.startsWith("journal_")).map(({ name }) => name).sort(),
    ["journal_getOrCreate", "journal_listRange"]);
  const { paths } = registry.toOpenApi(mcpResource) as { paths: Record<string, unknown> };
  for (const name of ["getConfig", "updateConfig", "initJournalDb", "initTaskBoard", "getOrCreate", "listRange", "migrateLegacy"]) {
    assert.ok(paths[`/api/ops/journal.${name}`]);
  }
});
