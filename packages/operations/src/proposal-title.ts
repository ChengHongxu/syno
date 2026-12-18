/**
 * 提案标题：让审阅人在收件箱里一眼看出「谁要对什么做什么」。
 *
 * op.title（如「删除节点」）只说了动作，没说对象——M3 验收要求人类 30 秒内看懂提案，
 * 所以创建提案时把目标的名字、去向、影响面拼进标题。
 * 查不到对象（已删除、ID 不存在）时退回 op.title，不能因为起标题失败而挡住提案。
 */
import type { PoolClient } from "pg";
import type { AnyOp } from "./types.js";

const MAX_NAME = 40;

/** 名字截断并加书名号；空标题显示为「无标题」 */
export function quoteName(raw: string | null | undefined): string {
  const name = (raw ?? "").trim() || "无标题";
  const chars = [...name];
  return `「${chars.length > MAX_NAME ? chars.slice(0, MAX_NAME).join("") + "…" : name}」`;
}

export async function nodeTitle(c: PoolClient, id: string): Promise<string | null> {
  const r = await c.query<{ title: string }>("select title from nodes where id = $1", [id]);
  return r.rows[0] ? quoteName(r.rows[0].title) : null;
}

export async function spaceName(c: PoolClient, id: string): Promise<string | null> {
  const r = await c.query<{ name: string }>("select name from spaces where id = $1", [id]);
  return r.rows[0] ? quoteName(r.rows[0].name) : null;
}

async function principalName(c: PoolClient, subject: string): Promise<string | null> {
  const id = subject.replace(/^principal:/, "");
  const r = await c.query<{ display_name: string }>("select display_name from principals where id = $1", [id]);
  return r.rows[0] ? r.rows[0].display_name : null;
}

async function objectName(c: PoolClient, object: string): Promise<string | null> {
  const [type, id] = object.split(":");
  if (!id) return null;
  if (type === "node") return nodeTitle(c, id);
  if (type === "space") return spaceName(c, id);
  return null;
}

/** 永久删除包含已移入回收站的子孙节点。 */
export async function descendantCount(c: PoolClient, id: string, includeDeleted = false): Promise<number> {
  const r = await c.query<{ n: number }>(
    `with recursive d as (
       select id from nodes where parent_id = $1 and ($2::boolean or deleted_at is null)
       union all
       select n.id from nodes n join d on n.parent_id = d.id where ($2::boolean or n.deleted_at is null)
     ) select count(*)::int as n from d`,
    [id, includeDeleted],
  );
  return r.rows[0]?.n ?? 0;
}

const RELATION_LABEL: Record<string, string> = {
  viewer: "查看",
  commenter: "评论",
  approver: "审批",
  editor: "编辑",
  publisher: "发布",
  owner: "所有者",
};

type Input = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

