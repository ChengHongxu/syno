import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPool, migrate, withReadClient, withSystemClient, withWorkspaceClient, type PrincipalRow } from "@syno/db";
import { OperationRegistry, type CollectionField, type JournalConfigView, type NodeMetaView, type OperationTransaction, type RecordView, type SavedViewSpec } from "@syno/operations";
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
type DiaryList = { items: Array<{ id: string; spaceId: string; journalDate: string; excerpt?: string }> };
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

async function countChanges() {
  return (await queryFixture<{ count: number }>(admin, "select count(*)::int as count from changes where workspace_id = $1", [ws])).rows[0]!.count;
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

test("configuration validates bindings and hides archived, deleted or unauthorized resources", { skip }, async () => {
  const defaults = await run<JournalConfigView>("journal.getConfig");
  assert.deepEqual(defaults, {
    journalSpaceId: null, journalParentId: null, journalTemplateId: null, journalTag: "日记",
    taskCollectionId: null, taskCollectionSpaceId: null, taskCollectionTitle: null,
    taskStatusFieldId: null, taskDueDateFieldId: null, calendarShowLunar: true, calendarShowWeekNumbers: true,
  });
  const parent = await createNode({ spaceId: privateSpace, title: "个人目录" });
  const board = await createNode({ spaceId: privateSpace, type: "collection", title: "个人待办", props: { schema: { fields: [
    { id: "choice", name: "选择", type: "select" }, { id: "progress", name: "进度", type: "status" },
    { id: "due", name: "截止", type: "date" }, { id: "next", name: "下次", type: "date" },
  ] } } });
  const { template } = await run<{ template: { id: string } }>("template.create", { name: "个人模板", spaceId: privateSpace });
  await assert.rejects(run("journal.updateConfig", { journalSpaceId: main, journalParentId: parent.id }), { code: "bad_request" });
  await assert.rejects(run("journal.updateConfig", { journalTag: "line\nbreak" }), { code: "bad_request" });
  const updated = await run<JournalConfigView>("journal.updateConfig", {
    journalParentId: parent.id, journalTemplateId: template.id, journalTag: " # 我的日记 ",
    taskCollectionId: board.id, taskStatusFieldId: "choice", taskDueDateFieldId: "next",
    calendarShowLunar: false, calendarShowWeekNumbers: false,
  });
  assert.deepEqual(updated, { ...defaults, journalSpaceId: privateSpace, journalParentId: parent.id,
    journalTemplateId: template.id, journalTag: "我的日记", taskCollectionId: board.id, taskCollectionSpaceId: privateSpace,
    taskCollectionTitle: "个人待办", taskStatusFieldId: "choice", taskDueDateFieldId: "next",
    calendarShowLunar: false, calendarShowWeekNumbers: false });
  const { rows: [change] } = await queryFixture(admin, `select inverse from changes where workspace_id = $1
    and op = 'journal.updateConfig' order by seq desc limit 1`, [ws]);
  assert.equal(change!.inverse.kind, "journal.updateConfig");
  assert.equal(change!.inverse.journalTag, "日记");
  const fallback = await run<JournalConfigView>("journal.updateConfig", { taskStatusFieldId: "due", taskDueDateFieldId: "progress" });
  assert.equal(fallback.taskStatusFieldId, "progress");
  assert.equal(fallback.taskDueDateFieldId, "due");
  const hidden = { ...defaults, journalTag: "我的日记", calendarShowLunar: false, calendarShowWeekNumbers: false };
  assert.deepEqual(await run("journal.getConfig", {}, owner, invoker), hidden);
  assert.deepEqual(await run("journal.getConfig", {}, invoker), defaults);
  await assert.rejects(run("journal.updateConfig", { taskCollectionId: board.id }, invoker), { code: "not_found" });
  await assert.rejects(run("journal.updateConfig", { journalTag: "delegate" }, owner, invoker), { code: "forbidden" });
  await assert.rejects(run("journal.initTaskBoard", { spaceId: main }, agent, invoker), { code: "forbidden" });
  const date = "2026-12-25";
  await createNode({ spaceId: privateSpace, parentId: parent.id, title: date, props: { journalDate: date } });
  const boundError = { code: "not_found", message: "已绑定的日记空间或父页面不可用，请在设置中重新选择" };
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
  await queryFixture(admin, "update nodes set deleted_at = now() where id = any($1::text[])", [[board.id, parent.id]]);
  await queryFixture(admin, "delete from workspace_templates where id = $1", [template.id]);
  assert.deepEqual(await run("journal.getConfig"), { ...hidden, journalSpaceId: privateSpace });
  await assert.rejects(run("journal.getOrCreate", { date }), boundError);
  assert.equal(await countChanges(), before);
  assert.deepEqual(await run("journal.updateConfig", { journalSpaceId: null, taskCollectionId: null, journalTag: "日记",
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
    ["看板", "kanban"], ["全部待办", "list"], ["今日到期", "list"], ["日程", "calendar"],
  ]);
  assert.equal(savedViews![0]!.groupBy, "status");
  assert.equal(savedViews![3]!.dateField, "due_date");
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

test("unbound journal lookups prefer the same editable space as creation", { skip }, async () => {
  const date = "2026-12-09";
  const viewerDiary = await createNode({ spaceId: main, title: date, props: { journalDate: date } });
  const editorDiary = await createNode({ spaceId: privateSpace, title: date, props: { journalDate: date } });
  const read = { date, createIfMissing: false };
  assert.equal((await run<Diary>("journal.getOrCreate", read, invoker)).node!.id, viewerDiary.id);
  const opened = await run<Diary>("journal.getOrCreate", { date }, invoker);
  assert.equal(opened.node!.id, viewerDiary.id);
  assert.equal(opened.created, false);
  await assert.rejects(run("journal.getOrCreate", { date: "2026-12-10" }, invoker), { code: "forbidden" });
  await run("grant.create", { subject: `principal:${invoker}`, relation: "editor", object: `space:${privateSpace}` });
  assert.equal((await run<Diary>("journal.getOrCreate", read, invoker)).node!.id, editorDiary.id);
  assert.equal((await run<Diary>("journal.getOrCreate", { date }, invoker)).node!.id, editorDiary.id);
});

test("diary archive creation and lookups are idempotent across concurrent dates, scopes and renames", { skip }, async () => {
  const outsideDate = "2026-12-09";
  const otherFolder = await createNode({ spaceId: main, title: "其他日记目录" });
  const outside = await createNode({ spaceId: main, parentId: otherFolder.id, title: outsideDate, props: { journalDate: outsideDate } });
  assert.equal((await run<Diary>("journal.getOrCreate", { date: outsideDate, createIfMissing: false })).node!.id, outside.id);
  const first = await run<Diary>("journal.getOrCreate", { date: "2026-12-10" });
  assert.equal(first.created, true);
  assert.deepEqual(first.node!.tags, ["日记"]);
  const config = await run<JournalConfigView>("journal.getConfig");
  assert.equal(config.journalSpaceId, main);
  assert.equal(config.journalParentId, null);
  assert.equal((await run<Diary>("journal.getOrCreate", { date: outsideDate })).node!.id, outside.id);
  const { rows: [archive] } = await queryFixture(admin,
    "select id from nodes where workspace_id = $1 and space_id = $2 and props->>'journalFolder' = 'root'", [ws, main],
  );
  const results = await Promise.all([
    ...Array.from({ length: 5 }, () => run<Diary>("journal.getOrCreate", { date: "2027-01-11", spaceId: main })),
    ...Array.from({ length: 3 }, () => run<Diary>("journal.getOrCreate", { date: "2027-01-11", parentId: archive!.id })),
    run<Diary>("journal.getOrCreate", { date: "2027-01-12", spaceId: main }),
  ]);
  assert.equal(results.filter(({ created }) => created).length, 2);
  assert.equal(new Set(results.slice(0, 8).map(({ node }) => node!.id)).size, 1);
  const { rows: folders } = await queryFixture(admin, `select id, parent_id, title, props->>'journalFolder' as kind,
    props->>'journalPeriod' as period from nodes where workspace_id = $1 and space_id = $2 and props ? 'journalFolder'`, [ws, main]);
  assert.equal(folders.length, 5);
  const root = folders.find(({ kind }) => kind === "root")!;
  const year = folders.find(({ period }) => period === "2026")!;
  const month = folders.find(({ period }) => period === "2026-12")!;
  assert.deepEqual([root.title, year.title, month.title, first.node!.title], ["日记", "2026", "2026-12", "2026-12-10"]);
  assert.deepEqual([root.parent_id, year.parent_id, month.parent_id, first.node!.parentId], [null, root.id, year.id, month.id]);
  for (const [nodeId, title] of [[root.id, "我的日记"], [month.id, "十二月"], [first.node!.id, "周记"]]) {
    await run("node.updateTitle", { nodeId, title });
  }
  const before = await countChanges();
  const again = await run<Diary>("journal.getOrCreate", { date: "2026-12-10", spaceId: main }, invoker);
  assert.equal(again.node!.id, first.node!.id);
  assert.equal(again.node!.title, "周记");
  assert.equal(again.created, false);
  assert.deepEqual(await run("journal.getOrCreate", { date: "2026-12-11", createIfMissing: false }), {
    node: null, created: false, prevDate: "2026-12-10", nextDate: "2027-01-11",
  });
  assert.equal(await countChanges(), before);
  for (const date of ["2026-02-30", "2026-13-01", "2026-2-03", "2026-02-03\n", "0000-01-01"]) {
    await assert.rejects(run("journal.getOrCreate", { date }), { code: "bad_request" });
  }
  const leap = await run<Diary>("journal.getOrCreate", { date: "2028-02-29", createIfMissing: false });
  assert.equal(leap.node, null);
});

test("diary templates interpolate content and tags while keeping the system date and archive markers", { skip }, async () => {
  const { template } = await run<{ template: { id: string } }>("template.create", {
    name: "日记模板", spaceId: main, contentMd: "日期 {{date}}，空间 {{space}}，作者 {{author}}，标题 {{title}}。心情 {{mood}}。",
    variables: [{ name: "mood", defaultValue: "平静", required: true }, { name: "date", defaultValue: "wrong" },
      { name: "title", required: true }],
    defaultProps: { journalDate: "2000-01-01", journalFolder: "root", journalPeriod: "spoofed",
      summary: ["{{date}}", "{{space}}", "{{mood}}"], tags: ["模板", "# 日记"] },
  });
  await run("journal.updateConfig", { journalTemplateId: template.id });
  const { node } = await run<Diary>("journal.getOrCreate", { date: "2026-12-14" });
  assert.deepEqual(node!.props, { journalDate: "2026-12-14", summary: ["2026-12-14", "公共空间", "平静"], tags: ["模板", "日记"] });
  const doc = await run<{ text: string }>("node.get", { nodeId: node!.id });
  assert.match(doc.text, /日期 2026-12-14，空间 公共空间，作者 作者，标题 2026-12-14。心情 平静/);
  await run("journal.updateConfig", { journalTemplateId: null, journalTag: "" });
  const untagged = await run<Diary>("journal.getOrCreate", { date: "2026-12-15" });
  assert.deepEqual(untagged.node!.tags, []);
  const { template: missingValue } = await run<{ template: { id: string } }>("template.create", {
    name: "必填模板", variables: [{ name: "mood", required: true }],
  });
  await assert.rejects(run("journal.getOrCreate", { date: "2026-12-16", templateId: missingValue.id }),
    { code: "bad_request", message: "模板缺少必填变量: mood" });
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
  const restricted = await createNode({ spaceId: main, title: "受限目录", sensitivity: "restricted" });
  const restrictedRequest = await run<Pending>("journal.getOrCreate", { ...fresh, parentId: restricted.id }, agent);
  assert.equal(restrictedRequest.proposal.riskClass, 3);
  const parent = await createNode({ spaceId: confidential, title: "年度复盘" });
  await assert.rejects(run("journal.getOrCreate", { ...fresh, parentId: parent.id, spaceId: main }, agent), { code: "bad_request" });
  await run("grant.create", { subject: `principal:${invoker}`, relation: "editor", object: `space:${confidential}` });
  await queryFixture(admin,
    "insert into agent_space_trust (workspace_id, principal_id, space_id, trust_level) values ($1,$2,$3,1)", [ws, agent, confidential],
  );
  const humanCreated = await run<Diary>("journal.getOrCreate", { date: existingDate, parentId: parent.id });
  const before = await countChanges();
  const existing = await run<Diary>("journal.getOrCreate", { date: existingDate, parentId: parent.id }, agent, invoker);
  assert.equal(existing.node!.id, humanCreated.node!.id);
  assert.equal(existing.created, false);
  assert.equal(await countChanges(), before);

  const pending = await run<Pending>("journal.getOrCreate", { ...fresh, parentId: parent.id }, agent, invoker);
  assert.equal(pending.proposal.riskClass, 2);
  const { rows: [proposal] } = await queryFixture(admin, "select title from proposals where id = $1", [pending.proposal.id]);
  assert.equal(proposal!.title, `创建 ${date} 的日记`);
  const diariesForApproval = () => queryFixture(admin,
    "select id, created_by from nodes where workspace_id = $1 and props->>'journalDate' = $2", [ws, date],
  );
  assert.equal((await diariesForApproval()).rows.length, 0);
  let direct: Promise<Diary> | undefined;
  const approval = await withWorkspaceClient(pool, ws, async (c) => {
    // Hold the approval's parent lock until the competing request is waiting on it.
    const { rows: [lock] } = await c.query<{ pid: number }>(
      "select pg_backend_pid() as pid from nodes where id = $1 for update", [parent.id],
    );
    direct = run<Diary>("journal.getOrCreate", { date: "2027-01-28", parentId: parent.id });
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
  assert.equal((await direct)?.created, true);
  const { rows: diaries } = await diariesForApproval();
  assert.equal(diaries.length, 1);
  assert.equal(diaries[0]!.created_by, agent);
  const { rows: changes } = await queryFixture(admin,
    "select proposal_id, principal_id, act_by, risk_class from changes where workspace_id = $1 and node_id = $2 and op = 'node.create'",
    [ws, diaries[0]!.id],
  );
  assert.deepEqual(changes, [{ proposal_id: pending.proposal.id, principal_id: agent, act_by: invoker, risk_class: 2 }]);
  await queryFixture(admin, "update agent_space_trust set frozen_until = now() + interval '1 hour' where principal_id = $1 and space_id = $2", [agent, confidential]);
  await assert.rejects(run("journal.getOrCreate", { date: "2027-01-31", parentId: parent.id }, agent), /熔断/);
  await queryFixture(admin, "update principals set deny_tags = array['日记'] where id = $1", [agent]);
  await assert.rejects(run("journal.getOrCreate", { date: "2027-01-31", spaceId: main }, agent), { code: "forbidden" });
  const deniedRead = await run<Diary>("journal.getOrCreate", { date: existingDate, spaceId: main, createIfMissing: false }, agent);
  assert.deepEqual(deniedRead, { node: null, created: false, prevDate: null, nextDate: null });
});

test("journal writes in verified archives and effective public shares require L3 approval", { skip }, async () => {
  const { node } = await run<Diary>("journal.getOrCreate", { date: "2027-04-01", spaceId: main });
  const monthId = node!.parentId!;
  await run("share.create", { targetType: "node", targetId: monthId, includeChildren: false });
  assert.equal((await run<Diary>("journal.getOrCreate", { date: "2027-04-02", spaceId: main }, agent)).created, true);

  await run("share.create", { targetType: "node", targetId: monthId, includeChildren: true });
  const sharedArchive = await run<Pending>("journal.getOrCreate", { date: "2027-04-03", spaceId: main }, agent);
  assert.equal(sharedArchive.proposal.riskClass, 3);
  assert.deepEqual(sharedArchive.proposal.riskReasons, ["内容处于公开分享范围"]);
  const sameDate = await run<Diary>("journal.getOrCreate", { date: "2027-04-01", spaceId: main }, agent);
  assert.equal(sameDate.node!.id, node!.id);
  assert.equal(sameDate.created, false);

  const may = await run<Diary>("journal.getOrCreate", { date: "2027-05-01", spaceId: main });
  await run("node.setReviewState", { nodeId: may.node!.parentId, reviewState: "verified" });
  const verifiedArchive = await run<Pending>("journal.getOrCreate", { date: "2027-05-02", spaceId: main }, agent);
  assert.equal(verifiedArchive.proposal.riskClass, 3);
  assert.deepEqual(verifiedArchive.proposal.riskReasons, ["目标已标记为「已验证」"]);

  await run("share.create", { targetType: "space", targetId: main });
  const sharedSpace = await run<Pending>("journal.getOrCreate", { date: "2027-06-01", spaceId: main }, agent);
  assert.equal(sharedSpace.proposal.riskClass, 3);
  assert.deepEqual(sharedSpace.proposal.riskReasons, ["内容处于公开分享范围"]);
});

test("nearby diary dates and range excerpts use the visibility intersection and redact protected blocks", { skip }, async () => {
  await createNode({ spaceId: main, title: "之前的日记", props: { journalDate: "2027-01-12" } });
  const hiddenForAgent = ulid();
  const hiddenForInvoker = ulid();
  const subjectDoc = await createNode({ spaceId: main, title: "可见日记", props: { journalDate: "2028-03-01" }, blocks: [
    { type: "paragraph", id: hiddenForAgent, text: "agent-secret" },
    { type: "paragraph", id: hiddenForInvoker, text: "invoker-secret" },
    { type: "paragraph", text: `可见内容 ${"字".repeat(240)}` },
  ] });
  for (const [blockId, subject] of [[hiddenForAgent, `principal:${agent}`], [hiddenForInvoker, `principal:${invoker}`]]) {
    await run("blockAcl.upsert", { nodeId: subjectDoc.id, blockId, subject, effect: "deny_read" });
  }
  const deniedDate = await createNode({ spaceId: main, title: "标签受限", props: { journalDate: "2028-02-29" }, tags: ["拒绝"] });
  const other = await createNode({ spaceId: privateSpace, title: "私有日记", props: { journalDate: "2028-03-02" } });
  const visibleAfter = await createNode({ spaceId: main, title: "另一篇", props: { journalDate: "2028-03-03" } });
  await createNode({ spaceId: main, title: "旧数据的非法日期", props: { journalDate: "2028-02-30" } });
  await queryFixture(admin, "update principals set deny_tags = array['拒绝'] where id = $1", [agent]);
  const scope = { from: "2028-02-28", to: "2028-03-03" };
  const all = await run<DiaryList>("journal.listRange", scope);
  assert.deepEqual(all.items.map(({ id }) => id), [deniedDate.id, subjectDoc.id, other.id, visibleAfter.id]);
  assert.ok(all.items.every((item) => !("excerpt" in item)));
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
  for (const name of ["getConfig", "updateConfig", "initTaskBoard", "getOrCreate", "listRange"]) {
    assert.ok(paths[`/api/ops/journal.${name}`]);
  }
});
