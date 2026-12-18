import { Button, Tabs } from "@syno/ui";
import { Suspense, lazy, useMemo, useState } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { CheckSquareIcon, ExternalLinkIcon, SettingsIcon } from "../components/icons.tsx";
import type { ViewQueryProps } from "../editor/collection/CollectionPane.tsx";
import type { SavedViewSpec, OptionItem } from "../editor/collection/optionUtils.ts";
import type { CollectionPrincipal } from "../editor/collection/TableCell.tsx";
import { errText } from "../layout/shell/types.ts";
import { stableStringify } from "../lib/idb-cache.ts";
import { AppLink } from "../router/AppLink.tsx";
import { useOpQuery } from "../state/queryStore.ts";
import { toLocalYmd } from "./calendar-utils.ts";
import { findHomeTaskView, homeTaskFilters, HOME_TASK_VIEWS, type HomeTaskView } from "./home-task-filters.ts";
import { taskCollectionRoute } from "./task-collection-route.ts";
import { TaskBoardSetup } from "./TaskBoardSetup.tsx";
import { useJournalConfig, useTaskCollectionPage, type JournalActions } from "./useJournalData.ts";
import controls from "../layout/HomeControls.module.css";
import styles from "./HomeTaskBoard.module.css";

const KanbanView = lazy(() => import("../editor/collection/KanbanView.tsx"));
const ListView = lazy(() => import("../editor/collection/ListView.tsx"));

const NO_PRINCIPALS: CollectionPrincipal[] = [];
const noop = () => {};

export default function HomeTaskBoard({ token, onConfigure, onOpenRecord, onDispatchAgent }: Pick<JournalActions, "onOpenRecord" | "onDispatchAgent"> & {
  token: string;
  onConfigure: () => void;
}) {
  const config = useJournalConfig(token);
  const collectionId = config.data?.taskCollectionId;
  const statusId = config.data?.taskStatusFieldId;
  const dueId = config.data?.taskDueDateFieldId;
  const [view, setView] = useState<HomeTaskView>("board");
  const details = useTaskCollectionPage(token, collectionId);
  const principals = useOpQuery<{ principals: CollectionPrincipal[] }>("principal.list", {}, collectionId && view === "board" ? token : null);
  const saved = findHomeTaskView(details.data?.savedViews, view);
  const collectionRoute = taskCollectionRoute(config.data, saved?.id);
  const today = toLocalYmd();
  const fields = details.data?.fields;
  const status = view === "board" ? undefined : fields?.find(({ id }) => id === statusId);
  const savedKey = stableStringify(saved ?? null);
  const statusKey = stableStringify(status?.options ?? []);
  const statusType = status?.type;
  const query = useMemo<ViewQueryProps>(() => {
    const saved = JSON.parse(savedKey) as SavedViewSpec | null;
    const status = statusId && statusType ? { id: statusId, type: statusType, options: JSON.parse(statusKey) as OptionItem[] } : undefined;
    const { filters, combinator, fixedFilters } = homeTaskFilters(view, saved, status, dueId, today);
    return {
      filters, filterCombinator: combinator,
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

  return <section className={controls.section} aria-labelledby="home-tasks-title" data-testid="home-task-board">
    <h2 className={controls.sectionTitle} id="home-tasks-title"><CheckSquareIcon /> 任务</h2>
    {error ? <p className={styles.error} role="alert">{errText(error)} <Button size="sm" onClick={() => void (config.error ? config.refresh() : details.refresh())}>重试</Button></p>
      : !config.data || (collectionId && !details.data) ? <LoadingSkeleton label="正在读取任务数据库" />
      : !collectionId ? <TaskBoardSetup token={token} onConfigure={onConfigure} home />
      : <div className={`${controls.surface} ${controls.section}`}>
        <div className={controls.sectionHeader}>
          <Tabs aria-label="任务视图" options={HOME_TASK_VIEWS} value={view} onChange={setView} />
          <div className={controls.actions}>
            <Button type="button" variant="ghost" className={controls.tool} iconLeft={<SettingsIcon />} onClick={onConfigure}>配置</Button>
            {collectionRoute && <AppLink to={collectionRoute} className={controls.tool}><ExternalLinkIcon /> 全屏</AppLink>}
          </div>
        </div>
        <Suspense fallback={<LoadingSkeleton label="正在加载任务视图" />}>
          {view === "board" ? <KanbanView key={collectionId} {...common} principals={principals.data?.principals ?? NO_PRINCIPALS}
            groupField={saved?.groupBy ?? statusId ?? null} hideEmpty={saved?.hideEmpty} />
            : view === "today" && !dueId ? <p className={styles.message}>在任务数据库中添加日期属性后，即可查看今日到期任务。</p>
            : <ListView key={`${collectionId}-${view}`} {...common} />}
        </Suspense>
      </div>}
  </section>;
}
