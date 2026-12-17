import { Button, toast } from "@syno/ui";
import { useState } from "react";
import { errText } from "../layout/shell/types.ts";
import { callOp } from "../lib/api.ts";
import styles from "./TasksPage.module.css";

export function TaskBoardSetup({ token, onConfigure, primary }: { token: string; onConfigure: () => void; primary?: boolean }) {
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
  return <div className={styles.setup}>
    <p>选择一个数据库来管理任务和到期日。</p>
    <div className={styles.controls}>
      <Button type="button" size="sm" variant={primary ? "primary" : "secondary"} loading={creating} onClick={() => void create()}>一键创建任务看板</Button>
      <Button type="button" size="sm" variant="ghost" onClick={onConfigure}>绑定已有数据库</Button>
    </div>
    {error && <p role="alert" className={styles.error}>{error}</p>}
  </div>;
}
