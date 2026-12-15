import { useCallback, useMemo, useState } from "react";
import type { PresenceEntry } from "../../editor/EditorPane.tsx";
import { useWorkspacePresence } from "../../state/presenceStore.ts";

export function useShellPresence(token: string, activeNodeId: string | null) {
  const [collab, setCollab] = useState<{ nodeId: string | null; entries: PresenceEntry[] }>();
  const setCollabPresence = useCallback((entries: PresenceEntry[]) => {
    setCollab({ nodeId: activeNodeId, entries });
  }, [activeNodeId]);
  const httpPresence = useWorkspacePresence(token);

  const presence = useMemo(() => {
    const merged = new Map<string, PresenceEntry>();
    if (collab?.nodeId === activeNodeId) {
      for (const p of collab.entries) merged.set(p.principalId, p);
    }
    for (const p of httpPresence) {
      const existing = merged.get(p.principalId);
      if (!existing || p.activity === "editing") {
        merged.set(p.principalId, p);
      }
    }
    return [...merged.values()];
  }, [activeNodeId, collab, httpPresence]);

  return { presence, setCollabPresence };
}
