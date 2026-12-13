/**
 * 提案变更说明：把 change.payload 翻译成审阅人看得懂的逐条影响。
 *
 * 标题（proposal-title.ts）回答「要做什么」，这里回答「具体会怎样」：
 * 删除会连带哪些子页面、会让哪些引用失效；改正文增删改了哪几块、原文是什么。
 * 审阅人不该看 JSON 里的 nodeId 去猜。
 *
 * 只对待审提案计算——描述基于「此刻」的数据，提案执行后再算会失真（子页面已删、原文已改）。
 */
import type { PoolClient } from "pg";
import type { PrincipalRow } from "@syno/db";
import {
  diffTrees,
  isBlockTree,
  normalizeBlockProvenance,
  normalizeTree,
  preserveUnchangedBlockMetadata,
  EMPTY_TREE,
  type BlockProvenance,
  type BlockTree,
  type InputBlock,
} from "@syno/blocks";
import type { ChangeRow } from "@syno/db";
import { expandWithDescendants, loadBulkDenyReadByNode, redactBlockTree } from "./block-acl.js";
import { evaluateProposalChangesStaleness } from "./proposal-stale.js";
import { accessSubjects, allSubjectsViewNodeSql, subjectParams } from "./policy.js";
import { queryBacklinks } from "./links.js";
import { quoteName, nodeTitle, spaceName } from "./proposal-title.js";
import {
  CollectionSchemaSchema,
  formatDateFieldValue,
  hasOptionStyleDiff,
  isDateFieldValue,
  sameFieldValueShape,
} from "./ops/collections.js";

export type EffectKind = "add" | "remove" | "change" | "move" | "info" | "warn";

export interface ChangeEffect {
  kind: EffectKind;
  text: string;
}

/**
 * 单条变更内部可按条目勾选接受的子项（如 node.patchBlocks 的单条补丁、
 * record.update 的单个字段、collection.updateSchema 的单列增删改）。
 */
export interface SelectableItem {
  key: string;
  kind: EffectKind;
  text: string;
}

/** 文档内行内建议态所需的结构化块级变更定位与文本预览 */
export interface InlineBlockSuggestion {
  itemKey?: string;
  op: "insert" | "update" | "delete" | "move";
  blockId?: string;
  afterBlockId?: string | null;
  beforeText?: string;
  afterText?: string;
  blockType?: string;
  provenance?: { source?: string; tool?: string; rationale?: string };
}

export interface ChangeDescription {
  changeId: string;
  op: string;
  /** 目标对象名称（已带书名号，如「接口规范」），便于多变更提案区分卡片对象 */
  targetTitle?: string;
  /** 目标节点 ID（页面 / 集合 / 记录），便于审阅时直达原文档 */
  targetNodeId?: string;
  effects: ChangeEffect[];
  /** 当单条变更包含 >= 2 个可独立接受的子项时返回完整子项列表 */
  items?: SelectableItem[];
  /** 可选：用于编辑页行内建议态渲染的结构化块级建议 */
  blockSuggestions?: InlineBlockSuggestion[];
  /** 该条变更是否与目标节点当前版本存在并发冲突 */
  stale?: boolean;
  /** 存在并发冲突的块 ID 列表 */
  staleBlockIds?: string[];
}

const SNIPPET = 60;
/** 每类最多列几条，余下合并为「另有 N 处」 */
const MAX_LIST = 5;

const BLOCK_TYPE_LABEL: Record<string, string> = {
  paragraph: "段落",
  heading: "标题",
  blockquote: "引用",
  codeBlock: "代码块",
  horizontalRule: "分割线",
  toc: "目录",
  bulletList: "无序列表",
  orderedList: "有序列表",
  listItem: "列表项",
  taskList: "待办列表",
  taskItem: "待办项",
  callout: "提示块",
  toggle: "折叠块",
  columnList: "多栏布局",
  column: "分栏",
  mathBlock: "数学公式",
  bookmark: "网页书签",
  fileBlock: "文件附件",
  subpage: "子页面",
  inlineDatabase: "内联数据库",
  embedBlock: "同步嵌入",
  image: "图片",
  table: "表格",
  tableRow: "表格行",
  tableCell: "单元格",
  tableHeader: "表头单元格",
};

function typeLabel(t: string): string {
  return BLOCK_TYPE_LABEL[t] ?? t;
}

function snippet(raw: string): string {
  const t = raw.replace(/\s+/g, " ").trim();
  if (!t) return "（空块）";
  const chars = [...t];
  return chars.length > SNIPPET ? chars.slice(0, SNIPPET).join("") + "…" : t;
}

