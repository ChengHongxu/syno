import { isBlockTree, treeText } from "@syno/blocks";
import type { NodeMetaRow, NodeRow, Sensitivity, UserDailyPrefsRow } from "@syno/db";
import { AppError } from "@syno/shared";
import type { PoolClient } from "pg";
import { z } from "zod";
import { recordChange } from "../audit.js";
import { loadBulkDenyReadByNode, redactBlockTree } from "../block-acl.js";
import { projectDocumentDeletions } from "../deletion-ledger.js";
import { assertUniqueJournalDate, journalDateFieldIds, journalPageProps, journalRecordDateSql, journalRecordDay, lockJournalCollections, resolveRecordPrimaryTextField } from "../journal-records.js";
import { isNodeOrSpacePubliclyShared, lockNodesAndAncestors } from "../node-ancestry.js";
import { syncRecordRelationEdges } from "../links.js";
import { buildNodePlainText, extractBlockTreePlainText } from "../plain-text.js";
import {
  accessSubjects,
  allSubjectsEditNodeSql,
  allSubjectsViewNodeSql,
  allSubjectsViewSpaceSql,
  assertDelegatedAccess,
  assertNodeTags,
  assertTags,
  effectiveNodeTagsSql,
  normalizeTags,
  resolveTagProps,
  SensitivitySchema,
  syncTagProps,
  spaceItemAclSql,
  subjectParams,
  visibleSpaceSql,
} from "../policy.js";
import { loadEffectiveTrustLevel } from "../trust.js";
import { defineOp, type OpContext } from "../types.js";
import {
  CollectionSchemaSchema,
  extractRelationIds,
  insertCollectionRecord,
  isReadOnlyFieldType,
  isValidCalendarDate,
  nextRecordSortKey,
  normalizeRecordProps,
  SavedViewSpecSchema,
  syncBidirectionalRelations,
  type CollectionField,
} from "./collections.js";
import { createNode, loadNode, NODE_META_COLS, prepareNodeCreation, toNodeView, type NodeView } from "./nodes.js";
import { interpolatePropValue, renderTemplateVariables, resolveTemplateVariables } from "./templates.js";

const DEFAULT_JOURNAL_TAG = "日记";
const datePattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}$";
const dateSchema = z.string().length(10).regex(new RegExp(datePattern)).refine((value) => {
  const [year = 0, month = 0, day = 0] = value.split("-").map(Number);
  return isValidCalendarDate(year, month, day);
}, "需要有效的公历日期 YYYY-MM-DD");
const id = z.string().min(1);
const nullableId = id.nullable();

const configInput = z.object({
  journalSpaceId: nullableId,
  journalCollectionId: nullableId,
  journalDateFieldId: nullableId,
  journalTemplateId: nullableId,
  journalTag: z.string(),
  taskCollectionId: nullableId,
  taskStatusFieldId: nullableId,
  taskDueDateFieldId: nullableId,
  calendarShowLunar: z.boolean(),
  calendarShowWeekNumbers: z.boolean(),
});
const configOutput = configInput.extend({
  journalCollectionSpaceId: nullableId,
  journalCollectionTitle: z.string().nullable(),
  legacyJournalCount: z.number().int().nonnegative(),
  taskCollectionSpaceId: nullableId,
  taskCollectionTitle: z.string().nullable(),
});
export type JournalConfigView = z.output<typeof configOutput>;
type Prefs = z.output<typeof configInput> & { journalCollectionBound: boolean };

const defaultPrefs: Prefs = {
  journalSpaceId: null,
  journalCollectionId: null,
  journalCollectionBound: false,
  journalDateFieldId: null,
  journalTemplateId: null,
  journalTag: DEFAULT_JOURNAL_TAG,
  taskCollectionId: null,
  taskStatusFieldId: null,
  taskDueDateFieldId: null,
  calendarShowLunar: true,
  calendarShowWeekNumbers: true,
};
const workspaceTarget = (ctx: OpContext) => ({ type: "workspace" as const, id: ctx.principal.workspace_id, anyScope: true });
const spaceTarget = (id: string) => ({ type: "space" as const, id });
const nodeTarget = (id: string) => ({ type: "node" as const, id });
const isDelegated = (ctx: OpContext) => !!ctx.actByPrincipal && ctx.actByPrincipal.id !== ctx.principal.id;

function assertOwnPrefs(ctx: OpContext) {
  if (isDelegated(ctx)) throw new AppError("forbidden", "禁止通过委托修改他人个人工作台偏好");
}

async function lockPrefs(c: PoolClient, ctx: OpContext) {
  // Lock the principal even before a preferences row exists, so partial patches can't overwrite each other.
  await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`daily-prefs:${ctx.principal.workspace_id}:${ctx.principal.id}`]);
}

async function readPrefs(c: PoolClient, ctx: OpContext): Promise<Prefs> {
  const { rows: [row] } = await c.query<UserDailyPrefsRow>(
    "select * from user_daily_prefs where workspace_id = $1 and principal_id = $2",
    [ctx.principal.workspace_id, ctx.principal.id],
  );
  return row ? {
    journalSpaceId: row.journal_space_id,
    journalCollectionId: row.journal_collection_id,
    journalCollectionBound: row.journal_collection_bound,
    journalDateFieldId: row.journal_date_field_id,
    journalTemplateId: row.journal_template_id,
    journalTag: row.journal_tag,
    taskCollectionId: row.task_collection_id,
    taskStatusFieldId: row.task_status_field_id,
    taskDueDateFieldId: row.task_due_date_field_id,
    calendarShowLunar: row.calendar_show_lunar,
    calendarShowWeekNumbers: row.calendar_show_week_numbers,
  } : { ...defaultPrefs };
}

async function savePrefs(c: PoolClient, ctx: OpContext, before: Prefs, next: Prefs, op: string) {
  await c.query(
    `insert into user_daily_prefs (principal_id, workspace_id, journal_space_id, journal_collection_id, journal_date_field_id,
       journal_template_id, journal_tag, task_collection_id, task_status_field_id, task_due_date_field_id,
       calendar_show_lunar, calendar_show_week_numbers, journal_collection_bound)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     on conflict (principal_id) do update set
       journal_space_id = excluded.journal_space_id, journal_collection_id = excluded.journal_collection_id,
       journal_date_field_id = excluded.journal_date_field_id, journal_collection_bound = excluded.journal_collection_bound,
       journal_template_id = excluded.journal_template_id, journal_tag = excluded.journal_tag,
       task_collection_id = excluded.task_collection_id, task_status_field_id = excluded.task_status_field_id,
       task_due_date_field_id = excluded.task_due_date_field_id, calendar_show_lunar = excluded.calendar_show_lunar,
       calendar_show_week_numbers = excluded.calendar_show_week_numbers, updated_at = now()`,
    [ctx.principal.id, ctx.principal.workspace_id, next.journalSpaceId, next.journalCollectionId, next.journalDateFieldId,
      next.journalTemplateId, next.journalTag, next.taskCollectionId, next.taskStatusFieldId,
      next.taskDueDateFieldId, next.calendarShowLunar, next.calendarShowWeekNumbers, next.journalCollectionBound],
  );
  await recordChange(c, ctx, {
    op,
    nodeId: null,
    riskClass: 1,
    payload: { fields: (Object.keys(next) as Array<keyof Prefs>).filter((key) => before[key] !== next[key]) },
    inverse: { kind: "journal.updateConfig", ...configInput.parse(before) },
  });
}

