/**
 * 零依赖的当前文档导出快照注册表。
 *
 * 由活跃的非嵌入 EditorPane 注册 `getHTML` 回调，供 SinglePageExportModal 在
 * 用户选择「独立网页 (.html)」或「PDF（打印导出）」时按需读取，避免把编辑器
 * 模块静态耦合进导出弹窗或首屏包。
 */
export interface ActiveDocSnapshot {
  title: string;
  bodyHtml: string;
  font?: "sans" | "serif" | "mono";
}

type SnapshotGetter = () => ActiveDocSnapshot | null;

let activeGetter: SnapshotGetter | null = null;

export function registerActiveDocExporter(getter: SnapshotGetter): () => void {
  activeGetter = getter;
  return () => {
    if (activeGetter === getter) {
      activeGetter = null;
    }
  };
}

export function getActiveDocSnapshot(): ActiveDocSnapshot | null {
  try {
    return activeGetter ? activeGetter() : null;
  } catch {
    return null;
  }
}
