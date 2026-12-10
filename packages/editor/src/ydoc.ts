/**
 * 块树 ⇄ Y.Doc。
 *
 * Yjs 只是传输与合并的载体，不是真相。真正的落库发生在服务端：
 * 节流地把 Y.XmlFragment 投影回块树，再与上一版做块级 diff。
 * 因此这里只做两件事：把块树灌进 Y.Doc（协作会话起点），
 * 以及从 Y.Doc 读回块树（落库与测试）。
 *
 * 表名与字段名（yjs_snapshots.fragment）在服务端固定为 "content"，
 * 客户端不要自定义，否则两端会在同一个文档里各写一半。
 */
import * as Y from "yjs";
import {
  prosemirrorJSONToYXmlFragment,
  updateYFragment,
  yDocToProsemirrorJSON,
} from "y-prosemirror";
import type { Node as PMNode, Schema } from "@tiptap/pm/model";
import type { BlockTree } from "@syno/blocks";
import { docToTree, treeToDoc } from "./codec.js";
import { BLOCK_ID, FRAGMENT } from "./extensions.js";
import { canonicalJson, ulid } from "@syno/shared";

export { FRAGMENT };

/**
 * 块树 → 新建的 Y.Doc（用于初始化一个协作会话）。
 *
 * clientId 决定这批结构在 Yjs 里的身份。同一篇文档的播种必须用同一个 id：
 * 服务端在二进制缺失时会重新播种，如果每次换随机 clientID，重播的整棵
 * 块树会被当成「另一个客户端并发插入的同样内容」合并进来——块 ID 重复，
 * 投影回块树直接失败，文档从此再也存不进去。
 * 固定 id 之后，重播的结构与库里已有的 (client, clock) 完全重合，合并是空操作。
 * 注意必须在写入内容之前设定：内容一旦用旧 id 写进去，事后再改 ID 无效。
 * Yjs 的 Doc 构造函数不认 clientID 选项（13.x 里始终随机生成），只能构造后覆盖。
 */
export function treeToYDoc(tree: BlockTree, schema: Schema, opts: { clientId?: number } = {}): Y.Doc {
  const doc = new Y.Doc();
  if (opts.clientId !== undefined) doc.clientID = opts.clientId;
  // 第二个参数是 PM JSON；fragment 名固定为 content，服务端落库按这个名字读
  prosemirrorJSONToYXmlFragment(schema, treeToDoc(tree, schema), doc.getXmlFragment(FRAGMENT));
  return doc;
}

/**
 * 由节点 ID 推出一个稳定的播种 clientID。
 * 只需稳定、不要求唯一：不同文档撞上同一个 id 也不会互相影响，
 * 因为每个 Y.Doc 的时钟各自从 0 开始，合并只发生在同一篇文档里。
 */