interface JournalSpace {
  id: string;
  name: string;
  default_tags: string[];
  default_sensitivity: Sensitivity;
}

function activeSpaceSql(alias: string) {
  return `${alias}.deleted_at is null and ${alias}.archived_at is null`;
}

async function findSpace(c: PoolClient, ctx: OpContext, spaceId: string | null,
  relation: "viewer" | "editor" | null, lock = false) {
  const subjects = relation ? accessSubjects(ctx.principal, ctx.actByPrincipal) : [];
  const params = subjectParams(subjects, 3);
  const acl = relation === "viewer" ? visibleSpaceSql(params)
    : relation === "editor" ? spaceItemAclSql(params, "editor", "s.id", "s.workspace_id") : "true";
  const { rows: [space] } = await c.query<JournalSpace>(
    `select s.id, s.name, s.default_tags, s.default_sensitivity from spaces s
      where s.workspace_id = $1 and ($2::text is null or s.id = $2) and ${activeSpaceSql("s")} and ${acl}
      order by s.sort_key collate "C", s.id limit 1 ${lock ? "for share of s" : ""}`,
    [ctx.principal.workspace_id, spaceId, ...subjects],
  );
  return space ?? null;
}

type VisibleNodeRow = NodeMetaRow & { effective_tags: string[]; effective_sensitivity: Sensitivity };

async function findCollections(c: PoolClient, ctx: OpContext, collectionId: string | null, spaceId: string | null, includeMarked: boolean) {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const { rows } = await c.query<VisibleNodeRow>(
    `select ${NODE_META_COLS}
       from nodes n join spaces s on s.id = n.space_id and s.workspace_id = n.workspace_id
      where n.workspace_id = $1 and n.type = 'collection' and n.deleted_at is null and ${activeSpaceSql("s")}
        and (n.id = $2 or ($4::boolean and n.props->>'synoJournalDb' = 'true'))
        and ($3::text is null or n.space_id = $3)
        and ${allSubjectsViewNodeSql(subjectParams(subjects, 5), "n")}
      order by n.created_at, n.id`,
    [ctx.principal.workspace_id, collectionId, spaceId, includeMarked, ...subjects],
  );
  return rows;
}

async function findCollection(c: PoolClient, ctx: OpContext, collectionId: string | null) {
  return collectionId ? (await findCollections(c, ctx, collectionId, null, false))[0] ?? null : null;
}

function collectionFields(props: Record<string, unknown> | undefined) {
  return CollectionSchemaSchema.safeParse(props?.schema).data?.fields ?? [];
}

function journalCollection(row: VisibleNodeRow | null, dateFieldId: string | null) {
  if (!row) return null;
  const fields = collectionFields(row.props);
  if (fields.some(({ id }) => journalPageProps.includes(id))) return null;
  const dates = fields.filter((f) => f.type === "date");
  const dateField = dates.find((f) => f.id === dateFieldId) ?? dates[0];
  const primary = resolveRecordPrimaryTextField(fields);
  return dateField ? { row, fields, dateField, primary } : null;
}

type JournalCollection = NonNullable<ReturnType<typeof journalCollection>>;
const unavailableJournal = () => new AppError("not_found", "已绑定的日记数据库不可用，请在设置中重新选择");

function requireJournalCollection(row: VisibleNodeRow | null, dateFieldId: string | null) {
  if (!row) throw new AppError("not_found", "日记数据库不存在或不可查看");
  if (collectionFields(row.props).some(({ id }) => journalPageProps.includes(id))) {
    throw new AppError("bad_request", "所选日记数据库的字段 ID 与页面属性冲突");
  }
  const collection = journalCollection(row, dateFieldId);
  if (!collection) throw new AppError("bad_request", "所选日记数据库需要包含至少一个日期字段");
  return collection;
}

function withJournalCollection(prefs: Prefs, collection: JournalCollection): Prefs {
  return { ...prefs, journalCollectionId: collection.row.id, journalCollectionBound: true, journalDateFieldId: collection.dateField.id,
    journalSpaceId: collection.row.space_id };
}

async function findTemplate(c: PoolClient, ctx: OpContext, templateId: string | null) {
  if (!templateId) return null;
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const acl = allSubjectsViewSpaceSql(subjectParams(subjects, 3), "s.id", "s.workspace_id");
  const { rows: [template] } = await c.query<{
    id: string; content_md: string; default_props: Record<string, unknown> | null; variables: unknown;
  }>(
    `select t.id, t.content_md, t.default_props, t.variables from workspace_templates t
      where t.workspace_id = $1 and t.id = $2 and (t.space_id is null or exists (
        select 1 from spaces s where s.id = t.space_id and s.workspace_id = t.workspace_id and ${activeSpaceSql("s")} and ${acl}
      ))`,
    [ctx.principal.workspace_id, templateId, ...subjects],
  );
  return template ?? null;
}

async function configView(c: PoolClient, ctx: OpContext, prefs: Prefs): Promise<JournalConfigView> {
  const space = prefs.journalSpaceId ? await findSpace(c, ctx, prefs.journalSpaceId, "viewer") : null;
  const journal = journalCollection(await findCollection(c, ctx, prefs.journalCollectionId), prefs.journalDateFieldId);
  const template = await findTemplate(c, ctx, prefs.journalTemplateId);
  const collection = await findCollection(c, ctx, prefs.taskCollectionId);
  const fields = collectionFields(collection?.props);
  const status = fields.find((f) => f.id === prefs.taskStatusFieldId && (f.type === "status" || f.type === "select"))
    ?? fields.find((f) => f.type === "status") ?? fields.find((f) => f.type === "select");
  const due = fields.find((f) => f.id === prefs.taskDueDateFieldId && f.type === "date")
    ?? fields.find((f) => f.type === "date");
  return {
    ...configInput.parse(prefs),
    journalSpaceId: journal?.row.space_id ?? space?.id ?? null,
    journalCollectionId: journal?.row.id ?? null,
    journalCollectionSpaceId: journal?.row.space_id ?? null,
    journalCollectionTitle: journal?.row.title ?? null,
    journalDateFieldId: journal?.dateField.id ?? null,
    legacyJournalCount: await legacyJournalCount(c, ctx),
    journalTemplateId: template?.id ?? null,
    taskCollectionId: collection?.id ?? null,
    taskCollectionSpaceId: collection?.space_id ?? null,
    taskCollectionTitle: collection?.title ?? null,
    taskStatusFieldId: status?.id ?? null,
    taskDueDateFieldId: due?.id ?? null,
  };
}

export const journalGetConfig = defineOp({
  name: "journal.getConfig",
  title: "读取日记和任务偏好",
  description: "读取当前主体的日记、任务和日历偏好，只返回当前可见的资源绑定。",
  input: z.object({}),
  output: configOutput,
  relation: "viewer",
  target: (_input, ctx) => workspaceTarget(ctx),
  baseRisk: 0,
  readOnly: true,
  reversible: false,
  mcp: false,
  async execute(_input, ctx, c) {
    return configView(c, ctx, await readPrefs(c, ctx));
  },
});

