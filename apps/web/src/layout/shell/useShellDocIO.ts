import { useCallback, useState } from "react";
import type { ChangeEvent } from "react";
import type { BlockIdExport } from "@syno/editor";
import {
  capItems,
  collectDescendantDocs,
  describeWarning,
  errText,
  type NavNode,
  type Notice,
} from "./types.ts";

interface UseShellDocIOArgs {
  token: string;
  defaultSpaceId: string | null;
  activeNode: NavNode | null;
  activeNodeRecord: NavNode | null;
  activeHasChildren: boolean;
  liveTitle: string | null;
  nodes: NavNode[];
  refreshNodes: () => void;
  selectNode: (node: NavNode, historyMode?: "push" | "replace" | "none") => void;
  setNotice: (notice: Notice | null) => void;
  setSingleExportOpen: (open: boolean) => void;
}

/**
 * Markdown 导出 / 单文件导入 / Obsidian Vault 目录导入。
 * 所有调用均按需动态 import `lib/doc-io.ts`，不将其拖入首屏 chunk。
 */
export function useShellDocIO({
  token,
  defaultSpaceId,
  activeNode,
  activeNodeRecord,
  activeHasChildren,
  liveTitle,
  nodes,
  refreshNodes,
  selectNode,
  setNotice,
  setSingleExportOpen,
}: UseShellDocIOArgs) {
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const [singleExporting, setSingleExporting] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);

  const exportDoc = useCallback(
    async (blockIds: BlockIdExport, includeSubpages = false) => {
      if (!activeNode || busy || singleExporting) return;
      setBusy("export");
      setSingleExporting(true);
      try {
        const { downloadMarkdown, exportMarkdown } = await import("../../lib/doc-io.ts");
        const root = await exportMarkdown(activeNode.id, token, blockIds);
        const rootTitle = liveTitle ?? activeNode.title ?? root.title;
        const descendants =
          includeSubpages && activeHasChildren
            ? collectDescendantDocs(nodes, activeNode.id, activeNodeRecord?.spaceId)
            : [];
        if (descendants.length > 0) {
          const rootHeading = `# ${rootTitle || "无标题"}`;
          const sections: string[] = [
            root.markdown.trim() ? `${rootHeading}\n\n${root.markdown}` : rootHeading,
          ];
          for (const { node: child, depth } of descendants) {
            const childRes = await exportMarkdown(child.id, token, blockIds);
            const hashes = "#".repeat(Math.min(6, depth + 1));
            const childTitle = childRes.title || child.title || "无标题";
            sections.push(
              childRes.markdown.trim()
                ? `${hashes} ${childTitle}\n\n${childRes.markdown}`
                : `${hashes} ${childTitle}`,
            );
          }
          downloadMarkdown(rootTitle, sections.join("\n\n---\n\n"));
        } else {
          downloadMarkdown(rootTitle, root.markdown);
        }
        setSingleExportOpen(false);
      } catch (e) {
        setNotice({ title: `导出失败：${errText(e)}` });
      } finally {
        setSingleExporting(false);
        setBusy(null);
      }
    },
    [
      activeNode,
      busy,
      singleExporting,
      token,
      liveTitle,
      activeHasChildren,
      nodes,
      activeNodeRecord?.spaceId,
      setSingleExportOpen,
      setNotice,
    ],
  );

  const onPickFile = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file || !defaultSpaceId || busy) return;

      setBusy("import");
      try {
        const { importMarkdown } = await import("../../lib/doc-io.ts");
        const { node, warnings } = await importMarkdown(file, defaultSpaceId, token);
        refreshNodes();
        selectNode({ ...node, spaceId: defaultSpaceId });
        setNotice(
          warnings.length > 0
            ? {
                title: `已导入「${node.title || file.name}」，但有 ${warnings.length} 类写法没能完整转换`,
                items: capItems(warnings.map(describeWarning)),
              }
            : null,
        );
      } catch (err) {
        setNotice({ title: `导入「${file.name}」失败：${errText(err)}` });
      } finally {
        setBusy(null);
      }
    },
    [defaultSpaceId, busy, token, refreshNodes, selectNode, setNotice],
  );

  const onPickVault = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files ?? []);
      e.target.value = "";
      if (files.length === 0 || !defaultSpaceId || busy) return;

      setBusy("import");
      setNotice(null);
      try {
        const { importVault } = await import("../../lib/doc-io.ts");
        const result = await importVault(files, defaultSpaceId, token, (done, total) => {
          setProgress(`导入中 ${done}/${total}`);
        });
        refreshNodes();
        const first = result.imported[0];
        if (first) selectNode({ id: first.id, title: first.title, type: "doc", spaceId: defaultSpaceId });

        const parts = [`导入 ${result.imported.length} 篇`];
        if (result.skipped.length > 0) parts.push(`跳过 ${result.skipped.length} 个`);
        if (result.warned.length > 0) parts.push(`${result.warned.length} 篇有写法没能完整转换`);
        const items = [
          ...result.skipped.map((s) => `跳过 ${s.path}：${s.reason}`),
          ...result.warned.map((w) => `${w.path}：${w.warnings.map((x) => x.message + (x.count > 1 ? `（${x.count} 处）` : "")).join("；")}`),
        ];
        setNotice({
          title: parts.join("，"),
          items: items.length > 0 ? capItems(items) : undefined,
          hint: result.warned.length > 0 ? "单独导入某篇可以看到每类问题的修改建议" : undefined,
        });
      } catch (err) {
        setNotice({ title: `导入失败：${errText(err)}` });
      } finally {
        setProgress(null);
        setBusy(null);
      }
    },
    [defaultSpaceId, busy, token, refreshNodes, selectNode, setNotice],
  );

  return { busy, singleExporting, progress, exportDoc, onPickFile, onPickVault };
}
