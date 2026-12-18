import { Badge, Button } from "@syno/ui";
import { LoadingSkeleton } from "../components/LoadingSkeleton.tsx";
import { SettingsIcon } from "../components/icons.tsx";
import CollectionPane from "../editor/collection/CollectionPane.tsx";
import { errText, type NavNode, type SpaceRow } from "../layout/shell/types.ts";
import { AppLink } from "../router/AppLink.tsx";
import { TaskBoardSetup } from "./TaskBoardSetup.tsx";
import { useJournalConfig, type JournalActions } from "./useJournalData.ts";
import styles from "./TasksPage.module.css";

const noop = () => {};

export default function TasksPage({ token, spaces, nodes, onConfigure, onOpenRecord, onDispatchAgent }: Pick<JournalActions, "onOpenRecord" | "onDispatchAgent"> & {
  token: string;
  spaces: SpaceRow[];
  nodes: NavNode[];
  onConfigure: () => void;
}) {
  const config = useJournalConfig(token);
  const collection = config.data?.taskCollectionId ? config.data : undefined;
  const space = spaces.find(({ id }) => id === collection?.taskCollectionSpaceId);
  const node = nodes.find(({ id }) => id === collection?.taskCollectionId);
  return <div className={styles.page} data-testid="journal-tasks-page">
    <header className={styles.header}>
      <div className={styles.controls}>
        {collection ? <span className={styles.context}>任务数据库</span> : <h1>任务</h1>}
        {space && <Badge>{space.name}</Badge>}
      </div>
      {collection && <div className={styles.controls}>
        <Button type="button" size="sm" variant="ghost" iconLeft={<SettingsIcon />} onClick={onConfigure}>切换数据库 / 配置</Button>
        <AppLink className={styles.link} to={collection.taskCollectionSpaceId
          ? { kind: "page", spaceId: collection.taskCollectionSpaceId, nodeId: collection.taskCollectionId! }
          : { kind: "shortPage", nodeId: collection.taskCollectionId! }}>打开原位置</AppLink>
      </div>}
    </header>
    {config.error ? <p className={styles.error} role="alert">{errText(config.error)} <Button size="sm" onClick={() => void config.refresh()}>重试</Button></p>
      : !config.data ? <LoadingSkeleton label="正在读取任务设置" />
      : !collection ? <TaskBoardSetup token={token} onConfigure={onConfigure} /> : (
        <CollectionPane key={collection.taskCollectionId} collectionId={collection.taskCollectionId!} token={token}
          title={collection.taskCollectionTitle ?? ""}
          nodeProps={node?.props} onRecordsChanged={noop} onOpenRecordFullPage={onOpenRecord}
          onDispatchAgent={(detail) => onDispatchAgent({ ...detail, spaceId: collection.taskCollectionSpaceId })} />
      )}
  </div>;
}