export const journalUpdateConfig = defineOp({
  name: "journal.updateConfig",
  title: "更新日记和任务偏好",
  description: "更新当前主体的个人偏好。资源绑定可用 null 清除，日记标签可用空字符串关闭。",
  input: configInput.partial(),
  output: configOutput,
  relation: "viewer",
  target: (_input, ctx) => {
    assertOwnPrefs(ctx);
    return workspaceTarget(ctx);
  },
  baseRisk: 1,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    await lockPrefs(c, ctx);
    const before = await readPrefs(c, ctx);
    const prefs: Prefs = { ...configInput.parse({ ...before, ...input }),
      journalCollectionBound: input.journalCollectionId === undefined ? before.journalCollectionBound : input.journalCollectionId !== null };
    if (input.journalSpaceId && !await findSpace(c, ctx, input.journalSpaceId, "viewer")) {
      throw new AppError("not_found", "日记空间不存在或不可查看");
    }
    if (input.journalCollectionId === null || prefs.journalCollectionId !== before.journalCollectionId) {
      prefs.journalDateFieldId = input.journalDateFieldId ?? null;
    }
    const journalId = prefs.journalCollectionId;
    if (journalId && (input.journalCollectionId !== undefined || input.journalDateFieldId !== undefined)) {
      await loadNode(c, journalId, "share");
      await lockJournalCollections(c, ctx.principal.workspace_id, [journalId]);
      const collection = requireJournalCollection(await findCollection(c, ctx, journalId), prefs.journalDateFieldId);
      prefs.journalSpaceId = collection.row.space_id;
      prefs.journalDateFieldId = collection.dateField.id;
    }
    if (input.journalTemplateId && !await findTemplate(c, ctx, input.journalTemplateId)) {
      throw new AppError("not_found", "日记模板不存在或不可查看");
    }
    if (input.journalTag !== undefined) prefs.journalTag = normalizeTags([input.journalTag])[0] ?? "";
    if (input.taskCollectionId && !await findCollection(c, ctx, input.taskCollectionId)) {
      throw new AppError("not_found", "任务集合不存在或不可查看");
    }
    if (prefs.taskCollectionId !== before.taskCollectionId) {
      prefs.taskStatusFieldId = input.taskStatusFieldId ?? null;
      prefs.taskDueDateFieldId = input.taskDueDateFieldId ?? null;
    }
    await savePrefs(c, ctx, before, prefs, "journal.updateConfig");
    return configView(c, ctx, prefs);
  },
});

const journalDbSchema = CollectionSchemaSchema.parse({ fields: [
  { id: "title", name: "标题", type: "text", primary: true },
  { id: "journal_date", name: "日期", type: "date" },
] });
const journalDbViews = z.array(SavedViewSpecSchema).parse([
  { id: "stream", name: "全部日记", layout: "list", sorts: [{ field: "journal_date", dir: "desc" }] },
  { id: "table", name: "表格", layout: "table", sorts: [{ field: "journal_date", dir: "desc" }] },
]);
const collectionInitInput = z.object({ collectionId: id.optional(), spaceId: id.optional(), title: z.string().trim().min(1).max(500).optional() });
const collectionInitOutput = z.object({ config: configOutput, collection: z.custom<NodeView>(), created: z.boolean() });

async function prepareJournalDb(c: PoolClient, ctx: OpContext, space: JournalSpace, title = "日记") {
  const { node, audit } = await prepareNodeCreation({
    type: "collection", title, spaceId: space.id,
    props: { schema: journalDbSchema, savedViews: journalDbViews, synoJournalDb: true },
  }, ctx, c);
  return { node, collection: requireJournalCollection(await findCollection(c, ctx, node.id), "journal_date"), audit };
}

async function createJournalDb(c: PoolClient, ctx: OpContext, space: JournalSpace, title?: string) {
  const { node, collection, audit } = await prepareJournalDb(c, ctx, space, title);
  await audit();
  return { node, collection };
}

export const journalInitJournalDb = defineOp({
  name: "journal.initJournalDb",
  title: "初始化日记数据库",
  description: "绑定具备日期字段的现有集合，或创建带有标题、日期和预设视图的日记集合。",
  input: collectionInitInput,
  output: collectionInitOutput,
  relation: "viewer",
  target: (input, ctx) => {
    assertOwnPrefs(ctx);
    return input.collectionId ? nodeTarget(input.collectionId) : input.spaceId ? spaceTarget(input.spaceId) : workspaceTarget(ctx);
  },
  baseRisk: 1,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    await lockPrefs(c, ctx);
    const before = await readPrefs(c, ctx);
    let node: NodeView;
    let collection: JournalCollection;
    if (input.collectionId) {
      await loadNode(c, input.collectionId, "share");
      await lockJournalCollections(c, ctx.principal.workspace_id, [input.collectionId]);
      collection = await explicitJournalCollection(c, ctx, input.collectionId, input.spaceId, before);
      node = toNodeView(collection.row);
    } else {
      const taskCollection = await findCollection(c, ctx, before.taskCollectionId);
      const destination = input.spaceId ? await findSpace(c, ctx, input.spaceId, "viewer")
        : (before.journalSpaceId ? await findSpace(c, ctx, before.journalSpaceId, "viewer") : null)
          ?? (taskCollection ? await findSpace(c, ctx, taskCollection.space_id, null) : null)
          ?? await findSpace(c, ctx, null, "editor");
      if (!destination) throw new AppError("not_found", "找不到可用的日记空间");
      await lockJournalCollections(c, ctx.principal.workspace_id, [destination.id]);
      const space = await findSpace(c, ctx, destination.id, null, true);
      if (!space) throw new AppError("not_found", "找不到可用的日记空间");
      await assertJournalEditor(c, ctx, { space, collection: null });
      ({ node, collection } = await createJournalDb(c, ctx, space, input.title));
    }
    const next = withJournalCollection(before, collection);
    await savePrefs(c, ctx, before, next, "journal.initJournalDb");
    return { config: await configView(c, ctx, next), collection: node, created: !input.collectionId };
  },
});

const taskBoardSchema = CollectionSchemaSchema.parse({ fields: [
  { id: "name", name: "任务名称", type: "text", primary: true },
  { id: "status", name: "状态", type: "status", options: [
    { label: "待办", group: "todo", color: "gray" },
    { label: "进行中", group: "in_progress", color: "blue" },
    { label: "已完成", group: "complete", color: "green" },
  ] },
  { id: "priority", name: "优先级", type: "select", options: ["高", "中", "低"] },
  { id: "due_date", name: "到期日", type: "date" },
  { id: "assignee", name: "负责人", type: "person" },
] });
const incompleteTasks = { field: "status", op: "neq", value: "已完成" };
const taskBoardViews = z.array(SavedViewSpecSchema).parse([
  { id: "board", name: "看板", layout: "kanban", groupBy: "status" },
  { id: "open", name: "全部待办", layout: "list", filters: [incompleteTasks], sorts: [{ field: "due_date", dir: "asc" }] },
  { id: "today", name: "今日到期", layout: "list", filters: [{ field: "due_date", op: "eq", value: "$today" }, incompleteTasks] },
]);

