import { useRef, useState, type ReactNode } from "react";
import { Button, IconButton, Tooltip, type ButtonProps } from "@syno/ui";
import type { CollectionView } from "./CollectionPane.tsx";
import styles from "./CollectionPane.module.css";

const layouts = { table: "表格", kanban: "看板", calendar: "日历", list: "列表" };
type LocalView = { id: string; layout: CollectionView; name: string };
const defaults: LocalView[] = (Object.keys(layouts) as CollectionView[]).map(layout => ({ id: layout, layout, name: layouts[layout] }));

export function ToolButton({ title, children, ...props }: ButtonProps & { title: string }) {
  return <Tooltip label={title}><IconButton size="sm" type="button" aria-label={title} {...props}>{children}</IconButton></Tooltip>;
}

interface DatabaseToolbarProps {
  collectionId: string;
  view: CollectionView;
  choose: (view: CollectionView) => void;
  icon: ButtonProps["iconLeft"];
  children: ReactNode;
}

export function DatabaseToolbar({ collectionId, view, choose, icon, children }: DatabaseToolbarProps) {
  const key = `syno:local-views:${collectionId}`;
  const [saved, setSaved] = useState<{ items: LocalView[]; selected?: string }>(() => {
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? "null");
      if (Array.isArray(value?.items) && value.items.every((item: LocalView) => item && Object.hasOwn(layouts, item.layout) && typeof item.name === "string" && typeof item.id === "string")) return value;
    } catch { /* storage unavailable */ }
    return { items: [] };
  });
  const [menu, setMenu] = useState<"views" | "create" | null>(null);
  const [name, setName] = useState("");
  const [layout, setLayout] = useState(view);
  const trigger = useRef<HTMLButtonElement>(null);
  const entries = [...defaults, ...saved.items];
  const selected = entries.find(item => item.id === saved.selected && item.layout === view) ?? defaults.find(item => item.layout === view)!;
  function select(item: LocalView, items = saved.items) {
    const next = { items, selected: item.id };
    setSaved(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* storage unavailable */ }
    choose(item.layout);
    setMenu(null);
    trigger.current?.focus();
  }
  return <div className={styles.topRow} data-testid="collection-toolbar">
    <div className={styles.anchor} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setMenu(null); }} onKeyDown={event => {
      if (event.key === "Escape") { setMenu(null); trigger.current?.focus(); }
    }}>
      <Button ref={trigger} type="button" variant="ghost" aria-label={`视图：${selected.name}`} aria-expanded={!!menu} aria-haspopup="listbox" onClick={() => setMenu(menu ? null : "views")}>
        {icon} {selected.name} ⌄
      </Button>
      {menu === "views" && <div className={styles.viewMenu}>
        <div role="listbox" aria-label="视图">{entries.map(item => <Button type="button" variant="ghost" role="option" aria-selected={item.id === selected.id} key={item.id} onClick={() => select(item)}>{item.name}</Button>)}</div>
        <Button type="button" variant="ghost" onClick={() => { setName(""); setLayout(view); setMenu("create"); }}>＋ 新建视图</Button>
      </div>}
      {menu === "create" && <form className={styles.viewMenu} onSubmit={event => {
        event.preventDefault();
        if (!name.trim()) return;
        const item = { id: crypto.randomUUID(), layout, name: name.trim() };
        select(item, [...saved.items, item]);
      }}>
        <input autoFocus required aria-label="本机视图名称" placeholder="本机视图名称" value={name} onChange={event => setName(event.target.value)} />
        <select aria-label="视图布局" value={layout} onChange={event => setLayout(event.target.value as CollectionView)}>{defaults.map(item => <option key={item.id} value={item.layout}>{item.name}</option>)}</select>
        <Button type="submit" disabled={!name.trim()}>创建视图</Button>
      </form>}
    </div>
    <div className={styles.tools}>{children}</div>
  </div>;
}
