import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Button, IconButton, Tooltip, type ButtonProps } from "@syno/ui";
import type { CollectionView } from "./CollectionPane.tsx";
import styles from "./CollectionPane.module.css";

const layouts: Record<CollectionView, string> = {
  table: "表格",
  kanban: "看板",
  calendar: "日历",
  list: "列表",
};

type LocalView = { id: string; layout: CollectionView; name: string };

const defaults: LocalView[] = (Object.keys(layouts) as CollectionView[]).map((layout) => ({
  id: layout,
  layout,
  name: layouts[layout],
}));

const defaultIds = new Set(defaults.map((item) => item.id));

export function ToolButton({ title, children, ...props }: ButtonProps & { title: string }) {
  return (
    <Tooltip label={title}>
      <IconButton size="sm" type="button" aria-label={title} {...props}>
        {children}
      </IconButton>
    </Tooltip>
  );
}

interface DatabaseToolbarProps {
  collectionId: string;
  view: CollectionView;
  choose: (view: CollectionView) => void;
  children: ReactNode;
}

export function DatabaseToolbar({ collectionId, view, choose, children }: DatabaseToolbarProps) {
  const key = `syno:local-views:${collectionId}`;
  const [saved, setSaved] = useState<{ items: LocalView[]; selected?: string }>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? "null");
      if (
        Array.isArray(value?.items) &&
        value.items.every(
          (item: LocalView) =>
            item &&
            Object.hasOwn(layouts, item.layout) &&
            typeof item.name === "string" &&
            typeof item.id === "string",
        )
      ) {
        return value;
      }
    } catch {
      /* storage unavailable */
    }
    return { items: [] };
  });

  const [menu, setMenu] = useState<"create" | "manage" | null>(null);
  const [name, setName] = useState("");
  const [layout, setLayout] = useState<CollectionView>(view);
  const [manageTarget, setManageTarget] = useState<LocalView | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const addTriggerRef = useRef<HTMLButtonElement>(null);
  const popoverAnchorRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const entries = [...defaults, ...saved.items];
  const selected =
    entries.find((item) => item.id === saved.selected && item.layout === view) ??
    defaults.find((item) => item.layout === view)!;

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

  function persist(next: { items: LocalView[]; selected?: string }) {
    setSaved(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch {
      /* storage unavailable */
    }
  }

  function select(item: LocalView, items = saved.items) {
    persist({ items, selected: item.id });
    choose(item.layout);
    setMenu(null);
  }

  function openManage(item: LocalView) {
    setManageTarget(item);
    setRenameDraft(item.name);
    setMenu("manage");
  }

  function saveRename() {
    if (!manageTarget) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    const nextItems = saved.items.map((item) =>
      item.id === manageTarget.id ? { ...item, name: trimmed } : item,
    );
    persist({ items: nextItems, selected: saved.selected });
    setMenu(null);
    setManageTarget(null);
  }

  function deleteCustomView() {
    if (!manageTarget) return;
    const nextItems = saved.items.filter((item) => item.id !== manageTarget.id);
    const fallback = defaults[0]!;
    if (selected.id === manageTarget.id) {
      select(fallback, nextItems);
    } else {
      persist({ items: nextItems, selected: saved.selected });
      setMenu(null);
    }
    setManageTarget(null);
  }

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = -1;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % entries.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + entries.length) % entries.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = entries.length - 1;
    if (nextIndex < 0) return;
    event.preventDefault();
    const target = entries[nextIndex];
    if (!target) return;
    select(target);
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
          {entries.map((item, idx) => {
            const active = item.id === selected.id;
            const isCustom = !defaultIds.has(item.id);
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
                title={isCustom ? `${item.name}（再次点击或右键管理）` : `${item.name}视图`}
                onClick={() => {
                  if (active && isCustom) {
                    openManage(item);
                  } else {
                    select(item);
                  }
                }}
                onContextMenu={(event) => {
                  if (!isCustom) return;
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
              setLayout(view);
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
                const item: LocalView = {
                  id: crypto.randomUUID(),
                  layout,
                  name: trimmed,
                };
                select(item, [...saved.items, item]);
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
                {defaults.map((item) => (
                  <option key={item.id} value={item.layout}>
                    {item.name}
                  </option>
                ))}
              </select>
              <div className={styles.viewFormActions}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setMenu(null)}
                >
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
              <div className={styles.viewMenuTitle}>管理自定义视图</div>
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
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  onClick={deleteCustomView}
                >
                  删除视图
                </Button>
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