export const journalInitTaskBoard = defineOp({
  name: "journal.initTaskBoard",
  title: "初始化任务集合",
  description: "绑定现有集合，或创建包含状态、优先级和到期日等字段以及预设视图的任务集合。",
  input: collectionInitInput,
  output: collectionInitOutput,
  relation: "viewer",
  target: (input, ctx) => {
    assertOwnPrefs(ctx);
    return input.collectionId ? nodeTarget(input.collectionId) : input.spaceId ? spaceTarget(input.spaceId) : workspaceTarget(ctx);
  },
  baseRisk: 1,
  reversible: true,
  mcp: false,
  async execute(input, ctx, c) {
    await lockPrefs(c, ctx);
    const before = await readPrefs(c, ctx);
    let collection: NodeView;
    if (input.collectionId) {
      const row = await findCollection(c, ctx, input.collectionId);
      if (!row) throw new AppError("not_found", "任务集合不存在或不可查看");
      collection = toNodeView(row);
    } else {
      const space = input.spaceId ? await findSpace(c, ctx, input.spaceId, null, true)
        : ((before.journalSpaceId && await findSpace(c, ctx, before.journalSpaceId, "viewer", true))
            || await findSpace(c, ctx, null, "editor", true));
      if (!space) throw new AppError("not_found", "找不到可用的任务空间");
      await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", spaceTarget(space.id));
      if (!input.spaceId && ctx.principal.kind !== "human") {
        await loadEffectiveTrustLevel(c, ctx.principal, space.id, { enforceCircuitBreaker: true });
      }
      ({ node: collection } = await createNode({
        type: "collection", title: input.title ?? "任务", spaceId: space.id,
        props: { schema: taskBoardSchema, savedViews: taskBoardViews, synoTaskBoard: true },
      }, ctx, c));
    }
    const next = { ...before, taskCollectionId: collection.id };
    if (before.taskCollectionId !== collection.id) {
      next.taskStatusFieldId = null;
      next.taskDueDateFieldId = null;
    }
    await savePrefs(c, ctx, before, next, "journal.initTaskBoard");
    return { config: await configView(c, ctx, next), collection, created: !input.collectionId };
  },
});

const destinationInput = z.object({ collectionId: id.optional(), spaceId: id.optional() });
type DestinationInput = z.output<typeof destinationInput>;
const getOrCreateInput = destinationInput.extend({
  date: dateSchema,
  templateId: id.optional(),
  createIfMissing: z.boolean().default(true),
  createCollection: z.literal(true).optional().describe("仅供提案重放固定新建日记数据库的落点"),
}).strict();
export type JournalRequest = z.output<typeof getOrCreateInput>;

async function explicitJournalCollection(c: PoolClient, ctx: OpContext, collectionId: string,
  spaceId: string | undefined, prefs: Prefs) {
  const collection = requireJournalCollection(await findCollection(c, ctx, collectionId),
    collectionId === prefs.journalCollectionId ? prefs.journalDateFieldId : null);
  if (spaceId && spaceId !== collection.row.space_id) {
    throw new AppError("bad_request", "日记数据库不属于所选空间");
  }
  return collection;
}

interface JournalTarget {
  space: JournalSpace;
  collection: JournalCollection | null;
  createCollection?: true;
}

// Multiple dates in one proposal may share a collection created earlier in the same replay.
const replayCollections = new WeakMap<OpContext, Map<string, string>>();

async function findSpaceJournal(c: PoolClient, ctx: OpContext, spaceId: string, prefs: Prefs) {
  const rows = await findCollections(c, ctx, prefs.journalCollectionId, spaceId, true);
  const bound = journalCollection(rows.find(({ id }) => id === prefs.journalCollectionId) ?? null, prefs.journalDateFieldId);
  if (bound) return bound;
  for (const row of rows) {
    const collection = journalCollection(row, null);
    if (collection) return collection;
  }
  return null;
}

async function resolveJournalTarget(c: PoolClient, ctx: OpContext, input: DestinationInput, prefs: Prefs): Promise<JournalTarget> {
  let collection: JournalCollection | null = null;
  let space: JournalSpace | null = null;
  if ("createCollection" in input && input.createCollection && input.spaceId) {
    space = await findSpace(c, ctx, input.spaceId, "viewer");
    if (!space) throw new AppError("not_found", "找不到可用的日记空间");
    const replayCollection = replayCollections.get(ctx)?.get(space.id);
    if (!replayCollection) return { space, collection: null, createCollection: true };
    collection = await explicitJournalCollection(c, ctx, replayCollection, space.id, prefs);
    return { space, collection };
  }
  if (input.collectionId) {
    collection = await explicitJournalCollection(c, ctx, input.collectionId, input.spaceId, prefs);
  } else if (!input.spaceId && prefs.journalCollectionBound && !prefs.journalCollectionId) {
    throw unavailableJournal();
  } else if (!input.spaceId && prefs.journalCollectionId) {
    collection = journalCollection(await findCollection(c, ctx, prefs.journalCollectionId), prefs.journalDateFieldId);
    if (!collection) throw unavailableJournal();
  }
  if (collection) {
    space = await findSpace(c, ctx, collection.row.space_id, null);
  } else if (input.spaceId) {
    space = await findSpace(c, ctx, input.spaceId, "viewer");
  } else {
    space = (prefs.journalSpaceId ? await findSpace(c, ctx, prefs.journalSpaceId, "viewer") : null)
      ?? await findSpace(c, ctx, null, "editor") ?? await findSpace(c, ctx, null, "viewer");
  }
  if (!space) {
    if (!input.collectionId && !input.spaceId && prefs.journalCollectionId) throw unavailableJournal();
    throw new AppError("not_found", "找不到可用的日记空间");
  }
  return { space, collection: collection ?? await findSpaceJournal(c, ctx, space.id, prefs) };
}

async function pinJournalTargets(c: PoolClient, ctx: OpContext, targets: JournalTarget[], legacyIds?: string[]) {
  const workspaceId = ctx.principal.workspace_id;
  const roots = targets.flatMap(({ collection }) => collection ? [collection.row.id] : []);
  const locked = await lockNodesAndAncestors(c, workspaceId, roots, legacyIds, legacyIds ? "update" : "share");
  await lockJournalCollections(c, workspaceId, targets.map(({ space, collection }) => collection?.row.id ?? space.id));
  const pinned = [];
  const prefs = targets.some(({ collection }) => !collection) ? await readPrefs(c, ctx) : null;
  for (const target of targets) {
    const { collection } = target;
    const space = await findSpace(c, ctx, target.space.id, null, true);
    if (!space) {
      if (collection) throw unavailableJournal();
      throw new AppError("not_found", "找不到可用的日记空间");
    }
    const current = collection
      ? journalCollection(await findCollection(c, ctx, collection.row.id), collection.dateField.id)
      : await findSpaceJournal(c, ctx, space.id, prefs!);
    if (collection && (!current || current.row.space_id !== space.id)) throw unavailableJournal();
    if (target.createCollection && current) {
      throw new AppError("conflict", "审批后日记数据库的落点已变更，请重新提交提案");
    }
    // Release the space advisory lock and retry in node-first order if another request created the collection.
    if (!collection && current) return null;
    pinned.push({ space, collection: current, locked });
  }
  return pinned;
}

