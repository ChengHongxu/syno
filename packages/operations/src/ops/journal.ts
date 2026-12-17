import { isBlockTree, treeText } from "@syno/blocks";
import type { NodeMetaRow, NodeRow, Sensitivity, UserDailyPrefsRow } from "@syno/db";
import { markdownToInput } from "@syno/editor";
import { AppError } from "@syno/shared";
import type { PoolClient } from "pg";
import { z } from "zod";
import { recordChange } from "../audit.js";
import { loadBulkDenyReadByNode, redactBlockTree } from "../block-acl.js";
import {
  accessSubjects,
  allSubjectsViewNodeSql,
  allSubjectsViewSpaceSql,
  assertDelegatedAccess,
  assertTags,
  effectiveNodeTagsSql,
  normalizeTags,
  spaceItemAclSql,
  subjectParams,
  visibleSpaceSql,
} from "../policy.js";
import { loadEffectiveTrustLevel } from "../trust.js";
import { defineOp, type OpContext } from "../types.js";
import { CollectionSchemaSchema, isValidCalendarDate, SavedViewSpecSchema } from "./collections.js";
import { createNode, loadNode, NODE_META_COLS, toNodeView, type NodeView } from "./nodes.js";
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
  journalParentId: nullableId,
  journalTemplateId: nullableId,
  journalTag: z.string(),
  taskCollectionId: nullableId,
  taskStatusFieldId: nullableId,
  taskDueDateFieldId: nullableId,
  calendarShowLunar: z.boolean(),
  calendarShowWeekNumbers: z.boolean(),
});
const configOutput = configInput.extend({
  taskCollectionSpaceId: nullableId,
  taskCollectionTitle: z.string().nullable(),
});
export type JournalConfigView = z.output<typeof configOutput>;
type Prefs = z.output<typeof configInput>;