async function describe(op: AnyOp, input: Input, c: PoolClient): Promise<string | null> {
  const nodeId = str(input.nodeId);
  switch (op.name) {
    case "node.delete": {
      if (!nodeId) return null;
      const name = await nodeTitle(c, nodeId);
      if (!name) return null;
      const permanent = input.permanent === true;
      const n = await descendantCount(c, nodeId, permanent);
      const target = n > 0 ? `${name}（连同 ${n} 个子页面）` : name;
      return permanent ? `永久删除${target}（不可恢复）` : `删除${target}`;
    }
    case "node.purge": {
      if (!nodeId) return null;
      const name = await nodeTitle(c, nodeId);
      return name ? `彻底删除${name}` : null;
    }
    case "node.emptyTrash": {
      const spaceId = str(input.spaceId);
      const query = str(input.query)?.trim();
      const space = spaceId ? await spaceName(c, spaceId) : null;
      if (space && query) return `清空${space}回收站（筛选：${quoteName(query)}）`;
      if (space) return `清空${space}回收站`;
      if (query) return `清空回收站（筛选：${quoteName(query)}）`;
      return "清空回收站";
    }
    case "node.move": {
      if (!nodeId) return null;
      const name = await nodeTitle(c, nodeId);
      if (!name) return null;
      const parentId = str(input.parentId);
      const spaceId = str(input.spaceId);
      const dest = parentId
        ? await nodeTitle(c, parentId)
        : spaceId
          ? await spaceName(c, spaceId)
          : input.parentId === null
            ? "空间根目录"
            : null;
      return dest ? `移动${name}到${dest}` : `移动${name}`;
    }
    case "node.setBlocks": {
      if (!nodeId) return null;
      const name = await nodeTitle(c, nodeId);
      return name ? `替换${name}的正文` : null;
    }
    case "node.patchBlocks": {
      if (!nodeId) return null;
      const name = await nodeTitle(c, nodeId);
      const n = Array.isArray(input.patches) ? input.patches.length : 0;
      return name ? `修改${name}的 ${n} 处内容` : null;
    }
    case "node.restoreRevision": {
      if (!nodeId) return null;
      const name = await nodeTitle(c, nodeId);
      return name ? `恢复${name}的历史版本` : null;
    }
    case "space.create": {
      const name = str(input.name);
      return name ? `新建空间${quoteName(name)}` : null;
    }
    case "grant.create":
    case "grant.revoke": {
      const subject = str(input.subject);
      const object = str(input.object);
      const relation = str(input.relation);
      if (!subject || !object || !relation) return null;
      const who = (await principalName(c, subject)) ?? "某主体";
      const what = (await objectName(c, object)) ?? "该对象";
      const role = RELATION_LABEL[relation] ?? relation;
      return op.name === "grant.create"
        ? `授予 ${who} 对${what}的${role}权限`
        : `撤销 ${who} 对${what}的${role}权限`;
    }
    case "journal.getOrCreate": {
      const date = str(input.date);
      if (!date) return null;
      const collectionId = str(input.collectionId);
      const spaceId = str(input.spaceId);
      const destination = collectionId ? await nodeTitle(c, collectionId) : spaceId ? await spaceName(c, spaceId) : null;
      if (input.createCollection === true && destination) return `在${destination}新建日记数据库并创建 ${date} 的日记`;
      return destination ? `在${destination}创建 ${date} 的日记` : `创建 ${date} 的日记`;
    }
    case "node.create": {
      const title = str(input.title);
      const kind = input.type === "collection" ? "集合" : "页面";
      return title ? `新建${kind}${quoteName(title)}` : `新建${kind}`;
    }
    case "node.updateTitle": {
      if (!nodeId) return null;
      const oldName = await nodeTitle(c, nodeId);
      const next = str(input.title);
      if (!oldName) return null;
      return next !== null ? `重命名${oldName}为${quoteName(next)}` : `重命名${oldName}`;
    }
    case "record.create": {
      const colId = str(input.collectionId);
      if (!colId) return null;
      const col = await nodeTitle(c, colId);
      return col ? `在${col}中新建记录` : null;
    }
    case "record.update": {
      const recId = str(input.recordId);
      if (!recId) return null;
      const rec = await nodeTitle(c, recId);
      return rec ? `修改记录${rec}` : null;
    }
    case "collection.updateSchema": {
      const colId = str(input.collectionId);
      if (!colId) return null;
      const col = await nodeTitle(c, colId);
      return col ? `修改集合${col}的字段定义` : null;
    }
    case "file.delete": {
      const fileId = str(input.fileId);
      if (!fileId) return null;
      const r = await c.query<{ name: string }>("select name from files where id = $1", [fileId]);
      return r.rows[0] ? `删除文件${quoteName(r.rows[0].name)}` : null;
    }
    default: {
      // 其余 op：动作 + 目标节点名（若有）
      if (!nodeId) return null;
      const name = await nodeTitle(c, nodeId);
      return name ? `${op.title}：${name}` : null;
    }
  }
}

/**
 * 查询出错不在这里吞：同一事务里 SQL 失败后事务已 aborted，吞掉也写不进提案。
 */
export async function proposalTitle(op: AnyOp, input: unknown, c: PoolClient): Promise<string> {
  return (await describe(op, (input ?? {}) as Input, c)) ?? op.title;
}