async function withJournalTargetRetry<T>(c: PoolClient, prepare: () => Promise<T | null>): Promise<T> {
  await c.query("savepoint journal_target");
  let result: T | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    result = await prepare();
    if (result) break;
    await c.query("rollback to savepoint journal_target");
  }
  await c.query("release savepoint journal_target");
  if (!result) throw new AppError("conflict", "日记数据库的落点已变更，请重试");
  return result;
}

async function assertJournalEditor(c: PoolClient, ctx: OpContext, target: JournalTarget) {
  await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", target.collection
    ? nodeTarget(target.collection.row.id) : { ...spaceTarget(target.space.id), useResultingTags: true });
  if (ctx.principal.kind !== "human") {
    await loadEffectiveTrustLevel(c, ctx.principal, target.space.id, { enforceCircuitBreaker: true });
  }
}

const legacyDate = "(n.props->>'journalDate')";
const legacyNode = "n.type = 'doc' and n.deleted_at is null and n.props ? 'journalDate'";
const recordNode = "n.type = 'record' and n.deleted_at is null";
const nodeTags = effectiveNodeTagsSql("n");

function validStoredDate(date: string) {
  return `${date} ~ '${datePattern}' and pg_input_is_valid(${date}, 'date')`;
}

async function legacyJournalCount(c: PoolClient, ctx: OpContext) {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const { rows: [row] } = await c.query<{ count: number }>(
    `select count(*)::int as count from nodes n join spaces s on s.id = n.space_id and s.workspace_id = n.workspace_id
      where n.workspace_id = $1 and ${legacyNode} and ${activeSpaceSql("s")} and ${validStoredDate(legacyDate)}
        and ${allSubjectsViewNodeSql(subjectParams(subjects, 2), "n")}`,
    [ctx.principal.workspace_id, ...subjects],
  );
  return row!.count;
}

function diaryScope(ctx: OpContext, collection: JournalCollection, date: string) {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const isDefaultDate = collection.dateField.id === "journal_date";
  return {
    date: journalRecordDateSql(isDefaultDate ? "'journal_date'" : "$5::text"),
    params: [ctx.principal.workspace_id, collection.row.space_id, collection.row.id, date,
      ...(isDefaultDate ? [] : [collection.dateField.id]), ...subjects],
    where: `n.workspace_id = $1 and n.space_id = $2 and n.parent_id = $3 and ${recordNode}
      ${isDefaultDate ? "and n.props ? 'journal_date'" : ""}
      and ${allSubjectsViewNodeSql(subjectParams(subjects, isDefaultDate ? 5 : 6), "n")}`,
  };
}

type DiaryScope = ReturnType<typeof diaryScope>;
async function findDiary(c: PoolClient, scope: DiaryScope) {
  const { rows: [row] } = await c.query<VisibleNodeRow>(
    `select ${NODE_META_COLS} from nodes n where ${scope.where} and ${scope.date} = $4
      order by n.created_at, n.id limit 1`, scope.params,
  );
  return row ? toNodeView(row) : null;
}

async function diaryNeighbors(c: PoolClient, scope: DiaryScope | null) {
  if (!scope) return { prevDate: null, nextDate: null };
  const { rows: [row] } = await c.query<{ prev: string | null; next: string | null }>(
    `with visible_dates as not materialized (
       select ${scope.date} as date from nodes n where ${scope.where} and ${validStoredDate(scope.date)}
     ) select (select max(date) from visible_dates where date < $4) as prev,
              (select min(date) from visible_dates where date > $4) as next`,
    scope.params,
  );
  return { prevDate: row!.prev, nextDate: row!.next };
}

async function diaryContent(c: PoolClient, ctx: OpContext, input: JournalRequest, prefs: Prefs, target: JournalTarget) {
  await assertJournalEditor(c, ctx, target);
  const template = await findTemplate(c, ctx, input.templateId ?? prefs.journalTemplateId);
  if (input.templateId && !template) throw new AppError("not_found", "日记模板不存在或不可查看");
  const vars = resolveTemplateVariables(template?.variables, { date: input.date, author: ctx.principal.display_name,
    space: target.space.name, title: input.date, time: new Date().toISOString().slice(11, 16) });
  const defaults = template ? interpolatePropValue(template.default_props ?? {}, vars) as Record<string, unknown> : {};
  const fields = target.collection?.fields ?? journalDbSchema.fields;
  const dateFieldId = target.collection?.dateField.id ?? "journal_date";
  const primary = target.collection ? target.collection.primary?.id : "title";
  const writable = fields.filter((field) => !isReadOnlyFieldType(field.type));
  const values = Object.fromEntries(writable.filter(({ id }) => Object.hasOwn(defaults, id))
    .map(({ id }) => [id, defaults[id]]));
  if (primary) values[primary] = input.date;
  values[dateFieldId] = input.date;
  const tags = normalizeTags([...normalizeTags(defaults.tags), ...(prefs.journalTag ? [prefs.journalTag] : [])]);
  await assertTags(c, ctx.principal, ctx.actByPrincipal, [...tags, ...target.space.default_tags]);
  const { props } = resolveTagProps(normalizeRecordProps(fields, values), tags);
  const markdown = template ? renderTemplateVariables(template.content_md, vars) : "";
  const sensitiveFields = writable.filter((field) => field.sensitive && Object.hasOwn(props, field.id)).map((field) => field.name);
  return { props, markdown, templateId: template?.id ?? null, sensitiveFields };
}

async function prepareDiaryTargets(c: PoolClient, ctx: OpContext, inputs: JournalRequest[], allowAutoBind: boolean) {
  return withJournalTargetRetry(c, async () => {
    let prefs = await readPrefs(c, ctx);
    const resolveTargets = async () => {
      const targets = [];
      for (const input of inputs) targets.push(await resolveJournalTarget(c, ctx, input, prefs));
      return targets;
    };
    let targets = await resolveTargets();
    const shouldAutoBind = (input: JournalRequest, target: JournalTarget) => allowAutoBind && ctx.principal.kind === "human"
      && !isDelegated(ctx) && !input.collectionId && !input.spaceId && !target.collection;
    const autoBind = inputs.map((input, index) => shouldAutoBind(input, targets[index]!));
    if (autoBind.some(Boolean)) {
      await lockPrefs(c, ctx);
      prefs = await readPrefs(c, ctx);
      targets = await resolveTargets();
    }
    const pinned = await pinJournalTargets(c, ctx, targets);
    return pinned?.map((target, index) => ({ prefs, target, autoBind: autoBind[index]! })) ?? null;
  });
}

async function prepareDiaryWrites(c: PoolClient, ctx: OpContext, inputs: JournalRequest[], allowAutoBind: boolean) {
  const targets = await prepareDiaryTargets(c, ctx, inputs, allowAutoBind);
  const writes = [];
  for (const [index, input] of inputs.entries()) {
    const { prefs, target, autoBind } = targets[index]!;
    const scope = target.collection ? diaryScope(ctx, target.collection, input.date) : null;
    const existing = scope ? await findDiary(c, scope) : null;
    const content = existing ? null : await diaryContent(c, ctx, input, prefs, target);
    writes.push({ prefs, target, autoBind, scope, existing, content });
  }
  return writes;
}

