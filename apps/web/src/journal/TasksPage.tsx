import { Button } from "@syno/ui";
import { useEffect, useSyncExternalStore } from "react";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { errText } from "../layout/shell/types.ts";
import { buildRouteHref, navigate, type Route } from "../router/router.ts";
import { getOpQuery } from "../state/queryStore.ts";
import type { JournalConfigView } from "./calendar-utils.ts";
import { taskCollectionRoute } from "./task-collection-route.ts";
import { TaskBoardSetup } from "./TaskBoardSetup.tsx";
import { useTaskCollectionPage, type TaskCollectionPage } from "./useJournalData.ts";
import styles from "./TasksPage.module.css";

export default function TasksPage({ token, route, active, onConfigure }: {
  token: string;
  route: Extract<Route, { kind: "tasks" }>;
  active: boolean;
  onConfigure: () => void;
}) {
  const configQuery = getOpQuery<JournalConfigView>("journal.getConfig", {}, token);
  const config = useSyncExternalStore(configQuery.subscribe, configQuery.getSnapshot);
  const binding = !config.loading && !config.error ? config.data : undefined;
  const aliasCollectionId = route.viewId === "today" ? binding?.taskCollectionId : undefined;
  const details = useTaskCollectionPage(token, aliasCollectionId);
  const target = aliasCollectionId && (details.loading || !details.data || details.error)
    ? undefined : taskCollectionRoute(binding, route.viewId, details.data?.savedViews);
  const href = target && buildRouteHref(target);
  useEffect(() => {
    // Subscribing can start revalidation after this render reads the cache.
    if (!active || !href || configQuery.getSnapshot() !== config) return;
    if (aliasCollectionId) {
      const current = getOpQuery<TaskCollectionPage>("collection.query", { collectionId: aliasCollectionId, limit: 1 }, token).getSnapshot();
      if (current.loading || current.error || current.data !== details.data) return;
    }
    navigate(href, { replace: true });
  }, [active, aliasCollectionId, config, configQuery, details, href, token]);

  if (href) return <LoadingSkeleton label="正在打开任务数据库" />;
  const error = config.error ?? (aliasCollectionId ? details.error : undefined);
  return <div className={styles.page} data-testid="journal-tasks-page">
    <h1>任务</h1>
    {error ? <p className={styles.error} role="alert">{errText(error)} <Button size="sm"
      onClick={() => void (config.error ? configQuery : details).refresh()}>重试</Button></p>
      : !binding || aliasCollectionId ? <LoadingSkeleton label="正在读取任务设置" />
      : <TaskBoardSetup token={token} onConfigure={onConfigure} />}
  </div>;
}
