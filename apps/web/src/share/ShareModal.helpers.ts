import { formatWorkspaceActorCounts } from "../lib/domain-labels.ts";
import type { ShareAnchorRect } from "./ShareModal.tsx";

export function formatShareActorCounts(rows: ReadonlyArray<{ kind: "human" | "agent" | "service" }>) {
  return formatWorkspaceActorCounts(
    rows.filter((row) => row.kind === "human").length,
    rows.filter((row) => row.kind === "agent").length,
  );
}

export function getSharePopoverPlacement(
  anchor: Pick<ShareAnchorRect, "top" | "bottom"> & { rightInset: number },
  width: number,
  height: number,
) {
  if (width <= 640) return undefined;
  const gutter = 12;
  const gap = 6;
  const popupWidth = Math.min(460, width - 2 * gutter);
  const right = Math.max(gutter, Math.min(anchor.rightInset, width - popupWidth - gutter));
  const farEdge = Math.max(gutter, height - gutter);
  const top = Math.min(farEdge, Math.max(gutter, anchor.bottom + gap));
  const bottom = Math.min(farEdge, Math.max(gutter, height - anchor.top + gap));
  const availableBelow = Math.max(0, height - top - gutter);
  const availableAbove = Math.max(0, height - bottom - gutter);
  if (availableBelow < 240 && availableAbove > availableBelow) {
    return { top: "auto", bottom, right, maxHeight: Math.min(640, availableAbove) };
  }
  return { top, right, maxHeight: Math.min(640, availableBelow) };
}
