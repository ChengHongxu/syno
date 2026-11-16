import { useState } from "react";
import styles from "./CollectionPane.module.css";
import TableView from "./TableView.tsx";
import KanbanView from "./KanbanView.tsx";
import ListView from "./ListView.tsx";

export type CollectionView = "table" | "kanban" | "list";

/**
 * 当前视图按集合记在 localStorage（拍板#5：本轮持久化用本地存储，
 * 视图级共享配置是 C 类 X-03，不做）。
 */
function viewKey(collectionId: string): string {
  return `syno:colview:${collectionId}`;
}

function loadView(collectionId: string): CollectionView {
  try {
    const v = localStorage.getItem(viewKey(collectionId));
    return v === "kanban" || v === "list" ? v : "table";
  } catch {
    return "table"; // 隐私模式 / 存储被禁：只是刷新后回到表格
  }
}

const VIEWS: { id: CollectionView; label: string }[] = [
  { id: "table", label: "表格" },
  { id: "kanban", label: "看板" },
  { id: "list", label: "列表" },
];

/**
 * 集合内容区：视图切换从顶栏下移到标题下方（D-13），
 * 状态也跟着下移，避免和外壳同改 Shell.tsx 的同一段。
 */
export default function CollectionPane({
  collectionId,
  token,
  onRecordsChanged,
}: {
  collectionId: string;
  token: string;
  onRecordsChanged: () => void;
}) {
  const [view, setView] = useState<CollectionView>(() => loadView(collectionId));

  function choose(next: CollectionView) {
    setView(next);
    try { localStorage.setItem(viewKey(collectionId), next); } catch { /* 存不进去就只是下次打开回到表格 */ }
  }

  return (
    <div className={styles.pane}>
      <div className={styles.viewTabs} role="tablist" aria-label="视图">
        {VIEWS.map((v) => (
          <button
            key={v.id}
            type="button"
            role="tab"
            className={styles.viewTab}
            aria-selected={view === v.id}
            onClick={() => choose(v.id)}
          >
            <ViewIcon id={v.id} />
            <span>{v.label}</span>
          </button>
        ))}
      </div>
      {view === "table" ? (
        <TableView collectionId={collectionId} token={token} />
      ) : view === "kanban" ? (
        <KanbanView collectionId={collectionId} token={token} onRecordsChanged={onRecordsChanged} />
      ) : (
        <ListView collectionId={collectionId} token={token} onRecordsChanged={onRecordsChanged} />
      )}
    </div>
  );
}

/** 20×20 类型图标（07 视图 tab 图标 20×20） */
function ViewIcon({ id }: { id: CollectionView }) {
  const common = { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  if (id === "table") {
    return (
      <svg {...common}>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <line x1="3" y1="10" x2="21" y2="10" />
        <line x1="9" y1="10" x2="9" y2="20" />
      </svg>
    );
  }
  if (id === "kanban") {
    return (
      <svg {...common}>
        <rect x="3" y="3" width="7" height="18" rx="1" />
        <rect x="14" y="3" width="7" height="10" rx="1" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <line x1="8" y1="6" x2="21" y2="6" />
      <line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <line x1="3" y1="6" x2="3.01" y2="6" />
      <line x1="3" y1="12" x2="3.01" y2="12" />
      <line x1="3" y1="18" x2="3.01" y2="18" />
    </svg>
  );
}