export function seedClientId(nodeId: string): number {
  // FNV-1a 32 位
  let h = 0x811c9dc5;
  for (let i = 0; i < nodeId.length; i++) {
    h ^= nodeId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // Yjs 允许 0..2^32-1，但 0 与部分实现的哨兵值混用，避开
  return (h >>> 0) || 1;
}

/** 兼容旧版 Y.Doc JSON：缺少 toggleTitle 的旧 toggle 节点自动补出标题槽 */
function normalizeLegacyPMJson(node: Record<string, unknown>): Record<string, unknown> {
  const rawContent = Array.isArray(node["content"])
    ? (node["content"] as Record<string, unknown>[]).map(normalizeLegacyPMJson)
    : undefined;

  if (node["type"] === "toggle") {
    const attrs = { ...((node["attrs"] as Record<string, unknown> | undefined) ?? {}) };
    const content = rawContent ? [...rawContent] : [];
    const hasTitle = content.length > 0 && content[0]?.["type"] === "toggleTitle";
    if (!hasTitle) {
      const legacySummary = typeof attrs["summary"] === "string" ? attrs["summary"] : "";
      const titleNode: Record<string, unknown> = legacySummary
        ? { type: "toggleTitle", content: [{ type: "text", text: legacySummary }] }
        : { type: "toggleTitle" };
      content.unshift(titleNode);
      if (content.length === 1) {
        content.push({ type: "paragraph", attrs: { [BLOCK_ID]: null } });
      }
    }
    delete attrs["summary"];
    return { ...node, attrs, content };
  }

  return rawContent ? { ...node, content: rawContent } : node;
}

/**
 * 原地迁移旧版 Y.Doc 里的 toggle 节点（`attrs.summary` + `block+` → `toggleTitle block+`）。
 * 服务端在加载既有协作快照时调用，返回是否发生了迁移。
 */
export function migrateLegacyYDoc(ydoc: Y.Doc): boolean {
  const fragment = ydoc.getXmlFragment(FRAGMENT);
  const targets: Y.XmlElement[] = [];

  const scan = (container: Y.XmlFragment | Y.XmlElement) => {
    const children = container.toArray();
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === "toggle") {
        const first = child.length > 0 ? child.get(0) : null;
        if (!(first instanceof Y.XmlElement && first.nodeName === "toggleTitle")) {
          targets.push(child);
        }
      }
      scan(child);
    }
  };
  scan(fragment);

  if (targets.length === 0) return false;

  ydoc.transact(() => {
    for (const el of targets) {
      const rawSummary = el.getAttribute("summary");
      const summary = typeof rawSummary === "string" ? rawSummary : "";
      const titleEl = new Y.XmlElement("toggleTitle");
      if (summary.length > 0) {
        const text = new Y.XmlText();
        text.insert(0, summary);
        titleEl.insert(0, [text]);
      }
      el.insert(0, [titleEl]);
      if (el.length === 1) {
        el.insert(1, [new Y.XmlElement("paragraph")]);
      }
      if (rawSummary !== undefined) {
        el.removeAttribute("summary");
      }
    }
  });
  return true;
}

/** Y.Doc → 块树。用于落库、导出、以及「协作后数据是否仍然合法」的断言。 */
export function yDocToTree(ydoc: Y.Doc, schema: Schema, opts: { authorFallback?: string | null } = {}): BlockTree {
  const fragment = ydoc.getXmlFragment(FRAGMENT);
  if (fragment.length === 0) return { version: 1, root: [], blocks: {} };
  const json = normalizeLegacyPMJson(yDocToProsemirrorJSON(ydoc, FRAGMENT));
  const doc = schema.nodeFromJSON(json);
  return docToTree(doc, opts);
}

/**
 * 把整棵树覆盖写进已有 Y.Doc。
 * 仅用于导入/回滚；协作进行中不要调用——那会把别人的增量吃掉。
 * prosemirrorJSONToYDoc 对已有 doc 是「差量应用」，不是整体替换，
 * 所以这里显式先清空 fragment。
 */
export function replaceYDoc(tree: BlockTree, schema: Schema, ydoc: Y.Doc): void {
  ydoc.transact(() => {
    const fragment = ydoc.getXmlFragment(FRAGMENT);
    fragment.delete(0, fragment.length);
    prosemirrorJSONToYXmlFragment(schema, treeToDoc(tree, schema), fragment);
  });
}

/** 计算严格递增子序列（LIS），用于保序复用未变动的顶层 Y.XmlElement */
function longestIncreasingSubsequence(values: number[]): Set<number> {
  const n = values.length;
  if (n === 0) return new Set();
  const tails: number[] = [];
  const tailIdx: number[] = [];
  const prev = new Array<number>(n).fill(-1);

  for (let i = 0; i < n; i++) {
    const v = values[i]!;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid]! < v) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = v;
    tailIdx[lo] = i;
    if (lo > 0) prev[i] = tailIdx[lo - 1]!;
  }

  const keepPositions = new Set<number>();
  let k = tailIdx[tailIdx.length - 1] ?? -1;
  while (k >= 0) {
    keepPositions.add(k);
    k = prev[k]!;
  }
  return keepPositions;
}

