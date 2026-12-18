export const HOME_WIDGETS = [
  { id: "greeting", label: "问候", enabled: true },
  { id: "today", label: "今日", enabled: true },
  { id: "recent", label: "最近编辑", enabled: true },
  { id: "tasks", label: "任务", enabled: true },
  { id: "inbox", label: "待我处理", enabled: true },
  { id: "agents", label: "Agent 动态", enabled: false },
] as const;

type HomeWidget = (typeof HOME_WIDGETS)[number]["id"];
export type HomeWidgets = Record<HomeWidget, boolean>;
const STORAGE_KEY = "syno.home.widgets";

export function readHomeWidgets(): HomeWidgets {
  const widgets = Object.fromEntries(HOME_WIDGETS.map(({ id, enabled }) => [id, enabled])) as HomeWidgets;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as Partial<HomeWidgets> | null;
    for (const { id } of HOME_WIDGETS) {
      const value = saved?.[id];
      if (typeof value === "boolean") widgets[id] = value;
    }
  } catch {
    // Use defaults if storage is unavailable or the value is invalid.
  }
  return widgets;
}

export function writeHomeWidgets(widgets: HomeWidgets): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(widgets)); } catch { /* keep the current session settings */ }
}