// Execution and proposal preflight consume the same locked destination that risk assessment used.
const preparedDiaryWrites = new WeakMap<JournalRequest, Awaited<ReturnType<typeof prepareDiaryWrites>>[number]>();

export async function prepareJournalProposalTargets(c: PoolClient, ctx: OpContext, inputs: JournalRequest[]) {
  if (!inputs.length) return;
  const writes = await prepareDiaryWrites(c, ctx, inputs, false);
  for (const [index, input] of inputs.entries()) preparedDiaryWrites.set(input, writes[index]!);
}

async function prepareDiaryWrite(c: PoolClient, ctx: OpContext, input: JournalRequest) {
  return preparedDiaryWrites.get(input) ?? (await prepareDiaryWrites(c, ctx, [input], true))[0]!;
}

export async function findJournalWriteDestination(c: PoolClient, ctx: OpContext, input: JournalRequest) {
  const prepared = await prepareDiaryWrite(c, ctx, input);
  preparedDiaryWrites.set(input, prepared);
  const { space, collection, locked } = prepared.target;
  const ancestors = [];
  const byId = new Map(locked.map((node) => [node.id, node]));
  const seen = new Set<string>();
  let currentId = collection?.row.id;
  while (currentId && !seen.has(currentId)) {
    const node = byId.get(currentId);
    if (!node || node.deleted_at || node.space_id !== space.id) break;
    ancestors.push(node);
    seen.add(currentId);
    currentId = node.parent_id ?? undefined;
  }
  return { space, parentId: collection?.row.id ?? null, ancestors, sensitiveFields: prepared.content?.sensitiveFields ?? [] };
}

const diaryOutput = z.object({
  node: z.custom<NodeView>().nullable(), created: z.boolean(), prevDate: dateSchema.nullable(), nextDate: dateSchema.nullable(),
});

export const journalGetOrCreate = defineOp({
  name: "journal.getOrCreate",
  title: "查找或创建日记",
  description: "按公历日期查找日记记录，缺失时可创建。Agent 必须显式提供 collectionId 或 spaceId。",
  input: getOrCreateInput,
  output: diaryOutput,
  relation: "viewer",
  target: (input, ctx) => {
    if (input.createCollection && (!ctx.proposalId || input.collectionId || !input.spaceId || !input.createIfMissing)) {
      throw new AppError("bad_request", "只能在审批重放时固定新建日记数据库");
    }
    if (ctx.principal.kind !== "human" && !input.collectionId && !input.spaceId) {
      throw new AppError("bad_request", "Agent 调用 journal.getOrCreate 必须显式指定 collectionId 或 spaceId");
    }
    return input.collectionId ? nodeTarget(input.collectionId) : input.spaceId ? spaceTarget(input.spaceId) : workspaceTarget(ctx);
  },
  baseRisk: 1,
  reversible: true,
  mcp: true,
  requiresAudit: (result) => result.created,
  async readBeforeProposal(input, ctx, c) {
    const { existing, scope } = await prepareDiaryWrite(c, ctx, input);
    preparedDiaryWrites.delete(input);
    if (existing) return { node: existing, created: false, ...await diaryNeighbors(c, scope) };
    return undefined;
  },
  async execute(input, ctx, c) {
    if (!input.createIfMissing) {
      const { collection } = await resolveJournalTarget(c, ctx, input, await readPrefs(c, ctx));
      const scope = collection ? diaryScope(ctx, collection, input.date) : null;
      return { node: scope ? await findDiary(c, scope) : null, created: false, ...await diaryNeighbors(c, scope) };
    }
    const { prefs, target, autoBind, scope, existing, content } = await prepareDiaryWrite(c, ctx, input);
    preparedDiaryWrites.delete(input);
    if (!content) return { node: existing, created: false, ...await diaryNeighbors(c, scope) };

    const collection = target.collection ?? (await createJournalDb(c, ctx, target.space)).collection;
    for (const fieldId of journalDateFieldIds(collection.row, collection.fields, collection.dateField.id)) {
      await assertUniqueJournalDate(c, collection.row, fieldId, content.props[fieldId]);
    }
    const node = await insertCollectionRecord(c, ctx, collection.row, collection.fields, input.date, content.props,
      content.markdown, content.templateId, "journal.getOrCreate");
    if (ctx.proposalId && input.createCollection && !target.collection) {
      const collections = replayCollections.get(ctx) ?? new Map<string, string>();
      collections.set(target.space.id, collection.row.id);
      replayCollections.set(ctx, collections);
    }
    if (autoBind && !target.collection) {
      await savePrefs(c, ctx, prefs, withJournalCollection(prefs, collection), "journal.updateConfig");
    }
    return { node: toNodeView(node), created: true, ...await diaryNeighbors(c, scope ?? diaryScope(ctx, collection, input.date)) };
  },
});

const rangeInput = destinationInput.extend({
  from: dateSchema,
  to: dateSchema,
  includeExcerpt: z.boolean().default(false),
  limit: z.number().int().min(1).max(400).default(200),
}).refine(({ from, to }) => from <= to && (Date.parse(to) - Date.parse(from)) / 86_400_000 <= 400,
  "日期范围须按升序提供且跨度不得超过 400 天");
const rangeItem = z.object({
  id, spaceId: id, spaceName: z.string(), parentId: nullableId, title: z.string(), journalDate: dateSchema,
  tags: z.array(z.string()), reviewState: z.string(), updatedAt: z.string(), createdAt: z.string(), excerpt: z.string().optional(),
  nodeType: z.enum(["record", "doc"]), collectionId: nullableId, collectionTitle: z.string().nullable(), isLegacy: z.boolean(),
});