const defaultPrefs: Prefs = {
  journalSpaceId: null,
  journalParentId: null,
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
    journalParentId: row.journal_parent_id,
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
    `insert into user_daily_prefs (principal_id, workspace_id, journal_space_id, journal_parent_id,
       journal_template_id, journal_tag, task_collection_id, task_status_field_id, task_due_date_field_id,
       calendar_show_lunar, calendar_show_week_numbers)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     on conflict (principal_id) do update set
       journal_space_id = excluded.journal_space_id, journal_parent_id = excluded.journal_parent_id,
       journal_template_id = excluded.journal_template_id, journal_tag = excluded.journal_tag,
       task_collection_id = excluded.task_collection_id, task_status_field_id = excluded.task_status_field_id,
       task_due_date_field_id = excluded.task_due_date_field_id, calendar_show_lunar = excluded.calendar_show_lunar,
       calendar_show_week_numbers = excluded.calendar_show_week_numbers, updated_at = now()`,
    [ctx.principal.id, ctx.principal.workspace_id, next.journalSpaceId, next.journalParentId,
      next.journalTemplateId, next.journalTag, next.taskCollectionId, next.taskStatusFieldId,
      next.taskDueDateFieldId, next.calendarShowLunar, next.calendarShowWeekNumbers],
  );
  await recordChange(c, ctx, {
    op,
    nodeId: null,
    riskClass: 1,
    payload: { fields: (Object.keys(next) as Array<keyof Prefs>).filter((key) => before[key] !== next[key]) },
    inverse: { kind: "journal.updateConfig", ...before },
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

async function findConfigNode(c: PoolClient, ctx: OpContext, nodeId: string | null, type: "doc" | "collection") {
  if (!nodeId) return null;
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const { rows: [row] } = await c.query<NodeMetaRow & { effective_tags: string[]; effective_sensitivity: Sensitivity }>(
    `select ${NODE_META_COLS}
       from nodes n join spaces s on s.id = n.space_id and s.workspace_id = n.workspace_id
      where n.workspace_id = $1 and n.id = $2 and n.type = $3 and n.deleted_at is null and ${activeSpaceSql("s")}
        and ${allSubjectsViewNodeSql(subjectParams(subjects, 4), "n")}`,
    [ctx.principal.workspace_id, nodeId, type, ...subjects],
  );
  return row ?? null;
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
  const parent = await findConfigNode(c, ctx, prefs.journalParentId, "doc");
  const template = await findTemplate(c, ctx, prefs.journalTemplateId);
  const collection = await findConfigNode(c, ctx, prefs.taskCollectionId, "collection");
  const schema = CollectionSchemaSchema.safeParse(collection?.props.schema);
  const fields = schema.success ? schema.data.fields : [];
  const status = fields.find((f) => f.id === prefs.taskStatusFieldId && (f.type === "status" || f.type === "select"))
    ?? fields.find((f) => f.type === "status") ?? fields.find((f) => f.type === "select");
  const due = fields.find((f) => f.id === prefs.taskDueDateFieldId && f.type === "date")
    ?? fields.find((f) => f.type === "date");
  return {
    ...prefs,
    journalSpaceId: space?.id ?? null,
    journalParentId: parent && (!prefs.journalSpaceId || parent.space_id === space?.id) ? parent.id : null,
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
    const prefs = configInput.parse({ ...before, ...input });
    if (input.journalSpaceId && !await findSpace(c, ctx, input.journalSpaceId, "viewer")) {
      throw new AppError("not_found", "日记空间不存在或不可查看");
    }
    if (input.journalParentId) {
      const parent = await findConfigNode(c, ctx, input.journalParentId, "doc");
      if (!parent) throw new AppError("not_found", "日记父页面不存在或不可查看");
      if (prefs.journalSpaceId && parent.space_id !== prefs.journalSpaceId) {
        throw new AppError("bad_request", "日记父页面不属于所选空间");
      }
      prefs.journalSpaceId = parent.space_id;
    } else if (input.journalSpaceId !== undefined && prefs.journalParentId) {
      const parent = await findConfigNode(c, ctx, prefs.journalParentId, "doc");
      if (!parent || parent.space_id !== prefs.journalSpaceId) prefs.journalParentId = null;
    }
    if (input.journalTemplateId && !await findTemplate(c, ctx, input.journalTemplateId)) {
      throw new AppError("not_found", "日记模板不存在或不可查看");
    }
    if (input.journalTag !== undefined) prefs.journalTag = normalizeTags([input.journalTag])[0] ?? "";
    if (input.taskCollectionId && !await findConfigNode(c, ctx, input.taskCollectionId, "collection")) {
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
  { id: "schedule", name: "日程", layout: "calendar", dateField: "due_date" },
]);

export const journalInitTaskBoard = defineOp({
  name: "journal.initTaskBoard",
  title: "初始化任务集合",
  description: "绑定现有集合，或创建包含状态、优先级和到期日等字段以及预设视图的任务集合。",
  input: z.object({ collectionId: id.optional(), spaceId: id.optional(), title: z.string().trim().min(1).max(500).optional() }),
  output: z.object({ config: configOutput, collection: z.custom<NodeView>(), created: z.boolean() }),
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
      const row = await findConfigNode(c, ctx, input.collectionId, "collection");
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

const getOrCreateInput = z.object({
  date: dateSchema,
  spaceId: id.optional(),
  parentId: id.optional(),
  templateId: id.optional(),
  createIfMissing: z.boolean().default(true),
});
export type JournalRequest = z.output<typeof getOrCreateInput>;

async function resolveJournalTarget(c: PoolClient, ctx: OpContext, input: JournalRequest, prefs: Prefs) {
  let parentId: string | null = null;
  let space: JournalSpace | null = null;
  if (input.parentId) {
    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "viewer", nodeTarget(input.parentId));
    const parent = await loadNode(c, input.parentId);
    if (parent.type !== "doc") throw new AppError("bad_request", "日记父节点必须是页面");
    if (input.spaceId && parent.space_id !== input.spaceId) throw new AppError("bad_request", "日记父页面不属于所选空间");
    parentId = parent.id;
    space = await findSpace(c, ctx, parent.space_id, null);
  } else if (input.spaceId) {
    space = await findSpace(c, ctx, input.spaceId, "viewer");
  } else if (prefs.journalSpaceId !== null || prefs.journalParentId !== null) {
    const parent = await findConfigNode(c, ctx, prefs.journalParentId, "doc");
    if (prefs.journalSpaceId) {
      space = await findSpace(c, ctx, prefs.journalSpaceId, "viewer");
    } else if (parent) {
      space = await findSpace(c, ctx, parent.space_id, null);
    }
    if (!space || (prefs.journalParentId && parent?.space_id !== space.id)) {
      throw new AppError("not_found", "已绑定的日记空间或父页面不可用，请在设置中重新选择");
    }
    parentId = parent?.id ?? null;
  } else {
    space = (await findSpace(c, ctx, null, "editor")) ?? (await findSpace(c, ctx, null, "viewer"));
  }
  if (!space) throw new AppError("not_found", "找不到可用的日记空间");
  return { space, parentId };
}

type JournalTarget = Awaited<ReturnType<typeof resolveJournalTarget>>;
const journalDate = "(n.props->>'journalDate')";
const hasJournalDate = "n.type = 'doc' and n.deleted_at is null and n.props ? 'journalDate'";
const validStoredDate = `${journalDate} ~ '${datePattern}' and pg_input_is_valid(${journalDate}, 'date')`;
const nodeTags = effectiveNodeTagsSql("n");

function diaryScope(ctx: OpContext, target: JournalTarget, date: string) {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  return {
    params: [ctx.principal.workspace_id, target.space.id, target.parentId, date, ...subjects],
    where: `n.workspace_id = $1 and n.space_id = $2 and ${hasJournalDate}
      and ($3::text is null or exists (select 1 from node_acl_ancestors(n.workspace_id, n.space_id, n.id, n.parent_id) a
        where a.id = $3 and a.depth > 0))
      and ${allSubjectsViewNodeSql(subjectParams(subjects, 5), "n")}`,
  };
}

async function findDiary(c: PoolClient, scope: ReturnType<typeof diaryScope>) {
  const { rows: [row] } = await c.query<NodeMetaRow & { effective_tags: string[]; effective_sensitivity: Sensitivity }>(
    `select ${NODE_META_COLS}
       from nodes n where ${scope.where} and ${journalDate} = $4
      order by n.created_at, n.id limit 1`,
    scope.params,
  );
  return row ? toNodeView(row) : null;
}

async function diaryNeighbors(c: PoolClient, scope: ReturnType<typeof diaryScope>) {
  const { rows: [row] } = await c.query<{ prev: string | null; next: string | null }>(
    `with visible_dates as not materialized (
       select ${journalDate} as date from nodes n where ${scope.where} and ${validStoredDate}
     ) select (select date from visible_dates where date < $4 order by date desc limit 1) as prev,
              (select date from visible_dates where date > $4 order by date asc limit 1) as next`,
    scope.params,
  );
  return { prevDate: row!.prev, nextDate: row!.next };
}

async function prepareJournalTarget(c: PoolClient, ctx: OpContext, input: JournalRequest) {
  const autoBind = ctx.principal.kind === "human" && !isDelegated(ctx) && !input.spaceId && !input.parentId && input.createIfMissing;
  if (autoBind) await lockPrefs(c, ctx);
  const prefs = await readPrefs(c, ctx);
  const target = await resolveJournalTarget(c, ctx, input, prefs);
  return { prefs, target, autoBind };
}

async function prepareDiary(c: PoolClient, ctx: OpContext, input: JournalRequest) {
  const prepared = await prepareJournalTarget(c, ctx, input);
  const scope = diaryScope(ctx, prepared.target, input.date);
  return { ...prepared, scope, existing: await findDiary(c, scope) };
}

async function diaryContent(c: PoolClient, ctx: OpContext, input: JournalRequest, prefs: Prefs, target: JournalTarget) {
  const { space, parentId } = target;
  await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor",
    parentId ? nodeTarget(parentId) : { ...spaceTarget(space.id), useResultingTags: true });
  const template = await findTemplate(c, ctx, input.templateId ?? prefs.journalTemplateId);
  if (input.templateId && !template) throw new AppError("not_found", "日记模板不存在或不可查看");
  const vars = resolveTemplateVariables(template?.variables, { date: input.date, author: ctx.principal.display_name,
    space: space.name, title: input.date, time: new Date().toISOString().slice(11, 16) });
  const props = template ? interpolatePropValue(template.default_props ?? {}, vars) as Record<string, unknown> : {};
  delete props.journalFolder;
  delete props.journalPeriod;
  props.journalDate = input.date;
  const tags = normalizeTags([...normalizeTags(props.tags), ...(prefs.journalTag ? [prefs.journalTag] : [])]);
  await assertTags(c, ctx.principal, ctx.actByPrincipal, [...tags, ...space.default_tags]);
  const markdown = template ? renderTemplateVariables(template.content_md, vars) : "";
  return { props, tags, markdown };
}

async function findFolder(c: PoolClient, ctx: OpContext, spaceId: string, parentId: string | null,
  kind: "root" | "year" | "month", period?: string) {
  const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
  const { rows: [existing] } = await c.query<{ id: string }>(
    `select n.id from nodes n where n.workspace_id = $1 and n.space_id = $2 and n.parent_id is not distinct from $3
      and n.type = 'doc' and n.deleted_at is null and n.props->>'journalFolder' = $4
      and ($5::text is null or n.props->>'journalPeriod' = $5) and ${allSubjectsViewNodeSql(subjectParams(subjects, 6), "n")}
      order by n.created_at, n.id limit 1 for share of n`,
    [ctx.principal.workspace_id, spaceId, parentId, kind, period ?? null, ...subjects],
  );
  return existing?.id;
}

async function walkArchive(c: PoolClient, ctx: OpContext, target: JournalTarget, date: string, createMissing: boolean) {
  const spaceId = target.space.id;
  let parentId = target.parentId;
  const folders = [
    { kind: "root", period: undefined }, { kind: "year", period: date.slice(0, 4) }, { kind: "month", period: date.slice(0, 7) },
  ] as const;
  for (const { kind, period } of folders.slice(parentId ? 1 : 0)) {
    const existing = await findFolder(c, ctx, spaceId, parentId, kind, period);
    if (existing) {
      parentId = existing;
      continue;
    }
    if (!createMissing) break;
    if (parentId) await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", nodeTarget(parentId));
    const { node } = await createNode({
      type: "doc", title: period ?? "日记", spaceId, parentId: parentId ?? undefined,
      props: { journalFolder: kind, ...(period ? { journalPeriod: period } : {}) },
    }, ctx, c);
    parentId = node.id;
  }
  return parentId;
}

async function lockJournalParent(c: PoolClient, target: JournalTarget) {
  if (!target.parentId) return;
  const parent = await loadNode(c, target.parentId, "share");
  if (parent.space_id !== target.space.id || parent.type !== "doc") {
    throw new AppError("conflict", "日记父页面已更改，请重试");
  }
}

/** Resolve and pin the same archive path the write will use, stopping at the first missing folder. */
export async function findJournalWriteDestination(c: PoolClient, ctx: OpContext, input: JournalRequest) {
  const { target } = await prepareJournalTarget(c, ctx, input);
  await lockJournalParent(c, target);
  const space = await findSpace(c, ctx, target.space.id, null, true);
  if (!space) throw new AppError("not_found", "找不到可用的日记空间");
  const parentId = await walkArchive(c, ctx, target, input.date, false);
  return { space, parentId };
}

const diaryOutput = z.object({
  node: z.custom<NodeView>().nullable(), created: z.boolean(), prevDate: dateSchema.nullable(), nextDate: dateSchema.nullable(),
});

export const journalGetOrCreate = defineOp({
  name: "journal.getOrCreate",
  title: "查找或创建日记",
  description: "按公历日期查找可见日记，缺失时可创建并按年月归档。Agent 必须显式提供 spaceId 或 parentId。",
  input: getOrCreateInput,
  output: diaryOutput,
  relation: "viewer",
  target: (input, ctx) => {
    if (ctx.principal.kind !== "human" && !input.spaceId && !input.parentId) {
      throw new AppError("bad_request", "Agent 调用 journal.getOrCreate 必须显式指定 spaceId 或 parentId");
    }
    return input.parentId ? nodeTarget(input.parentId) : input.spaceId ? spaceTarget(input.spaceId) : workspaceTarget(ctx);
  },
  baseRisk: 1,
  reversible: true,
  mcp: true,
  requiresAudit: (result) => result.created,
  async readBeforeProposal(input, ctx, c) {
    const { prefs, target, scope, existing } = await prepareDiary(c, ctx, input);
    if (existing) return { node: existing, created: false, ...await diaryNeighbors(c, scope) };
    await diaryContent(c, ctx, input, prefs, target);
    return undefined;
  },
  async execute(input, ctx, c) {
    const { prefs, target, autoBind, scope, existing } = await prepareDiary(c, ctx, input);
    if (existing || !input.createIfMissing) return { node: existing, created: false, ...await diaryNeighbors(c, scope) };

    // Approval replay already locks the parent for update, so both paths lock it before the space.
    await lockJournalParent(c, target);
    await c.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`journal:${ctx.principal.workspace_id}:${target.space.id}`]);
    const concurrent = await findDiary(c, scope);
    if (concurrent) return { node: concurrent, created: false, ...await diaryNeighbors(c, scope) };

    const { props, tags, markdown } = await diaryContent(c, ctx, input, prefs, target);
    const month = (await walkArchive(c, ctx, target, input.date, true))!;
    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, "editor", nodeTarget(month));
    const { node } = await createNode({ type: "doc", spaceId: target.space.id, parentId: month, title: input.date,
      props, tags, blocks: markdown.trim() ? markdownToInput(markdown) : [] }, ctx, c);
    if (autoBind && !prefs.journalSpaceId && !prefs.journalParentId) {
      await savePrefs(c, ctx, prefs, { ...prefs, journalSpaceId: target.space.id }, "journal.updateConfig");
    }
    return { node, created: true, ...await diaryNeighbors(c, scope) };
  },
});

