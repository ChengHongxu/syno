import { useCallback, useState, type ChangeEvent } from "react";
import type { BlockIdExport } from "@syno/editor";
import { callOp, SynoApiError } from "../../lib/api.ts";
import { getCachedDocMeta } from "../../lib/doc-cache.ts";
import { errText, type NavNode, type Notice } from "./types.ts";

type ShellNodeMeta = NavNode & { spaceId: string };

export function fetchShellNodeBatch(token: string, nodeIds: string[], fresh = false) {
  return callOp<{ nodes: ShellNodeMeta[]; ancestorsByNodeId?: Record<string, NavNode[]> }>(
    "node.getBatch", { nodeIds, includeAncestors: true }, token, { fresh },
  );
}

type ShellNodeRead =
  | { status: "ready"; node: ShellNodeMeta; ancestors: NavNode[] }
  | { status: "missing" }
  | { status: "retry"; cached: NavNode | null; error: unknown };

export async function readShellNode(token: string, nodeId: string): Promise<ShellNodeRead> {
  try {
    const { nodes: [node], ancestorsByNodeId } = await fetchShellNodeBatch(token, [nodeId], true);
    return node ? { status: "ready", node, ancestors: ancestorsByNodeId?.[nodeId] ?? [] } : { status: "missing" };
  } catch (error) {
    if (error instanceof SynoApiError && (error.status === 403 || error.status === 404)) return { status: "missing" };
    return { status: "retry", cached: getCachedDocMeta(nodeId), error };
  }
}

interface UseShellDocIOArgs {
  token: string;
  defaultSpaceId: string | null;
  activeNode: NavNode | null;
  activeNodeRecord: NavNode | null;
  activeHasChildren: boolean;
  nodes: NavNode[];
  selectNode: (node: NavNode) => void;
  setNotice: (notice: Notice | null) => void;
  setSingleExportOpen: (open: boolean) => void;
}

export function useShellDocIO({
  token,
  defaultSpaceId,
  activeNode,
  activeNodeRecord,
  activeHasChildren,
  nodes,
  selectNode,
  setNotice,
  setSingleExportOpen,
}: UseShellDocIOArgs) {
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const [progress, setProgress] = useState<string | null>(null);

  const exportDoc = useCallback(async (blockIds: BlockIdExport, includeSubpages = false) => {
    if (!activeNode || busy) return;
    setBusy("export");
    try {
      const { exportShellDoc } = await import("./useShellDocIO.ts");
      const descendants = includeSubpages && activeHasChildren ? nodes : undefined;
      await exportShellDoc(token, activeNode, blockIds, descendants, activeNodeRecord?.spaceId);
      setSingleExportOpen(false);
    } catch (e) {
      setNotice({ title: `导出失败：${errText(e)}` });
    } finally {
      setBusy(null);
    }
  }, [activeNode, busy, token, activeHasChildren, nodes, activeNodeRecord?.spaceId, setSingleExportOpen, setNotice]);

  const onPickFile = useCallback(async ({ target }: ChangeEvent<HTMLInputElement>, spaceId = defaultSpaceId) => {
    const file = target.files?.[0];
    target.value = "";
    if (!file || !spaceId || busy) return;
    setBusy("import");
    try {
      const { importShellMarkdown } = await import("./useShellDocIO.ts");
      const { node, notice } = await importShellMarkdown(file, spaceId, token);
      selectNode(node);
      setNotice(notice);
    } catch (err) {
      setNotice({ title: `导入「${file.name}」失败：${errText(err)}` });
    } finally {
      setBusy(null);
    }
  }, [defaultSpaceId, busy, token, selectNode, setNotice]);

  const onPickVault = useCallback(async ({ target }: ChangeEvent<HTMLInputElement>, spaceId = defaultSpaceId) => {
    const files = Array.from(target.files ?? []);
    target.value = "";
    const targetSpaceId = spaceId ?? defaultSpaceId;
    if (!files.length || !targetSpaceId || busy) return;
    setBusy("import");
    setNotice(null);
    try {
      const { importShellVault } = await import("./useShellDocIO.ts");
      const { node, notice } = await importShellVault(files, targetSpaceId, token, setProgress);
      if (node) selectNode(node);
      setNotice(notice);
    } catch (err) {
      setNotice({ title: `导入失败：${errText(err)}` });
    } finally {
      setProgress(null);
      setBusy(null);
    }
  }, [defaultSpaceId, busy, token, selectNode, setNotice]);

  return { busy, singleExporting: busy === "export", progress, exportDoc, onPickFile, onPickVault };
}