export const journalListRange = defineOp({
  name: "journal.listRange",
  title: "按日期范围列出日记",
  description: "查询最多 400 天内可查看的日记记录和旧版日记，可选数据库、空间和受块级权限过滤的正文摘要。",
  input: rangeInput,
  output: z.object({ items: z.array(rangeItem) }),
  relation: "viewer",
  target: (input, ctx) => input.collectionId ? nodeTarget(input.collectionId) : input.spaceId ? spaceTarget(input.spaceId) : workspaceTarget(ctx),
  baseRisk: 0,
  readOnly: true,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const prefs = await readPrefs(c, ctx);
    const collections = input.collectionId ? [await explicitJournalCollection(c, ctx, input.collectionId, input.spaceId, prefs)]
      : (await findCollections(c, ctx, prefs.journalCollectionId, input.spaceId ?? null, true)).flatMap((row) => {
        const collection = journalCollection(row, row.id === prefs.journalCollectionId ? prefs.journalDateFieldId : null);
        return collection ? [collection] : [];
      });
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const { rows } = await c.query<Pick<NodeRow, "id" | "space_id" | "parent_id" | "title" | "review_state" | "created_at" | "updated_at">
      & { type: "record" | "doc"; space_name: string; journal_date: string; tags: string[]; doc?: unknown;
        collection_id: string | null; collection_title: string | null }>(
      `with journal_collections as (
         select * from unnest($6::text[], $7::text[], $8::text[]) as j(id, date_field, title)
       ), candidates as not materialized (
         select n.*, ${journalRecordDateSql("j.date_field")} as journal_date, j.id as collection_id, j.title as collection_title
           from journal_collections j join nodes n on n.parent_id = j.id
          where n.workspace_id = $1 and ${recordNode} and n.props ? j.date_field
         union all
         select n.*, ${legacyDate} as journal_date, null, null from nodes n
          where n.workspace_id = $1 and $9::boolean and ${legacyNode}
       )
       select n.id, n.type, n.space_id, s.name as space_name, n.parent_id, n.title, n.journal_date,
              n.collection_id, n.collection_title,
              ${nodeTags.tags} as tags, n.review_state, n.created_at, n.updated_at${input.includeExcerpt ? ", n.doc" : ""}
         from candidates n join spaces s on s.id = n.space_id and s.workspace_id = n.workspace_id
        where ${activeSpaceSql("s")} and n.journal_date between $2 and $3 and ($4::text is null or n.space_id = $4)
          and ${validStoredDate("n.journal_date")} and ${allSubjectsViewNodeSql(subjectParams(subjects, 10), "n")}
        order by n.journal_date, n.created_at, n.id limit $5`,
      [ctx.principal.workspace_id, input.from, input.to, input.spaceId ?? null, input.limit,
        collections.map(({ row }) => row.id), collections.map(({ dateField }) => dateField.id),
        collections.map(({ row }) => row.title), !input.collectionId, ...subjects],
    );
    const denied = input.includeExcerpt
      ? await loadBulkDenyReadByNode(c, ctx.principal, rows.map((row) => row.id), ctx.actByPrincipal) : null;
    return { items: rows.map((row) => {
      const hidden = denied?.get(row.id);
      const doc = isBlockTree(row.doc) ? (hidden?.size ? redactBlockTree(row.doc, hidden) : row.doc) : null;
      return {
        id: row.id, spaceId: row.space_id, spaceName: row.space_name, parentId: row.parent_id, title: row.title,
        journalDate: row.journal_date, tags: row.tags, reviewState: row.review_state,
        nodeType: row.type, collectionId: row.collection_id, collectionTitle: row.collection_title, isLegacy: row.type === "doc",
        updatedAt: row.updated_at.toISOString(), createdAt: row.created_at.toISOString(),
        ...(input.includeExcerpt ? { excerpt: doc ? treeText(doc).replace(/\s+/gu, " ").trim().slice(0, 200) : "" } : {}),
      };
    }) };
  },
});

const journalFolder = "(n.props->>'journalFolder')";
const folderKinds = ["month", "year", "root"] as const;
type LegacyJournalRow = Pick<NodeRow, "id" | "space_id" | "parent_id" | "title" | "props" | "doc">
  & { journal_date: string | null; folder: typeof folderKinds[number] | null; effective_tags: string[];
    tags: string[]; sensitivity: Sensitivity | null; default_sensitivity: Sensitivity };

async function listLegacyJournals(c: PoolClient, ctx: OpContext, spaceId: string | undefined): Promise<Array<{ id: string }>>;
async function listLegacyJournals(c: PoolClient, ctx: OpContext, spaceId: string | undefined, lockedIds: string[]): Promise<LegacyJournalRow[]>;
async function listLegacyJournals(c: PoolClient, ctx: OpContext, spaceId: string | undefined, lockedIds?: string[]) {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const params = subjectParams(subjects, 5);
  const { rows } = await c.query<LegacyJournalRow>(
    `select n.id${lockedIds ? `, n.space_id, n.parent_id, n.title, n.props, n.doc,
            merge_distinct_tags(n.tags, s.default_tags) as effective_tags, n.tags, n.sensitivity, s.default_sensitivity,
            case when ${validStoredDate(legacyDate)} then ${legacyDate} end as journal_date, ${journalFolder} as folder` : ""}
       from nodes n join spaces s on s.id = n.space_id and s.workspace_id = n.workspace_id
      where n.workspace_id = $1 and n.type = 'doc' and n.deleted_at is null and ${activeSpaceSql("s")}
        and ($2::text is null or n.space_id = $2) and ($4::text[] is null or n.id = any($4::text[]))
        and ((n.props ? 'journalDate' and ${validStoredDate(legacyDate)}) or ${journalFolder} = any($3::text[]))
        and ${allSubjectsViewNodeSql(params, "n")} and ${allSubjectsEditNodeSql(params, "n")}
      order by n.id ${lockedIds ? "for share of s" : ""}`,
    [ctx.principal.workspace_id, spaceId ?? null, folderKinds, lockedIds ?? null, ...subjects],
  );
  return rows;
}

async function hasLiveChildren(c: PoolClient, nodeId: string) {
  return !!(await c.query("select 1 from nodes where parent_id = $1 and deleted_at is null limit 1", [nodeId])).rowCount;
}

async function occupiedJournalDates(c: PoolClient, collectionId: string, fieldId: string) {
  const { rows } = await c.query<{ date: string }>(
    `select ${journalRecordDateSql("$2::text")} as date from nodes n
      where n.parent_id = $1 and ${recordNode} and n.props ? $2`,
    [collectionId, fieldId],
  );
  return new Set(rows.map(({ date }) => date));
}

function isEmptyFolder(doc: unknown) {
  if (doc === null) return true;
  // Media and other non-text blocks can carry content even when text extraction is empty.
  return isBlockTree(doc) && !extractBlockTreePlainText(doc).trim()
    && Object.values(doc.blocks).every((block) => block.type === "paragraph"
      && block.content.every((inline) => inline.type === "text"));
}

async function validLegacyRelations(c: PoolClient, workspaceId: string, fields: CollectionField[], props: Record<string, unknown>) {
  const expected = fields.filter(({ type }) => type === "relation").flatMap(({ id, relationTarget }) =>
    extractRelationIds(props[id]).map((recordId) => ({ recordId, relationTarget })));
  if (!expected.length) return true;
  const { rows } = await c.query<Pick<NodeRow, "id" | "parent_id">>(
    `select id, parent_id from nodes where workspace_id = $1 and id = any($2::text[])
       and type = 'record' and deleted_at is null`, [workspaceId, expected.map(({ recordId }) => recordId)],
  );
  const parents = new Map(rows.map(({ id, parent_id }) => [id, parent_id]));
  return expected.every(({ recordId, relationTarget }) => parents.has(recordId) &&
    (!relationTarget || parents.get(recordId) === relationTarget));
}

