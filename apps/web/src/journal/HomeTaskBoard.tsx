import { Button, Tabs } from "@syno/ui";
import { Suspense, lazy, useMemo, useState } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import type { ViewQueryProps } from "../editor/collection/CollectionPane.tsx";
import { extractFiltersFromView, type QueryFilters } from "../editor/collection/FilterPanel.tsx";
import type { SavedViewSpec, OptionItem } from "../editor/collection/optionUtils.ts";
import type { CollectionPrincipal } from "../editor/collection/TableCell.tsx";
import { errText } from "../layout/shell/types.ts";
import { stableStringify } from "../lib/idb-cache.ts";
import { AppLink } from "../router/AppLink.tsx";
import { useOpQuery } from "../state/queryStore.ts";
import { completionOptions, toLocalYmd } from "./calendar-utils.ts";
import { TaskBoardSetup } from "./TaskBoardSetup.tsx";
import { useJournalConfig, type JournalActions, type TaskCollectionPage } from "./useJournalData.ts";
import styles from "./HomeTaskBoard.module.css";

const KanbanView = lazy(() => import("../editor/collection/KanbanView.tsx"));
const ListView = lazy(() => import("../editor/collection/ListView.tsx"));

const VIEWS = [{ value: "board", label: "看板" }, { value: "open", label: "全部待办" }, { value: "today", label: "今日到期" }] as const;
const NO_PRINCIPALS: CollectionPrincipal[] = [];
const noop = () => {};
type View = (typeof VIEWS)[number]["value"];

export default function HomeTaskBoard({ token, onConfigure, onOpenRecord, onDispatchAgent }: Pick<JournalActions, "onOpenRecord" | "onDispatchAgent"> & {
  token: string;
  onConfigure: () => void;
}) {
  const config = useJournalConfig(token);
  const collectionId = config.data?.taskCollectionId;
  const statusId = config.data?.taskStatusFieldId;
  const dueId = config.data?.taskDueDateFieldId;
  const [view, setView] = useState<View>("board");
  const details = useOpQuery<TaskCollectionPage>("collection.query", { collectionId, limit: 1 }, collectionId ? token : null);
  const principals = useOpQuery<{ principals: CollectionPrincipal[] }>("principal.list", {}, collectionId && view === "board" ? token : null);
  const saved = useMemo(() => {
    const views = details.data?.savedViews ?? [];
    const layout = view === "board" ? "kanban" : "list";
    const name = VIEWS.find(({ value }) => value === view)?.label;
    return views.find((entry) => entry.layout === layout && (entry.id === view || entry.name === name))
      ?? (view === "board" ? views.find((entry) => entry.layout === layout) : undefined);
  }, [details.data?.savedViews, view]);
  const today = toLocalYmd();
  const fields = details.data?.fields;
  const status = view === "board" ? undefined : fields?.find(({ id }) => id === statusId);
  const savedKey = stableStringify(saved ?? null);
  const statusKey = stableStringify(status?.options ?? []);
  const statusType = status?.type;
  const query = useMemo<ViewQueryProps>(() => {
    const saved = JSON.parse(savedKey) as SavedViewSpec | null;
    const { filters, combinator } = extractFiltersFromView(saved ?? { id: view, layout: view === "board" ? "kanban" : "list", name: "" });
    const fixedFilters: QueryFilters = [];
    if (view !== "board") {
      if (statusId && statusType) {
        const { completed } = completionOptions({ type: statusType, options: JSON.parse(statusKey) as OptionItem[] });
        if (completed.length) fixedFilters.push({ field: statusId, op: "not_in", value: completed.map(({ label }) => label) });
      }
      if (view === "today" && dueId) fixedFilters.push({ field: dueId, op: "eq", value: today });
    }
    return {
      filters: filters.map((rule) => rule.value === "$today" ? { ...rule, value: today } : rule), filterCombinator: combinator,
      fixedFilters, sorts: saved?.sorts ?? (view === "open" && dueId ? [{ field: dueId, dir: "asc" }] : []),
      visibleFields: saved?.visibleFields, onSorts: noop, searchQuery: "", createdEvent: null, schemaVersion: 0, onFields: noop,
    };
  }, [savedKey, statusKey, statusType, statusId, dueId, today, view]);
  const error = config.error ?? details.error;
  const common = {
    ...query,
    initialFields: fields,
    token,
    collectionId: collectionId ?? "",
    onOpenRecordFullPage: onOpenRecord,
    onDispatchAgent: (detail: Parameters<JournalActions["onDispatchAgent"]>[0]) =>
      onDispatchAgent({ ...detail, spaceId: config.data?.taskCollectionSpaceId }),
  };

  return <section className={styles.section} aria-label="任务" data-testid="home-task-board">
    <div className={styles.header}>
      <div className={styles.controls}>
        <h2>任务</h2>
        {collectionId && <Tabs aria-label="任务视图" options={VIEWS} value={view} onChange={setView} />}
      </div>
      <div className={styles.controls}>
        <Button type="button" variant="ghost" size="sm" onClick={onConfigure}>配置</Button>
        <AppLink to={{ kind: "tasks", viewId: saved?.id }} className={styles.link}>全屏打开 →</AppLink>
      </div>
    </div>
    {error ? <p className={styles.error} role="alert">{errText(error)} <Button size="sm" onClick={() => void (config.error ? config.refresh() : details.refresh())}>重试</Button></p>
      : !config.data || (collectionId && !details.data) ? <LoadingSkeleton label="正在读取任务数据库" />
      : !collectionId ? <TaskBoardSetup token={token} onConfigure={onConfigure} />
      : <Suspense fallback={<LoadingSkeleton label="正在加载任务视图" />}>{view === "board" ? <KanbanView key={collectionId} {...common} principals={principals.data?.principals ?? NO_PRINCIPALS}
        groupField={saved?.groupBy ?? statusId ?? null} hideEmpty={saved?.hideEmpty} />
      : view === "today" && !dueId ? <p className={styles.message}>在任务数据库中添加日期属性后，即可查看今日到期任务。</p>
      : <ListView key={`${collectionId}-${view}`} {...common} />}</Suspense>}
  </section>;
}