function ownText(b: { type: string; content: { text?: string }[]; props?: Record<string, unknown> }): string {
  const inline = b.content.map((n) => n.text ?? "").join("").trim();
  if (inline) return inline;
  if (b.type === "toggle" && typeof b.props?.summary === "string" && b.props.summary.trim()) {
    return b.props.summary.trim();
  }
  if (b.type === "horizontalRule") return "分割线";
  if (b.type === "toc") return "目录";
  if (b.type === "inlineDatabase") return "内联数据库";
  if (b.type === "mathBlock") {
    const latex = typeof b.props?.latex === "string" ? b.props.latex.trim() : "";
    return latex ? `公式：${latex}` : "数学公式";
  }
  if (b.type === "bookmark") {
    const title = typeof b.props?.title === "string" ? b.props.title.trim() : "";
    const url = typeof b.props?.url === "string" ? b.props.url.trim() : "";
    return title || url ? `书签：${title || url}` : "网页书签";
  }
  if (b.type === "fileBlock") {
    const name = typeof b.props?.name === "string" ? b.props.name.trim() : "";
    return name ? `附件：${name}` : "文件附件";
  }
  if (b.type === "subpage") {
    const title = typeof b.props?.title === "string" ? b.props.title.trim() : "";
    return title ? `子页面：${title}` : "子页面";
  }
  if (b.type === "image") {
    const alt = typeof b.props?.alt === "string" ? b.props.alt.trim() : "";
    return alt ? `图片：${alt}` : "图片";
  }
  return "";
}

function inputText(b: InputBlock): string {
  const inline = (b.text ?? (b.content ?? []).map((n) => n.text ?? "").join("")).trim();
  if (inline) return inline;
  const own = ownText({ type: b.type, content: b.content ?? [], props: b.props });
  if (own) return own;
  return (b.children ?? []).map(inputText).filter(Boolean).join(" ");
}

function inputSubtreeSize(b: InputBlock): number {
  return (b.children ?? []).reduce((n, c) => n + 1 + inputSubtreeSize(c), 0);
}

function names(list: string[]): string {
  const shown = list.slice(0, MAX_LIST).join("、");
  return list.length > MAX_LIST ? `${shown} 等 ${list.length} 个` : shown;
}

/** 列出前 MAX_LIST 条，超出部分合成一行 */
function capped(effects: ChangeEffect[], kind: EffectKind, label: string): ChangeEffect[] {
  if (effects.length <= MAX_LIST) return effects;
  return [...effects.slice(0, MAX_LIST), { kind, text: `另有 ${effects.length - MAX_LIST} 处${label}` }];
}

async function loadDocWithAcl(
  x: Ctx,
  nodeId: string,
): Promise<{ tree: BlockTree; rawDenyRead: Set<string>; denyExpanded: Set<string> }> {
  const r = await x.c.query<{ doc: unknown }>("select doc from nodes where id = $1", [nodeId]);
  const doc = r.rows[0]?.doc;
  if (!isBlockTree(doc)) {
    return { tree: EMPTY_TREE, rawDenyRead: new Set(), denyExpanded: new Set() };
  }
  if (!x.viewerPrincipal) {
    return { tree: doc, rawDenyRead: new Set(), denyExpanded: new Set() };
  }
  const denyRead = (await loadBulkDenyReadByNode(x.c, x.viewerPrincipal, [nodeId], x.actByPrincipal)).get(nodeId) ?? new Set<string>();
  if (denyRead.size === 0) {
    return { tree: doc, rawDenyRead: new Set(), denyExpanded: new Set() };
  }
  return {
    tree: redactBlockTree(doc, denyRead),
    rawDenyRead: denyRead,
    denyExpanded: expandWithDescendants(doc, denyRead),
  };
}

async function loadDoc(x: Ctx, nodeId: string): Promise<BlockTree> {
  return (await loadDocWithAcl(x, nodeId)).tree;
}

function subtreeSize(tree: BlockTree, id: string): number {
  const b = tree.blocks[id];
  if (!b) return 0;
  return b.children.reduce((n, cid) => n + 1 + subtreeSize(tree, cid), 0);
}

function subtreeText(tree: BlockTree, id: string): string {
  const b = tree.blocks[id];
  if (!b) return "";
  const own = ownText(b);
  if (own) return own;
  return b.children.map((cid) => subtreeText(tree, cid)).filter(Boolean).join(" ");
}

function rawBlockText(tree: BlockTree, id: string): string | undefined {
  const b = tree.blocks[id];
  if (!b) return undefined;
  return subtreeText(tree, id).slice(0, 600);
}

function findAnchorBefore(tree: BlockTree, blockId: string): string | null {
  const parentMap = new Map<string, string | null>();
  for (const id of tree.root) parentMap.set(id, null);
  for (const [pid, b] of Object.entries(tree.blocks)) {
    for (const cid of b.children) parentMap.set(cid, pid);
  }
  const pid = parentMap.get(blockId);
  const siblings = pid ? tree.blocks[pid]?.children ?? [] : tree.root;
  const idx = siblings.indexOf(blockId);
  if (idx > 0) return siblings[idx - 1] ?? null;
  return pid ?? null;
}

const MAX_SET_BLOCKS_SUGGESTIONS = 25;

