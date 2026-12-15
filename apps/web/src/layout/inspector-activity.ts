const PROPERTY_EDIT_WINDOW_MS = 5 * 60 * 1000;

interface ActivityEntry {
  op: string;
  nodeId: string | null;
  principalId: string;
  createdAt: string;
}

export type InspectorActivity<T> =
  | { kind: "entry"; entry: T }
  | { kind: "group"; entries: [T, T, ...T[]]; startedAt: string; endedAt: string };

/** Collapse contiguous property edits within one five-minute span, retaining the input order. */
export function aggregateInspectorActivity<T extends ActivityEntry>(entries: readonly T[]): InspectorActivity<T>[] {
  const activity: InspectorActivity<T>[] = [];
  for (const entry of entries) {
    const previous = activity.at(-1);
    if (previous && entry.op === "node.updateProps") {
      const first = previous.kind === "group" ? previous.entries[0] : previous.entry;
      if (first.op === entry.op && first.principalId === entry.principalId && first.nodeId === entry.nodeId) {
        const startedAt = previous.kind === "group" ? previous.startedAt : first.createdAt;
        const endedAt = previous.kind === "group" ? previous.endedAt : first.createdAt;
        const start = Date.parse(startedAt);
        const end = Date.parse(endedAt);
        const time = Date.parse(entry.createdAt);
        if (Math.max(time, end) - Math.min(time, start) <= PROPERTY_EDIT_WINDOW_MS) {
          const nextStart = time < start ? entry.createdAt : startedAt;
          const nextEnd = time > end ? entry.createdAt : endedAt;
          if (previous.kind === "group") {
            previous.entries.push(entry);
            previous.startedAt = nextStart;
            previous.endedAt = nextEnd;
          } else {
            activity[activity.length - 1] = {
              kind: "group",
              entries: [first, entry],
              startedAt: nextStart,
              endedAt: nextEnd,
            };
          }
          continue;
        }
      }
    }
    activity.push({ kind: "entry", entry });
  }
  return activity;
}
