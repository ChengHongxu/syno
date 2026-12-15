import { lazy, useEffect, useState } from "react";
import type { ComponentType } from "react";
import {
  getLoadedEditorPane,
  loadEditorPane,
  type EditorPaneComponent,
} from "../../editor/lazyEditorPane.ts";

/**
 * 首屏预算：只有用户点出来才出现的面板一律按需加载。
 * 登录后空闲时统一预取一遍（useIdlePanelPrefetch），真正点开时已在浏览器缓存里。
 */
export function lazyPanel<M, P>(load: () => Promise<M>, pick: (m: M) => ComponentType<P>) {
  let pending: Promise<{ default: ComponentType<P> }> | null = null;
  const preload = () => (pending ??= load().then((m) => ({ default: pick(m) })));
  const Comp = lazy(() => preload().catch((e: unknown) => { pending = null; throw e; }));
  return Object.assign(Comp, { preload });
}

export const HomePane = lazyPanel(() => import("../HomePane.tsx"), (m) => m.default);
export const ProposalInbox = lazyPanel(() => import("../../proposals/ProposalInbox.tsx"), (m) => m.default);
export const AgentPage = lazyPanel(() => import("../../agents/AgentPage.tsx"), (m) => m.default);
export const CollectionPane = lazyPanel(() => import("../../editor/collection/CollectionPane.tsx"), (m) => m.default);
export const RecordFullPage = lazyPanel(() => import("../../editor/collection/RecordFullPage.tsx"), (m) => m.default);
export const DocumentInspector = lazyPanel(() => import("../DocumentInspector.tsx"), (m) => m.default);
export const GraphPage = lazyPanel(() => import("../../editor/nodelink/GraphPage.tsx"), (m) => m.default);
export const SettingsPage = lazyPanel(() => import("../../settings/SettingsPage.tsx"), (m) => m.default);
export const SpaceSettingsPage = lazyPanel(() => import("../../settings/SpaceSettingsPage.tsx"), (m) => m.default);
export const RevisionHistoryDrawer = lazyPanel(() => import("../RevisionHistoryDrawer.tsx"), (m) => m.default);
export const PageOverflowMenu = lazyPanel(() => import("../PageOverflowMenu.tsx"), (m) => m.PageOverflowMenu);
export const ShellModals = lazyPanel(() => import("./ShellModals.tsx"), (m) => m.default);

const CORE_PANEL_PRELOADS: Array<() => Promise<unknown>> = [
  HomePane.preload,
  ProposalInbox.preload,
  ShellModals.preload,
  CollectionPane.preload,
  RecordFullPage.preload,
  PageOverflowMenu.preload,
  DocumentInspector.preload,
  RevisionHistoryDrawer.preload,
];

/**
 * 空闲时逐个预取面板 chunk。一次只取一个、每个之间再让一次空闲，
 * 不和编辑器 chunk、节点列表请求抢带宽；省流量模式下不预取。
 */
export function useIdlePanelPrefetch(): void {
  useEffect(() => {
    const conn = (navigator as unknown as { connection?: { saveData?: boolean } }).connection;
    if (conn?.saveData) return;
    let cancelled = false;
    let i = 0;
    let handle: number | undefined;
    const queue: Array<() => Promise<unknown>> = [...CORE_PANEL_PRELOADS];
    let modalsExpanded = false;
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    const schedule = (fn: () => void, first: boolean) => {
      handle = ric ? ric(fn, { timeout: first ? 4000 : 2000 }) : window.setTimeout(fn, first ? 1500 : 200);
    };
    const step = () => {
      if (cancelled) return;
      if (i >= queue.length) {
        if (!modalsExpanded) {
          modalsExpanded = true;
          void import("./ShellModals.tsx")
            .then((m) => {
              if (cancelled) return;
              queue.push(...m.MODAL_PANEL_PRELOADS);
              schedule(step, false);
            })
            .catch(() => {});
        }
        return;
      }
      const load = queue[i++]!;
      void load().catch(() => {}).finally(() => { if (!cancelled) schedule(step, false); });
    };
    schedule(step, true);
    return () => {
      cancelled = true;
      if (handle === undefined) return;
      if (ric) window.cancelIdleCallback?.(handle);
      else window.clearTimeout(handle);
    };
  }, []);
}

/** 编辑器组件本身；模块还没到手时返回 null，由调用方显示骨架屏 */
export function useEditorPaneComponent(enabled: boolean): EditorPaneComponent | null {
  const [Comp, setComp] = useState<EditorPaneComponent | null>(() => getLoadedEditorPane());
  useEffect(() => {
    if (Comp || !enabled) return;
    let cancelled = false;
    loadEditorPane()
      .then((c) => { if (!cancelled) setComp(() => c); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [Comp, enabled]);
  return Comp;
}

/** 空闲时预取编辑器 chunk。浏览器缓存命中后，打开文档不必再等下载与解析 */
export function useIdleEditorPrefetch(): void {
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const run = () => {
      if (cancelled) return;
      void loadEditorPane().catch(() => {});
    };
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (ric) {
      const handle = ric(run, { timeout: 3000 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback?.(handle);
      };
    }
    timer = window.setTimeout(run, 1200);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, []);
}
