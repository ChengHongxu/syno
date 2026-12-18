import { Button, toast } from "@syno/ui";
import { useState } from "react";
import { TableIcon } from "../components/icons.tsx";
import { PlusIcon } from "../layout/shell/icons.tsx";
import controls from "../layout/HomeControls.module.css";
import { errText } from "../layout/shell/types.ts";
import { callOp } from "../lib/api.ts";
import styles from "./TaskBoardSetup.module.css";

export function TaskBoardSetup({ token, onConfigure, home }: { token: string; onConfigure: () => void; home?: boolean }) {
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  async function create() {
    if (creating) return;
    setCreating(true);
    setError(undefined);
    try {
      await callOp("journal.initTaskBoard", {}, token);
      toast.success("已创建任务数据库");
    } catch (error) {
      setError(errText(error));
    } finally {
      setCreating(false);
    }
  }
  return <div className={styles.setup} data-home={home || undefined}>
    <div className={styles.guide}>
      <p>{home ? "绑定或创建一个任务数据库，在首页直接管理待办与到期日。" : "选择一个数据库来管理任务和到期日。"}</p>
      <div className={styles.controls}>
        <Button type="button" size="sm" variant={home ? "secondary" : "primary"} className={home ? controls.action : undefined}
          iconLeft={home ? <PlusIcon /> : undefined} loading={creating} onClick={() => void create()}>一键创建任务看板</Button>
        <Button type="button" size="sm" variant="ghost" className={home ? controls.action : undefined}
          iconLeft={home ? <TableIcon /> : undefined} onClick={onConfigure}>绑定已有数据库</Button>
      </div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
    </div>
    {home && <div className={styles.preview} aria-hidden="true">
      <span><i /><i /></span><span><i /></span><span><i /><i /></span>
    </div>}
  </div>;
}
