import { normalizeBlockProvenance, type Block, type BlockTree } from "@syno/blocks";
import { canonicalJson, sha256Hex } from "@syno/shared";

export function hashCanonicalBlock(block: Block, parentId: string | null = null): string {
  return sha256Hex(canonicalJson({
    id: block.id,
    parentId,
    type: block.type,
    content: block.content,
    props: block.props,
    children: block.children,
    lastEdit: block.lastEdit || block.author,
    provenance: normalizeBlockProvenance(block.provenance) ?? null,
  }));
}

export function computeBlockHashes(tree: BlockTree): Record<string, string> {
  const parents = new Map<string, string>();
  for (const block of Object.values(tree.blocks)) {
    for (const childId of block.children) parents.set(childId, block.id);
  }
  return Object.fromEntries(Object.entries(tree.blocks).map(([id, block]) => [id, hashCanonicalBlock(block, parents.get(id))]));
}

export function mergeBlockTrees(
  base: { root: string[]; blockHashes: Record<string, string> },
  live: BlockTree,
  incoming: BlockTree,
  incomingHashes = computeBlockHashes(incoming),
): { doc: BlockTree; conflicts: string[] } {
  const liveHashes = computeBlockHashes(live);
  const conflicts = new Set<string>();
  const blocks: Record<string, Block> = Object.create(null);
  for (const id of new Set([...Object.keys(base.blockHashes), ...Object.keys(live.blocks), ...Object.keys(incoming.blocks)])) {
    const baseHash = base.blockHashes[id];
    const liveHash = liveHashes[id];
    const incomingHash = incomingHashes[id];
    const changed = incomingHash !== baseHash;
    const acceptIncoming = changed && liveHash === baseHash;
    if (changed && !acceptIncoming && liveHash !== incomingHash) conflicts.add(id);
    const block = acceptIncoming ? incoming.blocks[id] : live.blocks[id];
    if (block) blocks[id] = structuredClone(block);
  }

  const children = new Set<string>();
  for (const block of Object.values(blocks)) {
    block.children = block.children.filter((id) => Boolean(blocks[id]));
    for (const id of block.children) {
      if (children.has(id)) conflicts.add(id);
      children.add(id);
    }
  }

  const isRoot = (id: string) => Boolean(blocks[id]) && !children.has(id);
  const baseOrder = base.root.filter(isRoot);
  const baseIds = new Set(baseOrder);
  const liveOrder = live.root.filter((id) => baseIds.has(id));
  const incomingOrder = incoming.root.filter((id) => baseIds.has(id));
  const liveReordered = canonicalJson(liveOrder) !== canonicalJson(baseOrder);
  const incomingReordered = canonicalJson(incomingOrder) !== canonicalJson(baseOrder);
  if (liveReordered && incomingReordered && canonicalJson(liveOrder) !== canonicalJson(incomingOrder)) {
    for (const id of baseOrder) conflicts.add(id);
  }
  const [primary, secondary] = !liveReordered && incomingReordered
    ? [incoming.root, live.root] : [live.root, incoming.root];
  const root = primary.filter(isRoot);
  for (const [index, id] of secondary.entries()) {
    if (!isRoot(id) || root.includes(id)) continue;
    const previous = secondary.slice(0, index).findLast((anchor) => root.includes(anchor));
    const next = secondary.slice(index + 1).find((anchor) => root.includes(anchor));
    const position = previous !== undefined ? root.indexOf(previous) + 1
      : next !== undefined ? root.indexOf(next) : root.length;
    root.splice(position, 0, id);
  }
  for (const id of Object.keys(blocks)) if (isRoot(id) && !root.includes(id)) root.push(id);

  const reachable: Record<string, Block> = Object.create(null);
  const pending = [...root];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (reachable[id]) continue;
    const block = blocks[id]!;
    reachable[id] = block;
    pending.push(...block.children);
  }
  const disconnected = Object.keys(blocks).filter((id) => !reachable[id]);
  if (disconnected.length > 0 || [...conflicts].some((id) => children.has(id) && !live.blocks[id])) {
    // A structurally invalid merge must leave the live tree intact.
    return { doc: live, conflicts: [...new Set([...conflicts, ...disconnected])] };
  }
  if (Object.values(blocks).reduce((count, block) => count + block.children.length, 0) + root.length !== Object.keys(blocks).length) {
    return { doc: live, conflicts: [...conflicts] };
  }
  return { doc: { version: 1, root, blocks: reachable }, conflicts: [...conflicts] };
}
