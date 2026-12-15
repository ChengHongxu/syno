import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button, IconButton, Tooltip, type ButtonProps } from "@syno/ui";
import type { CollectionView } from "./CollectionPane.tsx";
import { SAVED_VIEW_LAYOUTS, VIEW_LAYOUT_LABELS, type SavedViewSpec } from "./optionUtils.ts";
import styles from "./CollectionPane.module.css";

export function ToolButton({ title, label = title, children, ...props }: ButtonProps & { title: string; label?: string }) {
  return (
    <Tooltip label={title}>
      <IconButton size="sm" type="button" aria-label={title} className={styles.toolBtn} {...props}>
        {children}
        <span className={styles.toolLabel}>{label}</span>
      </IconButton>
    </Tooltip>
  );
}

interface DatabaseToolbarProps {
  views: SavedViewSpec[];
  activeViewId: string;
  onSelectView: (viewId: string) => void;
  onCreateView: (name: string, layout: CollectionView) => void;
  onRenameView: (viewId: string, name: string) => void;
  onDeleteView: (viewId: string) => void;
  children: ReactNode;
}

export function DatabaseToolbar({
  views,
  activeViewId,
  onSelectView,
  onCreateView,
  onRenameView,
  onDeleteView,
  children,
}: DatabaseToolbarProps) {
  const activeView = views.find((item) => item.id === activeViewId) ?? views[0];

  const [menu, setMenu] = useState<"create" | "manage" | null>(null);
  const [name, setName] = useState("");
  const [layout, setLayout] = useState<CollectionView>(activeView?.layout ?? "table");
  const [manageTarget, setManageTarget] = useState<SavedViewSpec | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const popoverAnchorRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (event: PointerEvent) => {
      if (popoverAnchorRef.current && !popoverAnchorRef.current.contains(event.target as Node)) {
        setMenu(null);
      }
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setMenu(null);
        addTriggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [menu]);

  function openManage(item: SavedViewSpec) {
    setManageTarget(item);
    setRenameDraft(item.name);
    setMenu("manage");
  }

  function saveRename() {
    if (!manageTarget) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    onRenameView(manageTarget.id, trimmed);
    setMenu(null);
    setManageTarget(null);
  }

  function deleteTargetView() {
    if (!manageTarget || views.length <= 1) return;
    onDeleteView(manageTarget.id);
    setMenu(null);
    setManageTarget(null);
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % views.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + views.length) % views.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = views.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const target = views[nextIndex];
    if (!target) return;
    onSelectView(target.id);
    setMenu(null);
    tabRefs.current[nextIndex]?.focus();
  }

  return (
    <div className={styles.topRow} data-testid="collection-toolbar">
      <div className={styles.viewBar}>
        <div
          className={styles.viewTabs}
          role="tablist"
          aria-label="数据库视图"
          data-scroll-x="true"
        >
          {views.map((item, idx) => {
            const active = item.id === activeView?.id;
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className={styles.viewTab}
                data-active={active ? "true" : undefined}
                data-view-id={item.id}
                data-view-layout={item.layout}
                title={`${item.name}（${VIEW_LAYOUT_LABELS[item.layout]}视图，再次点击或右键管理）`}
                onClick={() => {
                  if (active) {
                    openManage(item);
                  } else {
                    onSelectView(item.id);
                    setMenu(null);
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openManage(item);
                }}
                onKeyDown={(event) => handleTabKeyDown(event, idx)}
              >
                <ViewTypeIcon layout={item.layout} />
                <span className={styles.viewTabLabel}>{item.name}</span>
              </button>
            );
          })}
        </div>

        <div ref={popoverAnchorRef} className={styles.anchor}>
          <button
            ref={addTriggerRef}
            type="button"
            className={styles.addViewBtn}
            aria-label="新建视图"
            title="新建视图"
            aria-expanded={menu === "create"}
            aria-haspopup="dialog"
            data-testid="add-view-btn"
            onClick={() => {
              setName("");
              setLayout(activeView?.layout ?? "table");
              setManageTarget(null);
              setMenu(menu === "create" ? null : "create");
            }}
          >
            <PlusViewIcon />
          </button>

          {menu === "create" && (
            <form
              className={styles.viewMenu}
              role="dialog"
              aria-label="新建视图"
              onSubmit={(event) => {
                event.preventDefault();
                const trimmed = name.trim();
                if (!trimmed) return;
                onCreateView(trimmed, layout);
                setMenu(null);
              }}
            >
              <div className={styles.viewMenuTitle}>新建视图</div>
              <input
                autoFocus
                required
                className={styles.viewInput}
                aria-label="视图名称"
                placeholder="输入视图名称…"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <select
                className={styles.viewSelect}
                aria-label="视图布局"
                value={layout}
                onChange={(event) => setLayout(event.target.value as CollectionView)}
              >
                {SAVED_VIEW_LAYOUTS.map((l) => (
                  <option key={l} value={l}>
                    {VIEW_LAYOUT_LABELS[l]}
                  </option>
                ))}
              </select>
              <div className={styles.viewFormActions}>
                <Button type="button" variant="ghost" size="sm" onClick={() => setMenu(null)}>
                  取消
                </Button>
                <Button type="submit" variant="secondary" size="sm" disabled={!name.trim()}>
                  创建视图
                </Button>
              </div>
            </form>
          )}

          {menu === "manage" && manageTarget && (
            <form
              className={styles.viewMenu}
              role="dialog"
              aria-label={`管理视图「${manageTarget.name}」`}
              onSubmit={(event) => {
                event.preventDefault();
                saveRename();
              }}
            >
              <div className={styles.viewMenuTitle}>管理视图</div>
              <input
                autoFocus
                required
                className={styles.viewInput}
                aria-label="重命名视图"
                placeholder="视图名称…"
                value={renameDraft}
                onChange={(event) => setRenameDraft(event.target.value)}
              />
              <div className={styles.viewFormActions}>
                {views.length > 1 && (
                  <Button type="button" variant="danger" size="sm" onClick={deleteTargetView}>
                    删除视图
                  </Button>
                )}
                <Button type="submit" variant="secondary" size="sm" disabled={!renameDraft.trim()}>
                  保存
                </Button>
              </div>
            </form>
          )}
        </div>
      </div>

      <div className={styles.tools}>{children}</div>
    </div>
  );
}

