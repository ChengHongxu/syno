import { useOpQuery } from "../state/queryStore.ts";
import type { JournalConfigView } from "./calendar-utils.ts";

export function useJournalConfig(token: string | null) {
  return useOpQuery<JournalConfigView>("journal.getConfig", {}, token);
}