async function describeSetBlocksSuggestions(x: Ctx, p: Payload): Promise<InlineBlockSuggestion[] | undefined> {
  const nodeId = str(p.nodeId);
  if (!nodeId || !Array.isArray(p.blocks)) return undefined;
  const { tree: before, rawDenyRead } = await loadDocWithAcl(x, nodeId);
  let after: BlockTree;
  try {
    const inputBlocks = p.blocks as InputBlock[];
    after = preserveUnchangedBlockMetadata(
      before,
      inputBlocks,
      normalizeTree(inputBlocks, "proposal-preview"),
      { preserveProvenance: true },
    );
  } catch {
    return undefined;
  }
  const safeAfter = rawDenyRead.size > 0 ? redactBlockTree(after, rawDenyRead) : after;
  const d = diffTrees(before, safeAfter);
  if (d.added.length + d.removed.length + d.changed.length === 0) return undefined;

  const isLeafOrText = (tree: BlockTree, id: string): boolean => {
    const b = tree.blocks[id];
    return Boolean(b && (b.children.length === 0 || ownText(b) !== ""));
  };
  const out: InlineBlockSuggestion[] = [];
  for (const id of d.changed) {
    if (out.length >= MAX_SET_BLOCKS_SUGGESTIONS) break;
    const a = before.blocks[id];
    const b = safeAfter.blocks[id];
    if (!a || !b) continue;
    if (a.type === b.type && ownText(a) === ownText(b) && JSON.stringify(a.props) === JSON.stringify(b.props)) {
      continue;
    }
    const prov = normalizeBlockProvenance(b.provenance);
    out.push({
      op: "update",
      blockId: id,
      beforeText: rawBlockText(before, id),
      afterText: rawBlockText(safeAfter, id),
      blockType: b.type,
      ...(prov ? { provenance: prov } : {}),
    });
  }
  for (const id of d.added) {
    if (out.length >= MAX_SET_BLOCKS_SUGGESTIONS) break;
    if (!isLeafOrText(safeAfter, id)) continue;
    const b = safeAfter.blocks[id]!;
    const prov = normalizeBlockProvenance(b.provenance);
    out.push({
      op: "insert",
      blockId: id,
      afterBlockId: findAnchorBefore(safeAfter, id),
      afterText: rawBlockText(safeAfter, id) ?? "",
      blockType: b.type,
      ...(prov ? { provenance: prov } : {}),
    });
  }
  for (const id of d.removed) {
    if (out.length >= MAX_SET_BLOCKS_SUGGESTIONS) break;
    if (!isLeafOrText(before, id)) continue;
    const a = before.blocks[id]!;
    out.push({
      op: "delete",
      blockId: id,
      beforeText: rawBlockText(before, id),
      blockType: a.type,
    });
  }
  return out.length > 0 ? out : undefined;
}