/** 判断两棵块树中以 rootId 为根的子树在内容、属性、归属与子块顺序上是否完全一致 */
function subtreesEqual(a: BlockTree, b: BlockTree, rootId: string): boolean {
  const ba = a.blocks[rootId];
  const bb = b.blocks[rootId];
  if (!ba || !bb) return false;
  if (
    ba.type !== bb.type ||
    (ba.author ?? null) !== (bb.author ?? null) ||
    (ba.lastEdit ?? null) !== (bb.lastEdit ?? null) ||
    ba.children.length !== bb.children.length ||
    canonicalJson(ba.content) !== canonicalJson(bb.content) ||
    canonicalJson(ba.props) !== canonicalJson(bb.props) ||
    canonicalJson(ba.provenance ?? null) !== canonicalJson(bb.provenance ?? null)
  ) {
    return false;
  }
  for (let i = 0; i < ba.children.length; i++) {
    if (ba.children[i] !== bb.children[i]) return false;
    if (!subtreesEqual(a, b, ba.children[i]!)) return false;
  }
  return true;
}

/**
 * 按块 ID 将外部块树增量同步到既有 Y.Doc（用于 MCP / REST / 提案重放等协作外写入）。
 *
 * 与 replaceYDoc 不同：
 * 1. 对仍存在于目标树、节点类型未变且保持相对顺序（LIS）的顶层块，
 *    原位保留其 Y.XmlElement；子树内容完全一致的块直接跳过（0 Yjs 操作），
 *    有变化的块通过 y-prosemirror 的 updateYFragment 做最小化差量更新，
 *    确保并发在线人类编辑的其余块完整保留。
 * 2. 仅删除已移除、换型或跨序移动的旧顶层块，并在准确位置插入新块。
 *
 * 返回值表示本次同步是否对 Y.Doc 产生了实际变更。
 */
export function patchYDocIncremental(tree: BlockTree, schema: Schema, ydoc: Y.Doc): boolean {
  const fragment = ydoc.getXmlFragment(FRAGMENT);

  let mutated = false;
  const onUpdate = () => {
    mutated = true;
  };
  ydoc.on("update", onUpdate);

  try {
    // 空块树不能经由 treeToDoc（后者会为满足 ProseMirror `block+` 补一个占位空段落）
    if (tree.root.length === 0) {
      if (fragment.length > 0) {
        ydoc.transact(() => {
          fragment.delete(0, fragment.length);
        });
      }
      return mutated;
    }

    let currentTree: BlockTree | null = null;
    if (fragment.length > 0) {
      try {
        currentTree = yDocToTree(ydoc, schema);
      } catch {
        currentTree = null;
      }
    }

    const pmDoc = schema.nodeFromJSON(treeToDoc(tree, schema));
    const targetChildren: PMNode[] = [];
    for (let i = 0; i < pmDoc.childCount; i++) {
      targetChildren.push(pmDoc.child(i));
    }

    const targetIndexById = new Map<string, number>();
    for (let i = 0; i < targetChildren.length; i++) {
      const id = targetChildren[i]!.attrs[BLOCK_ID];
      if (typeof id === "string" && id.length > 0 && !targetIndexById.has(id)) {
        targetIndexById.set(id, i);
      }
    }

    const existing = fragment.toArray();
    const candidates: Array<{ existingIdx: number; targetIdx: number; id: string }> = [];
    const seenCandidateIds = new Set<string>();
    for (let i = 0; i < existing.length; i++) {
      const item = existing[i];
      if (!(item instanceof Y.XmlElement)) continue;
      const id = item.getAttribute(BLOCK_ID);
      if (typeof id !== "string" || seenCandidateIds.has(id)) continue;
      const targetIdx = targetIndexById.get(id);
      if (targetIdx === undefined) continue;
      if (item.nodeName !== targetChildren[targetIdx]!.type.name) continue;
      seenCandidateIds.add(id);
      candidates.push({ existingIdx: i, targetIdx, id });
    }

    const keepCandidatePos = longestIncreasingSubsequence(candidates.map((c) => c.targetIdx));
    const keepExistingIdx = new Set<number>();
    const keepIds = new Set<string>();
    for (const pos of keepCandidatePos) {
      const c = candidates[pos]!;
      keepExistingIdx.add(c.existingIdx);
      keepIds.add(c.id);
    }

    ydoc.transact(() => {
      // 1) 从后往前删除不再保留的顶层节点，剩下的节点严格按目标相对顺序排列
      for (let i = existing.length - 1; i >= 0; i--) {
        if (!keepExistingIdx.has(i)) {
          fragment.delete(i, 1);
        }
      }

      // 2) 逐一就位：保留块子树一致则跳过（0 Yjs op），有变化则原位差量更新，其余块在目标位插入新元素
      const meta = { mapping: new Map(), isOMark: new Map() };
      for (let i = 0; i < targetChildren.length; i++) {
        const targetNode = targetChildren[i]!;
        const id = targetNode.attrs[BLOCK_ID];
        if (typeof id === "string" && keepIds.has(id)) {
          const currentEl = fragment.get(i);
          if (currentEl instanceof Y.XmlElement) {
            if (currentTree && subtreesEqual(currentTree, tree, id)) {
              continue;
            }
            updateYFragment(ydoc, currentEl, targetNode, meta);
            continue;
          }
        }
        const el = new Y.XmlElement(targetNode.type.name);
        fragment.insert(i, [el]);
        updateYFragment(ydoc, el, targetNode, meta);
      }
    });

    return mutated;
  } finally {
    ydoc.off("update", onUpdate);
  }
}

