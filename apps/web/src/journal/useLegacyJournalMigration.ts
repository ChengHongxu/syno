import { toast } from "@syno/ui";
import { useSyncExternalStore } from "react";
import { errText } from "../layout/shell/types.ts";
import { callOp, getOpScopeKey } from "../lib/api.ts";
import { getOpQuery } from "../state/queryStore.ts";
import type { JournalConfigView } from "./calendar-utils.ts";

const runningScopes = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function setMigrating(scope: string, running: boolean) {
  if (running) runningScopes.add(scope);
  else runningScopes.delete(scope);
  for (const listener of listeners) listener();
}

export function useLegacyJournalMigration(token: string) {
  const scope = getOpScopeKey(token);
  const migrating = useSyncExternalStore(subscribe, () => runningScopes.has(scope));

  async function migrate(collectionId?: string) {
    if (runningScopes.has(scope)) return;
    setMigrating(scope, true);
    try {
      const { config, migrated, skipped, cleanedFolders } = await callOp<{
        config: JournalConfigView;
        migrated: number;
        skipped: number;
        cleanedFolders: number;
      }>("journal.migrateLegacy", { collectionId }, token);
      getOpQuery<JournalConfigView>("journal.getConfig", {}, token).updateData(() => config);
      const result = `已迁入 ${migrated} 篇，清理 ${cleanedFolders} 个空目录`;
      if (skipped > 0) toast.warning(result, `跳过 ${skipped} 篇，原文保留在原处`);
      else toast.success(result);
      return config;
    } catch (error) {
      toast.error("旧版日记迁移失败", errText(error));
    } finally {
      setMigrating(scope, false);
    }
  }

  return { migrate, migrating };
}
