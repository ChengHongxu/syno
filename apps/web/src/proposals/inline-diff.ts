import { blockText, MAX_DEPTH, type BlockTree } from "@syno/blocks";

export interface DiffSpan {
  kind: "equal" | "remove" | "add";
  text: string;
}

function tokens(text: string) {
  // Keep Latin words, spaces and punctuation intact, and compare Han characters individually.
  return text.match(/\p{Script=Han}|\s+|(?:(?!\p{Script=Han})[\p{L}\p{M}\p{N}])+|./gsu) ?? [];
}

export function diffText(before: string, after: string): DiffSpan[] {
  if (before === after) return before ? [{ kind: "equal", text: before }] : [];
  const left = tokens(before);
  const right = tokens(after);
  let start = 0;
  while (start < left.length && left[start] === right[start]) start++;
  let endLeft = left.length;
  let endRight = right.length;
  while (endLeft > start && endRight > start && left[endLeft - 1] === right[endRight - 1]) {
    endLeft--;
    endRight--;
  }

  const spans: DiffSpan[] = [];
  function append(kind: DiffSpan["kind"], text: string) {
    if (!text) return;
    const last = spans.at(-1);
    if (last?.kind === kind) last.text += text;
    else spans.push({ kind, text });
  }

  append("equal", left.slice(0, start).join(""));
  const rows = endLeft - start;
  const columns = endRight - start + 1;
  if (rows === 0 || columns === 1 || (rows + 1) * columns > 500_000) {
    append("remove", left.slice(start, endLeft).join(""));
    append("add", right.slice(start, endRight).join(""));
  } else {
    // The editor bounds block excerpts. Also cap the table for longer inputs from other callers.
    const lengths = new Uint16Array((rows + 1) * columns);
    for (let i = rows - 1; i >= 0; i--) {
      for (let j = columns - 2; j >= 0; j--) {
        const index = i * columns + j;
        lengths[index] = left[start + i] === right[start + j]
          ? 1 + lengths[index + columns + 1]!
          : Math.max(lengths[index + columns]!, lengths[index + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows || j < columns - 1) {
      const index = i * columns + j;
      if (i < rows && j < columns - 1 && left[start + i] === right[start + j]) {
        append("equal", left[start + i++]!);
        j++;
      } else if (i < rows && (j === columns - 1 || lengths[index + columns]! >= lengths[index + 1]!)) {
        append("remove", left[start + i++]!);
      } else {
        append("add", right[start + j++]!);
      }
    }
  }
  append("equal", left.slice(endLeft).join(""));
  return spans;
}

function blockExcerpt(tree: BlockTree, id?: string, depth = MAX_DEPTH): string {
  const block = id ? tree.blocks[id] : undefined;
  if (!block || depth === 0) return "";
  const excerpt = blockText(block).trim().slice(0, 160);
  if (excerpt) return excerpt;
  for (const child of block.children) {
    const text = blockExcerpt(tree, child, depth - 1);
    if (text) return text;
  }
  return "";
}

function blockPeers(tree: BlockTree, id: string) {
  const parent = tree.root.includes(id) ? undefined
    : Object.values(tree.blocks).find((block) => block.children.includes(id));
  return { parent, siblings: parent?.children ?? tree.root };
}

export function blockContext(tree: BlockTree, blockId: string) {
  const { siblings } = blockPeers(tree, blockId);
  const index = siblings.indexOf(blockId);
  return {
    anchor: blockExcerpt(tree, blockId),
    before: index > 0 ? blockExcerpt(tree, siblings[index - 1]) : "",
    after: index >= 0 ? blockExcerpt(tree, siblings[index + 1]) : "",
  };
}

export interface InsertionAnchors {
  afterBlockId?: string | null;
  beforeBlockId?: string | null;
  parentBlockId?: string | null;
  targetBlockId?: string;
  blockType?: string;
}

const containerChildren = new Map<string, readonly string[]>([
  ["bulletList", ["listItem"]],
  ["orderedList", ["listItem"]],
  ["taskList", ["taskItem"]],
  ["columnList", ["column"]],
  ["table", ["tableRow"]],
  ["tableRow", ["tableCell", "tableHeader"]],
]);

const generalContainers = new Set([
  "blockquote", "listItem", "taskItem", "callout", "toggle", "column", "tableCell", "tableHeader",
]);

export function insertionContext(tree: BlockTree, anchors: InsertionAnchors, append: boolean) {
  const { afterBlockId, beforeBlockId, parentBlockId, targetBlockId, blockType } = anchors;
  const empty = { before: "", after: "" };
  function around(siblings: readonly string[], index: number) {
    return { before: blockExcerpt(tree, siblings[index - 1]), after: blockExcerpt(tree, siblings[index]) };
  }

  if (parentBlockId !== undefined || beforeBlockId) {
    const parentId = parentBlockId === undefined && beforeBlockId
      ? blockPeers(tree, beforeBlockId).parent?.id
      : parentBlockId;
    const siblings = parentId ? tree.blocks[parentId]?.children : tree.root;
    if (!siblings || (targetBlockId && targetBlockId !== parentId
      && targetBlockId !== afterBlockId && targetBlockId !== beforeBlockId)) return empty;
    const after = afterBlockId === parentId ? null : afterBlockId;
    const preceding = after ? siblings.indexOf(after) : -1;
    const following = beforeBlockId ? siblings.indexOf(beforeBlockId) : -1;
    if ((after && preceding < 0) || (beforeBlockId && following < 0)) return empty;
    if (beforeBlockId) return !after || preceding + 1 === following ? around(siblings, following) : empty;
    return around(siblings, after ? preceding + 1 : append ? siblings.length : 0);
  }

  if (afterBlockId === null && !targetBlockId) return around(tree.root, append ? tree.root.length : 0);
  const anchor = afterBlockId ? tree.blocks[afterBlockId] : undefined;
  if (!anchor || (targetBlockId && targetBlockId !== afterBlockId)) return empty;
  const { parent, siblings } = blockPeers(tree, anchor.id);
  const allowedChildren = containerChildren.get(anchor.type);
  const isChild = blockType !== undefined && allowedChildren?.includes(blockType);
  const isPeer = blockType !== undefined && parent && containerChildren.get(parent.type)?.includes(blockType);
  // Patch descriptions use the parent for appends. setBlocks uses it for the first child.
  if (isChild && !isPeer) return around(anchor.children, append ? anchor.children.length : 0);
  const couldBeParent = allowedChildren || generalContainers.has(anchor.type) || anchor.children.length > 0;
  if (isChild || (!isPeer && couldBeParent)) return empty;
  const index = siblings.indexOf(anchor.id);
  return index < 0 ? empty : around(siblings, index + 1);
}