/**
 * 删掉顶层重复的块（同一 blockId 出现多次）。
 *
 * 真实事故：服务端在协作二进制缺失时播种了三次（随机 clientID），
 * 三棵一模一样的块树被合并进同一篇文档，块 ID 重复 → 投影回块树直接抛错，
 * 文档从此永远存不进去。删掉多余的副本后，投影能重新通过。
 *
 * 删除是 Yjs 的 delete set，会随状态同步给所有连接方：客户端的 IndexedDB
 * 镜像里那批旧结构因此变成已删除，重连时不会再合并回来。
 * 返回被删掉的块 ID（按出现顺序），空数组表示没有重复。
 */
export function dedupeTopLevelBlocks(ydoc: Y.Doc): string[] {
  const fragment = ydoc.getXmlFragment(FRAGMENT);
  const children = fragment.toArray();
  // 仅在真正撞号时才惰性计算昂贵的 child.toString()，正常文档零序列化开销
  const seen = new Map<string, { el: Y.XmlElement; sig: string | null }>();
  const extra: number[] = [];
  const reid: Y.XmlElement[] = [];
  const removed: string[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (!(child instanceof Y.XmlElement)) continue;
    const id = child.getAttribute(BLOCK_ID);
    if (!id) continue;
    const first = seen.get(id);
    if (first === undefined) {
      seen.set(id, { el: child, sig: null });
      continue;
    }
    if (first.sig === null) {
      first.sig = `${first.el.nodeName}:${first.el.toString()}`;
    }
    const sig = `${child.nodeName}:${child.toString()}`;
    if (first.sig === sig) {
      // 完全同构同内容的重复播种副本 → 删除副本
      extra.push(i);
      removed.push(id);
    } else {
      // 内容不同的撞号块（如段首拆分或粘贴副本）→ 绝不删用户正文，改签发新块 ID
      reid.push(child);
    }
  }
  if (extra.length === 0 && reid.length === 0) return removed;
  // 先改号再从后往前删，确保下标不被带偏
  ydoc.transact(() => {
    for (const child of reid) {
      child.setAttribute(BLOCK_ID, ulid());
    }
    for (const i of extra.reverse()) fragment.delete(i, 1);
  });
  return removed;
}