const rangeInput = z.object({
  from: dateSchema,
  to: dateSchema,
  spaceId: id.optional(),
  includeExcerpt: z.boolean().default(false),
  limit: z.number().int().min(1).max(400).default(200),
}).refine(({ from, to }) => from <= to && (Date.parse(to) - Date.parse(from)) / 86_400_000 <= 400,
  "日期范围须按升序提供且跨度不得超过 400 天");
const rangeItem = z.object({
  id, spaceId: id, spaceName: z.string(), parentId: nullableId, title: z.string(), journalDate: dateSchema,
  tags: z.array(z.string()), reviewState: z.string(), updatedAt: z.string(), createdAt: z.string(), excerpt: z.string().optional(),
});

export const journalListRange = defineOp({
  name: "journal.listRange",
  title: "按日期范围列出日记",
  description: "查询最多 400 天内可查看的日记，可选空间和受块级权限过滤的正文摘要。",
  input: rangeInput,
  output: z.object({ items: z.array(rangeItem) }),
  relation: "viewer",
  target: (input, ctx) => input.spaceId ? spaceTarget(input.spaceId) : workspaceTarget(ctx),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const subjects = accessSubjects(ctx.principal, ctx.actByPrincipal);
    const { rows } = await c.query<Pick<NodeRow, "id" | "space_id" | "parent_id" | "title" | "review_state" | "created_at" | "updated_at">
      & { space_name: string; journal_date: string; tags: string[]; doc?: unknown }>(
      `select n.id, n.space_id, s.name as space_name, n.parent_id, n.title, ${journalDate} as journal_date,
              ${nodeTags.tags} as tags, n.review_state, n.created_at, n.updated_at${input.includeExcerpt ? ", n.doc" : ""}
         from nodes n join spaces s on s.id = n.space_id and s.workspace_id = n.workspace_id
        where n.workspace_id = $1 and ${hasJournalDate} and ${activeSpaceSql("s")}
          and ${journalDate} between $2 and $3 and ($4::text is null or n.space_id = $4)
          and ${validStoredDate} and ${allSubjectsViewNodeSql(subjectParams(subjects, 6), "n")}
        order by ${journalDate} asc, n.created_at asc, n.id asc limit $5`,
      [ctx.principal.workspace_id, input.from, input.to, input.spaceId ?? null, input.limit, ...subjects],
    );
    const denied = input.includeExcerpt
      ? await loadBulkDenyReadByNode(c, ctx.principal, rows.map((row) => row.id), ctx.actByPrincipal) : null;
    return { items: rows.map((row) => {
      const hidden = denied?.get(row.id);
      const doc = isBlockTree(row.doc) ? (hidden?.size ? redactBlockTree(row.doc, hidden) : row.doc) : null;
      return {
        id: row.id, spaceId: row.space_id, spaceName: row.space_name, parentId: row.parent_id, title: row.title,
        journalDate: row.journal_date, tags: row.tags, reviewState: row.review_state,
        updatedAt: row.updated_at.toISOString(), createdAt: row.created_at.toISOString(),
        ...(input.includeExcerpt ? { excerpt: doc ? treeText(doc).replace(/\s+/gu, " ").trim().slice(0, 200) : "" } : {}),
      };
    }) };
  },
});