async function describePatchBlocksSuggestions(x: Ctx, p: Payload): Promise<InlineBlockSuggestion[] | undefined> {
  const nodeId = str(p.nodeId);
  if (!nodeId || !Array.isArray(p.patches)) return undefined;
  const { tree, rawDenyRead, denyExpanded } = await loadDocWithAcl(x, nodeId);
  const isDenied = (id: string | null): boolean =>
    Boolean(id && (rawDenyRead.has(id) || denyExpanded.has(id)));
  const out: InlineBlockSuggestion[] = [];

  for (const [idx, raw] of (p.patches as Payload[]).entries()) {
    const itemKey = String(idx);
    const rawOp = raw.op;
    if (rawOp !== "insert" && rawOp !== "update" && rawOp !== "delete" && rawOp !== "move") {
      continue;
    }
    const blockId = str(raw.blockId) ?? undefined;
    const parentId = str(raw.parentId) ?? undefined;
    const afterId = str(raw.afterId) ?? undefined;

    if (isDenied(blockId ?? null) || isDenied(parentId ?? null) || isDenied(afterId ?? null)) {
      out.push({
        itemKey,
        op: rawOp,
        ...(blockId ? { blockId } : {}),
        ...(rawOp === "insert" ? { afterText: "（受限块）" } : { beforeText: "（受限块）" }),
      });
      continue;
    }

    switch (rawOp) {
      case "insert": {
        const b = raw.block as InputBlock | undefined;
        const bid = str(b?.id) ?? undefined;
        const prov = normalizeBlockProvenance(b?.provenance as BlockProvenance | null | undefined);
        out.push({
          itemKey,
          op: "insert",
          ...(bid ? { blockId: bid } : {}),
          afterBlockId: afterId ?? parentId ?? null,
          afterText: b ? inputText(b).slice(0, 600) : "",
          ...(b?.type ? { blockType: b.type } : {}),
          ...(prov ? { provenance: prov } : {}),
        });
        break;
      }
      case "update": {
        const beforeText = blockId ? rawBlockText(tree, blockId) : undefined;
        const afterRaw = typeof raw.text === "string"
          ? raw.text
          : Array.isArray(raw.content)
            ? (raw.content as { text?: string }[]).map((n) => n.text ?? "").join("")
            : undefined;
        const afterText = afterRaw !== undefined ? afterRaw.slice(0, 600) : undefined;
        const prov = normalizeBlockProvenance(raw.provenance as BlockProvenance | null | undefined)
          ?? (blockId ? normalizeBlockProvenance(tree.blocks[blockId]?.provenance) : undefined);
        const bType = str(raw.type) ?? (blockId ? tree.blocks[blockId]?.type : undefined);
        out.push({
          itemKey,
          op: "update",
          ...(blockId ? { blockId } : {}),
          ...(beforeText !== undefined ? { beforeText } : {}),
          ...(afterText !== undefined ? { afterText } : {}),
          ...(bType ? { blockType: bType } : {}),
          ...(prov ? { provenance: prov } : {}),
        });
        break;
      }
      case "delete": {
        const beforeText = blockId ? rawBlockText(tree, blockId) : undefined;
        const bType = blockId ? tree.blocks[blockId]?.type : undefined;
        out.push({
          itemKey,
          op: "delete",
          ...(blockId ? { blockId } : {}),
          ...(beforeText !== undefined ? { beforeText } : {}),
          ...(bType ? { blockType: bType } : {}),
        });
        break;
      }
      case "move": {
        const beforeText = blockId ? rawBlockText(tree, blockId) : undefined;
        const bType = blockId ? tree.blocks[blockId]?.type : undefined;
        out.push({
          itemKey,
          op: "move",
          ...(blockId ? { blockId } : {}),
          afterBlockId: afterId ?? parentId ?? null,
          ...(beforeText !== undefined ? { beforeText } : {}),
          ...(bType ? { blockType: bType } : {}),
        });
        break;
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function blockSnippet(tree: BlockTree, id: string): string | null {
  const b = tree.blocks[id];
  return b ? snippet(subtreeText(tree, id)) : null;
}

/** 当前所在位置：父页面名，或空间根 */
async function locationOf(c: PoolClient, nodeId: string): Promise<string | null> {
  const r = await c.query<{ parent_id: string | null; space_id: string }>(
    "select parent_id, space_id from nodes where id = $1",
    [nodeId],
  );
  const row = r.rows[0];
  if (!row) return null;
  if (row.parent_id) return nodeTitle(c, row.parent_id);
  const sp = await spaceName(c, row.space_id);
  return sp ? `${sp}根目录` : null;
}

type Ctx = { c: PoolClient; workspaceId: string; viewerSubject: string; viewerPrincipal?: PrincipalRow; actByPrincipal?: PrincipalRow | null };
type Payload = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

async function describeDelete(x: Ctx, p: Payload): Promise<ChangeEffect[]> {
  const nodeId = str(p.nodeId);
  if (!nodeId) return [];
  const out: ChangeEffect[] = [];
  const name = (await nodeTitle(x.c, nodeId)) ?? "该页面";
  const permanent = p.permanent === true;

  const subjects = x.viewerPrincipal ? accessSubjects(x.viewerPrincipal, x.actByPrincipal) : [x.viewerSubject];
  const kids = await x.c.query<{ title: string }>(
    `with recursive d as (
       select id, 1 as depth from nodes where workspace_id = $2 and parent_id = $1 and ($3::boolean or deleted_at is null)
       union all
       select n.id, d.depth + 1 from nodes n join d on n.parent_id = d.id
        where n.workspace_id = $2 and ($3::boolean or n.deleted_at is null)
     ) select n.title from d join nodes n on n.id = d.id
        where ${allSubjectsViewNodeSql(subjectParams(subjects, 4), "n")}
        order by d.depth, n.title`,
    [nodeId, x.workspaceId, permanent, ...subjects],
  );
  out.push({ kind: "remove", text: permanent ? `永久删除${name}，不可恢复` : `${name}移入回收站，可从回收站恢复` });
  if (kids.rows.length > 0) {
    out.push({
      kind: "remove",
      text: `${permanent ? "连带永久删除" : "连带移入回收站"}：${names(kids.rows.map((r) => quoteName(r.title)))}`,
    });
  }

  // 只列审阅人自己看得到的来源文档与块
  const refs = await queryBacklinks(x.c, x.workspaceId, nodeId, x.viewerSubject, 50, x.viewerPrincipal, x.actByPrincipal);
  const sources = [...new Map(refs.map((r) => [r.sourceNodeId, r.title])).values()].filter(Boolean);
  if (sources.length > 0) {
    out.push({
      kind: "warn",
      text: `被 ${sources.length} 篇文档引用（${names(sources.map((t) => quoteName(t)))}），删除后这些链接会失效`,
    });
  }
  return out;
}

async function describeMove(x: Ctx, p: Payload): Promise<ChangeEffect[]> {
  const nodeId = str(p.nodeId);
  if (!nodeId) return [];
  const from = (await locationOf(x.c, nodeId)) ?? "原位置";
  const parentId = str(p.parentId);
  const spaceId = str(p.spaceId);
  let to: string | null = null;
  if (parentId) {
    to = await nodeTitle(x.c, parentId);
  } else if (spaceId) {
    const sp = await spaceName(x.c, spaceId);
    to = sp ? `${sp}根目录` : null;
  } else if (p.parentId === null) {
    to = "空间根目录";
  }
  return [{ kind: "move", text: `从${from}移到${to ?? "新位置"}` }];
}

async function describeSetBlocks(x: Ctx, p: Payload): Promise<ChangeEffect[]> {
  const nodeId = str(p.nodeId);
  if (!nodeId || !Array.isArray(p.blocks)) return [];
  const before = await loadDoc(x, nodeId);
  let after: BlockTree;
  try {
    const inputBlocks = p.blocks as InputBlock[];
    after = preserveUnchangedBlockMetadata(
      before,
      inputBlocks,
      normalizeTree(inputBlocks, "proposal-preview"),
      { preserveProvenance: true },
    );
  } catch {
    return [{ kind: "warn", text: "新正文结构无效（如块 id 重复），批准时会失败" }];
  }
  const d = diffTrees(before, after);
  if (d.added.length + d.removed.length + d.changed.length === 0) {
    return [{ kind: "info", text: "正文没有实际变化" }];
  }
  const isContentBlock = (tree: BlockTree, id: string): boolean => {
    const b = tree.blocks[id];
    return Boolean(b && (b.children.length === 0 || ownText(b) !== ""));
  };
  const addedIds = d.added.filter((id) => isContentBlock(after, id));
  const removedIds = d.removed.filter((id) => isContentBlock(before, id));
  const changedIds = d.changed.filter((id) => {
    const a = before.blocks[id];
    const b = after.blocks[id];
    if (!a || !b) return false;
    return (
      a.type !== b.type ||
      ownText(a) !== ownText(b) ||
      JSON.stringify(a.props) !== JSON.stringify(b.props)
    );
  });

  if (addedIds.length + removedIds.length + changedIds.length === 0) {
    return [{ kind: "move", text: "调整了正文块的层级或顺序" }];
  }
  const added = addedIds.map((id) => ({ kind: "add" as const, text: `新增：${blockSnippet(after, id) ?? ""}` }));
  const removed = removedIds.map((id) => ({ kind: "remove" as const, text: `删除：${blockSnippet(before, id) ?? ""}` }));
  const changed = changedIds.map((id) => {
    const a = before.blocks[id]!;
    const b = after.blocks[id]!;
    if (ownText(a) === ownText(b)) {
      const notes = [
        a.type !== b.type ? `改为${typeLabel(b.type)}` : "",
        JSON.stringify(a.props) !== JSON.stringify(b.props)
          ? typeof b.props.checked === "boolean"
            ? b.props.checked
              ? "标记为已完成"
              : "标记为未完成"
            : "修改属性"
          : "",
      ].filter(Boolean);
      return { kind: "change" as const, text: `${blockSnippet(after, id)}（${notes.join("，") || "修改格式"}）` };
    }
    return {
      kind: "change" as const,
      text: `${blockSnippet(before, id)} → ${blockSnippet(after, id)}`,
    };
  });
  return [
    {
      kind: "info",
      text: `共新增 ${addedIds.length} 处，删除 ${removedIds.length} 处，修改 ${changedIds.length} 处`,
    },
    ...capped(removed, "remove", "删除"),
    ...capped(changed, "change", "修改"),
    ...capped(added, "add", "新增"),
  ];
}

async function describePatchBlocksItems(x: Ctx, p: Payload): Promise<SelectableItem[]> {
  const nodeId = str(p.nodeId);
  if (!nodeId || !Array.isArray(p.patches)) return [];
  const tree = await loadDoc(x, nodeId);
  const items: SelectableItem[] = [];
  for (const [idx, raw] of (p.patches as Payload[]).entries()) {
    const key = String(idx);
    const blockId = str(raw.blockId);
    const current = blockId ? blockSnippet(tree, blockId) : null;
    const old = current ?? "（本批新插入的块）";
    switch (raw.op) {
      case "insert": {
        const b = raw.block as InputBlock | undefined;
        const n = b ? inputSubtreeSize(b) : 0;
        items.push({
          key,
          kind: "add",
          text: `插入：${b ? snippet(inputText(b)) : "（空块）"}${n > 0 ? `（含 ${n} 个子块）` : ""}`,
        });
        break;
      }
      case "update": {
        const hasText = typeof raw.text === "string" || Array.isArray(raw.content);
        const next = typeof raw.text === "string"
          ? snippet(raw.text)
          : Array.isArray(raw.content)
            ? snippet((raw.content as { text?: string }[]).map((n) => n.text ?? "").join(""))
            : null;
        const propsObj = raw.props as Record<string, unknown> | undefined;
        const propNote = propsObj
          ? typeof propsObj.checked === "boolean"
            ? propsObj.checked
              ? "标记为已完成"
              : "标记为未完成"
            : "修改属性"
          : "";
        const extra = [raw.type ? `改为${typeLabel(String(raw.type))}` : "", propNote]
          .filter(Boolean)
          .join("，");
        items.push({
          key,
          kind: "change",
          text: hasText ? `${old} → ${next}${extra ? `（${extra}）` : ""}` : `${old}：${extra || "无实质修改"}`,
        });
        break;
      }
      case "delete": {
        const n = blockId ? subtreeSize(tree, blockId) : 0;
        items.push({ key, kind: "remove", text: `删除：${old}${n > 0 ? `（连同 ${n} 个子块）` : ""}` });
        break;
      }
      case "move":
        items.push({ key, kind: "move", text: `挪动位置：${old}` });
        break;
    }
  }
  return items;
}

async function describeGrant(_x: Ctx, p: Payload): Promise<ChangeEffect[]> {
  const hours = typeof p.expiresInHours === "number" ? p.expiresInHours : null;
  return [
    {
      kind: "info",
      text: hours ? `${hours} 小时后自动失效` : "长期有效，直到被撤销",
    },
  ];
}

function formatCellValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "（空）";
  if (isDateFieldValue(v)) {
    const formatted = formatDateFieldValue(v);
    return formatted ? snippet(formatted) : "（空）";
  }
  if (Array.isArray(v)) return v.length === 0 ? "（空）" : snippet(v.map(String).join("、"));
  if (typeof v === "boolean") return v ? "是" : "否";
  return snippet(String(v));
}

async function describeUpdateTitle(x: Ctx, p: Payload): Promise<ChangeEffect[]> {
  const nodeId = str(p.nodeId);
  if (!nodeId) return [];
  const oldName = (await nodeTitle(x.c, nodeId)) ?? "「无标题」";
  const nextName = quoteName(typeof p.title === "string" ? p.title : "");
  const out: ChangeEffect[] = [{ kind: "change", text: `标题：${oldName} → ${nextName}` }];
  const refs = await queryBacklinks(x.c, x.workspaceId, nodeId, x.viewerSubject, 50, x.viewerPrincipal, x.actByPrincipal);
  const sources = [...new Map(refs.map((r) => [r.sourceNodeId, r.title])).values()].filter(Boolean);
  if (sources.length > 0) {
    out.push({
      kind: "info",
      text: `当前被 ${sources.length} 篇文档引用（${names(sources.map((t) => quoteName(t)))}）`,
    });
  }
  return out;
}

async function describeRecordCreate(x: Ctx, p: Payload): Promise<ChangeEffect[]> {
  const colId = str(p.collectionId);
  const values = (p.values ?? {}) as Payload;
  if (!colId) return [];
  const colRes = await x.c.query<{ title: string; props: Payload }>(
    "select title, props from nodes where id = $1",
    [colId],
  );
  const fields = CollectionSchemaSchema.safeParse(colRes.rows[0]?.props?.schema).data?.fields ?? [];
  const byId = new Map(fields.map((f) => [f.id, f]));
  const effects: ChangeEffect[] = [];
  for (const [k, v] of Object.entries(values)) {
    if (v === null || v === undefined || v === "") continue;
    const f = byId.get(k);
    const label = quoteName(f?.name ?? k);
    const sens = f?.sensitive ? "（敏感字段）" : "";
    effects.push({ kind: "add", text: `填写${label}${sens}：${formatCellValue(v)}` });
  }
  return capped(effects, "add", "字段赋值");
}

async function describeRecordUpdateItems(x: Ctx, p: Payload): Promise<SelectableItem[]> {
  const recId = str(p.recordId);
  const values = (p.values ?? {}) as Payload;
  if (!recId) return [];
  const recRes = await x.c.query<{ parent_id: string | null; props: Payload }>(
    "select parent_id, props from nodes where id = $1",
    [recId],
  );
  const rec = recRes.rows[0];
  if (!rec) return [];
  const colRes = rec.parent_id
    ? await x.c.query<{ props: Payload }>("select props from nodes where id = $1", [rec.parent_id])
    : { rows: [] };
  const fields = CollectionSchemaSchema.safeParse(colRes.rows[0]?.props?.schema).data?.fields ?? [];
  const byId = new Map(fields.map((f) => [f.id, f]));
  const items: SelectableItem[] = [];
  for (const [k, v] of Object.entries(values)) {
    const f = byId.get(k);
    const label = quoteName(f?.name ?? k);
    const sens = f?.sensitive ? "（敏感字段）" : "";
    const oldVal = formatCellValue(rec.props?.[k]);
    const newVal = formatCellValue(v);
    items.push({ key: k, kind: "change", text: `${label}${sens}：${oldVal} → ${newVal}` });
  }
  return items;
}

async function describeUpdateSchemaItems(x: Ctx, p: Payload): Promise<SelectableItem[]> {
  const colId = str(p.collectionId);
  if (!colId || !Array.isArray(p.fields)) return [];
  const colRes = await x.c.query<{ props: Payload }>("select props from nodes where id = $1", [colId]);
  const before = CollectionSchemaSchema.safeParse(colRes.rows[0]?.props?.schema).data?.fields ?? [];
  const parsedAfter = CollectionSchemaSchema.safeParse({ fields: p.fields });
  if (!parsedAfter.success) return [];
  const after = parsedAfter.data.fields;
  const oldById = new Map(before.map((f) => [f.id, f]));
  const afterById = new Map(after.map((f) => [f.id, f]));

  const recCountRes = await x.c.query<{ n: number }>(
    "select count(*)::int as n from nodes where parent_id = $1 and type = 'record' and deleted_at is null",
    [colId],
  );
  const recCount = recCountRes.rows[0]?.n ?? 0;

  const items: SelectableItem[] = [];
  for (const rf of before.filter((f) => !afterById.has(f.id))) {
    items.push({
      key: `remove:${rf.id}`,
      kind: "remove",
      text: `删除字段${quoteName(rf.name)}${rf.sensitive ? "（敏感字段）" : ""}${
        recCount > 0 ? `，集合现有 ${recCount} 条记录中的该列值将被清空` : ""
      }`,
    });
  }
  for (const af of after) {
    const old = oldById.get(af.id);
    if (!old) {
      items.push({
        key: `add:${af.id}`,
        kind: "add",
        text: `新增字段${quoteName(af.name)}（${af.type}${af.sensitive ? "，敏感字段" : ""}）`,
      });
      continue;
    }
    const notes: string[] = [];
    if (old.name !== af.name) notes.push(`改名为${quoteName(af.name)}`);
    if (!sameFieldValueShape(old, af)) notes.push(`类型/选项改为 ${af.type}`);
    else if (hasOptionStyleDiff(old, af)) notes.push("调整选项颜色或分组");
    if (Boolean(old.sensitive) !== Boolean(af.sensitive)) {
      notes.push(af.sensitive ? "设为敏感字段" : "取消敏感字段保护");
    }
    if (Boolean(old.hidden) !== Boolean(af.hidden)) {
      notes.push(af.hidden ? "设为隐藏" : "设为显示");
    }
    if (notes.length > 0) {
      items.push({ key: `mod:${af.id}`, kind: "change", text: `字段${quoteName(old.name)}：${notes.join("，")}` });
    }
  }
  return items;
}

async function describeNodeCreate(x: Ctx, p: Payload): Promise<ChangeEffect[]> {
  const kindLabel = p.type === "collection" ? "集合" : "页面";
  const name = quoteName(str(p.title) ?? "");
  const parentId = str(p.parentId);
  const sid = str(p.spaceId);
  const where = parentId
    ? await nodeTitle(x.c, parentId)
    : sid
      ? await spaceName(x.c, sid)
      : null;
  const blocks = Array.isArray(p.blocks) ? (p.blocks as InputBlock[]) : [];
  const blockCount = blocks.reduce((n, b) => n + 1 + inputSubtreeSize(b), 0);
  const suffix = blockCount > 0 ? `（含 ${blockCount} 个初始块）` : "";
  return [
    {
      kind: "add",
      text: where ? `在${where}下新建${kindLabel}${name}${suffix}` : `新建${kindLabel}${name}${suffix}`,
    },
  ];
}

async function describeFileDelete(x: Ctx, p: Payload): Promise<ChangeEffect[]> {
  const fileId = str(p.fileId);
  if (!fileId) return [];
  const fRes = await x.c.query<{ name: string }>("select name from files where id = $1", [fileId]);
  const name = fRes.rows[0] ? quoteName(fRes.rows[0].name) : "该文件";
  const refRes = await x.c.query<{ n: number }>(
    `select count(*)::int as n from nodes
      where workspace_id = $1 and deleted_at is null
        and (position($2 in coalesce(doc::text, '')) > 0 or position($2 in coalesce(props::text, '')) > 0)`,
    [x.workspaceId, fileId],
  );
  const refs = refRes.rows[0]?.n ?? 0;
  const out: ChangeEffect[] = [{ kind: "remove", text: `软删除附件${name}，查询与嵌入链接不再返回该文件` }];
  if (refs > 0) {
    out.push({ kind: "warn", text: `当前正被 ${refs} 个页面或记录引用，删除后附件将无法显示` });
  }
  return out;
}

export function resolveTargetNodeId(p: Payload): string | undefined {
  return str(p.nodeId) ?? str(p.recordId) ?? str(p.collectionId) ?? undefined;
}

async function resolveTargetTitle(c: PoolClient, op: string, p: Payload): Promise<string | undefined> {
  const nid = resolveTargetNodeId(p);
  if (nid) {
    const t = await nodeTitle(c, nid);
    if (t) return t;
  }
  if (op === "node.create") {
    const t = str(p.title);
    if (t) return quoteName(t);
  }
  if (op === "space.create") {
    const n = str(p.name);
    if (n) return quoteName(n);
  }
  if (op === "file.delete") {
    const fid = str(p.fileId);
    if (fid) {
      const r = await c.query<{ name: string }>("select name from files where id = $1", [fid]);
      if (r.rows[0]) return quoteName(r.rows[0].name);
    }
  }
  return undefined;
}

function toEffects(items: SelectableItem[]): ChangeEffect[] {
  return items.map(({ kind, text }) => ({ kind, text }));
}

export async function describeChange(
  x: Ctx,
  op: string,
  payload: Payload,
  changeId: string = "",
): Promise<ChangeDescription> {
  let effects: ChangeEffect[] = [];
  let items: SelectableItem[] | undefined;
  let blockSuggestions: InlineBlockSuggestion[] | undefined;
  switch (op) {
    case "node.create":
      effects = await describeNodeCreate(x, payload);
      break;
    case "node.delete":
      effects = await describeDelete(x, payload);
      break;
    case "node.move":
      effects = await describeMove(x, payload);
      break;
    case "node.setBlocks":
      effects = await describeSetBlocks(x, payload);
      blockSuggestions = await describeSetBlocksSuggestions(x, payload);
      break;
    case "node.patchBlocks": {
      const patchItems = await describePatchBlocksItems(x, payload);
      effects = capped(toEffects(patchItems), "info", "修改");
      if (patchItems.length >= 2) items = patchItems;
      blockSuggestions = await describePatchBlocksSuggestions(x, payload);
      break;
    }
    case "node.updateTitle":
      effects = await describeUpdateTitle(x, payload);
      break;
    case "record.create":
      effects = await describeRecordCreate(x, payload);
      break;
    case "record.update": {
      const recItems = await describeRecordUpdateItems(x, payload);
      effects = capped(toEffects(recItems), "change", "字段修改");
      if (recItems.length >= 2) items = recItems;
      break;
    }
    case "collection.updateSchema": {
      const schemaItems = await describeUpdateSchemaItems(x, payload);
      effects = capped(toEffects(schemaItems), "info", "字段调整");
      if (schemaItems.length >= 2) items = schemaItems;
      break;
    }
    case "file.delete":
      effects = await describeFileDelete(x, payload);
      break;
    case "space.create": {
      const name = str(payload.name);
      effects = name ? [{ kind: "add", text: `新建空间${quoteName(name)}（Agent 获得编辑权限，由负责人担任所有者）` }] : [];
      break;
    }
    case "grant.create":
      effects = await describeGrant(x, payload);
      break;
  }
  const targetTitle = await resolveTargetTitle(x.c, op, payload);
  const targetNodeId = resolveTargetNodeId(payload);
  return {
    changeId,
    op,
    ...(targetTitle ? { targetTitle } : {}),
    ...(targetNodeId ? { targetNodeId } : {}),
    effects,
    ...(items ? { items } : {}),
    ...(blockSuggestions ? { blockSuggestions } : {}),
  };
}

/** 一条提案下所有变更的说明（按记录顺序），若提案携带基线快照则同时标注单条冲突状态 */
export async function describeProposal(x: Ctx, proposalId: string): Promise<ChangeDescription[]> {
  const [propRes, r] = await Promise.all([
    x.c.query<{ author_id: string; base_snapshots: unknown }>(
      "select author_id, base_snapshots from proposals where id = $1",
      [proposalId],
    ),
    x.c.query<ChangeRow>(
      "select * from changes where proposal_id = $1 and status = 'pending_approval' order by seq, id",
      [proposalId],
    ),
  ]);

  const propMeta = propRes.rows[0];
  const staleByChangeId = new Map<string, { stale: boolean; staleBlockIds: string[] }>();
  if (propMeta?.base_snapshots && r.rows.length > 0) {
    const evalRes = await evaluateProposalChangesStaleness(
      x.c,
      x.workspaceId,
      propMeta.base_snapshots,
      r.rows.map((row) => ({ change: row, payload: row.payload ?? {} })),
      propMeta.author_id,
    );
    for (const ex of evalRes.executions) {
      if (ex.stale) {
        staleByChangeId.set(ex.change.id, { stale: true, staleBlockIds: ex.staleBlockIds });
      }
    }
  }

  const out: ChangeDescription[] = [];
  for (const row of r.rows) {
    const desc = await describeChange(x, row.op, row.payload ?? {}, row.id);
    if (!desc.targetNodeId && row.node_id) {
      desc.targetNodeId = row.node_id;
    }
    const staleInfo = staleByChangeId.get(row.id);
    if (staleInfo?.stale) {
      desc.stale = true;
      desc.staleBlockIds = staleInfo.staleBlockIds;
    }
    out.push(desc);
  }
  return out;
}
