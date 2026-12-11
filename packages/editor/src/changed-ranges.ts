import type { Transaction } from "@tiptap/pm/state";

export function collectChangedRanges(tr: Transaction): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  for (let i = 0; i < tr.mapping.maps.length; i++) {
    const stepMap = tr.mapping.maps[i]!;
    const rest = tr.mapping.slice(i + 1);
    let hadMapRange = false;
    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      hadMapRange = true;
      const from = rest.map(newStart, -1);
      const to = rest.map(newEnd, 1);
      ranges.push({ from: Math.min(from, to), to: Math.max(from, to) });
    });
    if (!hadMapRange) {
      // 处理 AttrStep（setNodeAttribute）与 MarkStep 等 StepMap 为空的事务步
      const step = tr.steps[i] as { pos?: number; from?: number; to?: number } | undefined;
      if (step && typeof step.pos === "number") {
        const mappedPos = rest.map(step.pos, -1);
        ranges.push({ from: mappedPos, to: mappedPos + 1 });
      } else if (step && typeof step.from === "number" && typeof step.to === "number") {
        const from = rest.map(step.from, -1);
        const to = rest.map(step.to, 1);
        ranges.push({ from: Math.min(from, to), to: Math.max(from, to) });
      }
    }
  }
  return ranges;
}
