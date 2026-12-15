import type { PageMenuView } from "../PageOverflowMenu.tsx";

export type PageMenuTrigger = "root" | "governance";

export function getPageMenuTrigger(view: PageMenuView | null, opener: PageMenuTrigger): PageMenuTrigger | null {
  if (view === null) return null;
  return view === "governance" ? opener : "root";
}