export const journalMigrateLegacy = defineOp({
  name: "journal.migrateLegacy",
  title: "迁移旧版日记",
  description: "将可编辑的旧版日记原地迁入日记数据库，并回收已清空的旧归档目录。",
  input: destinationInput,
  output: z.object({ config: configOutput, migrated: z.number().int(), skipped: z.number().int(), cleanedFolders: z.number().int() }),
  relation: "viewer",
  target: (input, ctx) => {
    assertOwnPrefs(ctx);
    if (ctx.proposalId) throw new AppError("forbidden", "旧版日记迁移只能由人类直接执行");
    return input.collectionId ? nodeTarget(input.collectionId) : input.spaceId ? spaceTarget(input.spaceId) : workspaceTarget(ctx);
  },
  baseRisk: 2,
  reversible: false,
  mcp: false,
  humanOnly: true,
  async execute(input, ctx, c) {
    await lockPrefs(c, ctx);
    const before = await readPrefs(c, ctx);
    const destination = input.collectionId ? { collectionId: input.collectionId } : input;
    const { target, sources } = await withJournalTargetRetry(c, async () => {
      const destinationTarget = await resolveJournalTarget(c, ctx, destination, before);
      const candidates = await listLegacyJournals(c, ctx, input.spaceId);
      const ids = candidates.map(({ id }) => id);
      const pinned = await pinJournalTargets(c, ctx, [destinationTarget], ids);
      if (!pinned) return null;
      const target = pinned[0]!;
      await assertJournalEditor(c, ctx, target);
      return { target, sources: await listLegacyJournals(c, ctx, input.spaceId, ids) };
    });
    const created = target.collection ? null : await prepareJournalDb(c, ctx, target.space);
    const collection = target.collection ?? created!.collection;
    const datesByField = new Map<string, Set<string>>();
    for (const fieldId of journalDateFieldIds(collection.row, collection.fields, collection.dateField.id)) {
      datesByField.set(fieldId, await occupiedJournalDates(c, collection.row.id, fieldId));
    }
    const workspaceId = ctx.principal.workspace_id;
    const targetPublic = await isNodeOrSpacePubliclyShared(c, workspaceId, collection.row.id, collection.row.space_id);
    const converted: Array<{ source: LegacyJournalRow; date: string }> = [];
    const cleaned: string[] = [];
    let skipped = 0;
    for (const source of sources) {
      const date = source.journal_date;
      if (!date) continue;
      if (datesByField.get(collection.dateField.id)?.has(date) || await hasLiveChildren(c, source.id)) {
        skipped++;
        continue;
      }
      if (targetPublic && !await isNodeOrSpacePubliclyShared(c, workspaceId, source.id, source.space_id, true)) {
        skipped++;
        continue;
      }
      const crossesSpaces = source.space_id !== collection.row.space_id;
      if (crossesSpaces) {
        await assertNodeTags(c, ctx, [source.id]);
        await assertNodeTags(c, ctx, [source.id], collection.row.space_id);
        await assertTags(c, ctx.principal, ctx.actByPrincipal, [...source.effective_tags, ...target.space.default_tags]);
      }
      const values = Object.fromEntries(collection.fields.filter(({ id, type }) =>
        !isReadOnlyFieldType(type) && !["journalDate", "journalFolder", "journalPeriod"].includes(id) && Object.hasOwn(source.props, id))
        .map(({ id }) => [id, source.props[id]]));
      if (collection.primary) values[collection.primary.id] = source.title;
      values[collection.dateField.id] = date;
      let normalized: Record<string, unknown>;
      try {
        normalized = normalizeRecordProps(collection.fields, values);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== "bad_request") throw error;
        skipped++;
        continue;
      }
      const writtenDates = [...datesByField].flatMap(([fieldId, occupied]) => {
        const day = journalRecordDay(normalized[fieldId]);
        return day === null ? [] : [{ day, occupied }];
      });
      if (writtenDates.some(({ day, occupied }) => occupied.has(day)) ||
        !await validLegacyRelations(c, workspaceId, collection.fields, normalized)) {
        skipped++;
        continue;
      }
      const pageProps = Object.fromEntries(journalPageProps.filter((key) => Object.hasOwn(source.props, key))
        .map((key) => [key, source.props[key]]));
      const props = syncTagProps({ ...pageProps, ...normalized }, crossesSpaces ? source.effective_tags : source.tags);
      const rank = SensitivitySchema.options;
      const sensitivity = crossesSpaces && (!source.sensitivity || rank.indexOf(source.default_sensitivity) > rank.indexOf(source.sensitivity))
        ? source.default_sensitivity : source.sensitivity;
      const syncRelations = collection.fields.some(({ type }) => type === "relation");
      if (syncRelations) await c.query("savepoint journal_legacy_record");
      try {
        const sortKey = await nextRecordSortKey(c, collection.row.id);
        await c.query(
          `update nodes set type = 'record', space_id = $2, parent_id = $3, sort_key = $4, props = $5::jsonb,
             plain_text = $6, revision = revision + 1, updated_by = $7, updated_at = now(), sensitivity = $8
            where id = $1`,
          [source.id, collection.row.space_id, collection.row.id, sortKey, JSON.stringify(props),
            buildNodePlainText(source.doc, props), ctx.principal.id, sensitivity],
        );
        await syncRecordRelationEdges(c, workspaceId, source.id, collection.fields, props, ctx.principal.id);
        await syncBidirectionalRelations(c, ctx, source.id, collection.row.id, collection.fields, {}, props);
      } catch (error) {
        if (!syncRelations || !(error instanceof AppError) || (error.code !== "bad_request" && error.code !== "conflict")) throw error;
        await c.query("rollback to savepoint journal_legacy_record");
        await c.query("release savepoint journal_legacy_record");
        skipped++;
        continue;
      }
      if (syncRelations) await c.query("release savepoint journal_legacy_record");
      for (const { day, occupied } of writtenDates) occupied.add(day);
      converted.push({ source, date });
    }
    for (const kind of folderKinds) {
      for (const folder of sources) {
        if (folder.folder !== kind || folder.journal_date || !isEmptyFolder(folder.doc) || await hasLiveChildren(c, folder.id)) continue;
        await c.query("update nodes set deleted_at = now(), updated_by = $2, updated_at = now(), revision = revision + 1 where id = $1",
          [folder.id, ctx.principal.id]);
        cleaned.push(folder.id);
      }
    }

    await created?.audit();
    const next = withJournalCollection(before, collection);
    if (!before.journalCollectionBound || before.journalCollectionId !== next.journalCollectionId || before.journalSpaceId !== next.journalSpaceId ||
      before.journalDateFieldId !== next.journalDateFieldId) {
      await savePrefs(c, ctx, before, next, "journal.migrateLegacy");
    }
    for (const { source, date } of converted) {
      await recordChange(c, ctx, { op: "journal.migrateLegacy", nodeId: source.id, riskClass: 2,
        payload: { date, collectionId: collection.row.id, fromSpaceId: source.space_id, fromParentId: source.parent_id }, inverse: null });
      ctx.externalMetaUpdates?.push({ nodeId: source.id, editorId: ctx.principal.id });
    }
    for (const nodeId of cleaned) {
      await recordChange(c, ctx, { op: "node.delete", nodeId, riskClass: 2,
        payload: { nodeId, deletedIds: [nodeId], reason: "journal.migrateLegacy" }, inverse: { kind: "node.restore", nodeIds: [nodeId] } });
    }
    await projectDocumentDeletions(c, ctx, cleaned, false);
    const counts = { migrated: converted.length, skipped, cleanedFolders: cleaned.length };
    await recordChange(c, ctx, { op: "journal.migrateLegacy", nodeId: collection.row.id, riskClass: 2,
      payload: { collectionId: collection.row.id, ...counts }, inverse: null });
    return { config: await configView(c, ctx, next), ...counts };
  },
});