/* ------------------------------ 14px 视图类型单色 SVG 图标 ------------------------------ */

const TAB_ICON = {
  width: 14,
  height: 14,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.9,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

function ViewTypeIcon({ layout }: { layout: CollectionView }) {
  if (layout === "table") {
    return (
      <svg {...TAB_ICON} className={styles.viewTabIcon}>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <line x1="3" y1="10" x2="21" y2="10" />
        <line x1="9" y1="10" x2="9" y2="20" />
      </svg>
    );
  }
  if (layout === "kanban") {
    return (
      <svg {...TAB_ICON} className={styles.viewTabIcon}>
        <rect x="3" y="3" width="7" height="18" rx="1" />
        <rect x="14" y="3" width="7" height="10" rx="1" />
      </svg>
    );
  }
  if (layout === "calendar") {
    return (
      <svg {...TAB_ICON} className={styles.viewTabIcon}>
        <rect x="3" y="4" width="18" height="17" rx="2" />
        <line x1="16" y1="2" x2="16" y2="6" />
        <line x1="8" y1="2" x2="8" y2="6" />
        <line x1="3" y1="10" x2="21" y2="10" />
      </svg>
    );
  }
  if (layout === "gallery") {
    return (
      <svg {...TAB_ICON} className={styles.viewTabIcon}>
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </svg>
    );
  }
  if (layout === "timeline") {
    return (
      <svg {...TAB_ICON} className={styles.viewTabIcon}>
        <line x1="3" y1="6" x2="14" y2="6" />
        <line x1="8" y1="12" x2="21" y2="12" />
        <line x1="5" y1="18" x2="17" y2="18" />
        <line x1="12" y1="3" x2="12" y2="21" strokeDasharray="2 2" />
      </svg>
    );
  }
  return (
    <svg {...TAB_ICON} className={styles.viewTabIcon}>
      <line x1="8" y1="6" x2="21" y2="6" />
      <line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <line x1="3" y1="6" x2="3.01" y2="6" />
      <line x1="3" y1="12" x2="3.01" y2="12" />
      <line x1="3" y1="18" x2="3.01" y2="18" />
    </svg>
  );
}

function PlusViewIcon() {
  return (
    <svg {...TAB_ICON}>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
