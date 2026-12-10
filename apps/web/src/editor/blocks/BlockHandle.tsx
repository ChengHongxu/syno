import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import { TextSelection } from "@tiptap/pm/state";
import {
  BLOCK_ID,
  deleteBlocks,
  duplicateBlocks,
  findBlockById,
  moveBlocks,
  moveBlocksBy,
  rangeIds,
  type BlockRange,
} from "@syno/editor";
import { BlockSelectionKey, setBlockSelection } from "./BlockSelection.ts";
import { BLOCK_TRANSFORM_OPTIONS, transformBlocksByIds } from "./blockTransform.ts";
import {
  dropBlockToRightColumn,
  MAX_DRAG_COLUMNS,
  moveBlockVerticalAnyDepth,
} from "./blockLayoutOps.ts";
import styles from "./BlockHandle.module.css";

const BlockActionMenu = lazy(() => import("./BlockActionMenu.tsx"));

interface Props {
  editor: Editor | null;
  /** 编辑区外层容器：把手与插入线都相对它定位 */
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** 当前文档 ID（供块操作菜单生成块链接 /?n=<nodeId>#block-<blockId>） */
  nodeId?: string;
}

interface RunState {
  /** 选区覆盖的块数 */
  count: number;
  /** 第一块上方，操作条要浮在这里 */
  top: number;
  textLeft: number;
  /** 是否已顶到首块（上移按钮随之禁用） */
  atTop: boolean;
  atBottom: boolean;
  /** 上方放不下时翻到第一块下沿，否则操作条会被容器裁掉 */
  flip: boolean;
}

interface HoverState {
  blockId: string;
  /** 块的边框盒顶/底（相对容器），供拖拽初始落点参考 */
  top: number;
  height: number;
  /** 把手（24px 高）与首行视觉中心对齐后的 top（相对容器） */
  handleTop: number;
  /** 把手视口中心 Y，用于水平移向把手时的防漂移锁定 */
  handleCenterClientY: number;
  /** 块左缘（相对容器与相对视口） */
  textLeft: number;
  textLeftClient: number;
  textWidth: number;
  /** 把手组左侧可用空间（px），不足时自动隐藏 "+" 仅保留 "⋮⋮" 防止裁切或覆盖邻列 */
  showAdd: boolean;
  /** ⋮⋮ 与正文之间的留白（同时作为无死区悬停桥） */
  bridgeGap: number;
  nested: boolean;
}

interface DropState {
  /** 插入指示线方向：horizontal（块上/下）或 right（目标块右侧分栏） */
  side: "horizontal" | "right";
  /** 插入线相对容器顶部的偏移 */
  top: number;
  /** 竖向蓝线高度（仅 side === "right" 时使用） */
  height: number;
  textLeft: number;
  textWidth: number;
  /** 命中的目标块 ID（用于垂直重排或右侧生成分栏） */
  targetId: string | null;
  /** 垂直落点在目标块之前还是之后 */
  position: "before" | "after";
  /** 根层多块拖拽兼容：插到这个根块之后；null 表示插到最前面 */
  afterId: string | null;
  /** 跟随指针的预览：视口坐标，未超过阈值前不显示 */
  ghost: { x: number; y: number; height: number; html: string; count: number } | null;
}

/* ⋮⋮ 18×24 位于块左缘外侧（留 6px 净空，不压引用竖线/列表符号/强调框），
   + 20×24 紧贴其左；右侧 6px 隐形桥消除正文到把手的 pointerleave 死区。 */
const HANDLE_W = 18;
const HANDLE_H = 24;
const ADD_W = 20;
const ADD_H = 24;
const HANDLE_BRIDGE_GAP = 6;
const NESTED_BRIDGE_GAP = 4;
const FULL_GROUP_W = ADD_W + HANDLE_W + HANDLE_BRIDGE_GAP; // 44px
const GUTTER_TRACK_LEFT = 64;
const GUTTER_TRACK_RIGHT = 24;

/**
 * editor 是否还挂着一个活着的 view。
 *
 * `useEditor` 可能短暂交出一个已销毁的实例（见 EditorPane 里
 * immediatelyRender 的说明），此时读 editor.view 会直接抛错。
 * `isDestroyed` 在 view 为空时也为 true，正好覆盖这两种情况。
 */
function live(editor: Editor | null): editor is Editor {
  return !!editor && !editor.isDestroyed;
}

/** 用户是否要求减少动效。拖拽回弹只在允许动效时才做 */
function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 顶层块的视口内纵坐标，按块 ID 索引。FLIP 的前后两次测量都用它 */
function measureBlocks(dom: HTMLElement): Map<string, number> {
  const out = new Map<string, number>();
  for (const el of dom.querySelectorAll<HTMLElement>("[data-block-id]")) {
    // 只看根层：嵌套块的位置随父块走，单独做 FLIP 会打架
    if (el.parentElement !== dom) continue;
    out.set(el.dataset.blockId!, el.getBoundingClientRect().top);
  }
  return out;
}

/**
 * 块拖拽把手。
 *
 * 只操作文档根层的块（嵌套容器内的块不支持，与 moveBlock 的边界一致）。
 * 拖放结果通过 moveBlock 生成事务，块 ID 原样保留 —— 不走浏览器的
 * 原生拖放，因为原生 drop 是「复制/粘贴内容」，会让被移的块换一个新 ID，
 * 块引用与审计线索当场断掉。
 */
export default function BlockHandle({ editor, containerRef, nodeId }: Props) {
  const [hover, setHover] = useState<HoverState | null>(null);
  const [drop, setDrop] = useState<DropState | null>(null);
  const [run, setRun] = useState<RunState | null>(null);
  const [menu, setMenu] = useState<{ blockId: string; anchor: DOMRect } | null>(null);
  const [transformMenuOpen, setTransformMenuOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const hoverRef = useRef<HoverState | null>(null);
  const menuRef = useRef<{ blockId: string; anchor: DOMRect } | null>(null);
  hoverRef.current = hover;
  menuRef.current = menu;
  const handleGroupRef = useRef<HTMLDivElement>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2000);
  }, []);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    window.clearTimeout(toastTimer.current);
    dragCleanupRef.current?.();
  }, []);
  useEffect(() => {
    if (!run || menu) setTransformMenuOpen(false);
  }, [run, menu]);
  useEffect(() => {
    if (!transformMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && barRef.current?.contains(target)) return;
      setTransformMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTransformMenuOpen(false);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [transformMenuOpen]);
  const draggingIds = useRef<string[]>([]);
  // 拖拽期间 onUp 里要读最新落点；state 是渲染快照，读不到本次移动的结果
  const dropRef = useRef<DropState | null>(null);
  // 操作条：外点监听要排除它，几何计算还要量它的实际高度
  const barRef = useRef<HTMLDivElement>(null);
  // 几何重算函数，供「操作条渲染完成后补算」那一步调用
  const syncRef = useRef<() => void>(() => {});

  const setDropState = useCallback((next: DropState | null) => {
    dropRef.current = next;
    setDrop(next);
  }, []);

  const measure = useCallback(
    (el: HTMLElement, dom: HTMLElement, container: HTMLElement, scroller: HTMLElement, blockId: string): HoverState => {
      const r = el.getBoundingClientRect();
      const c = container.getBoundingClientRect();
      const vis = measureBlockVisual(el);
      const nested = enclosingBlockContainer(el, dom) !== dom;

      // 计算块左侧真正可用的无障碍空间，避免把手在窄屏/分栏2+列/嵌入页中越界或压住邻列
      const scrollerLeft = scroller.getBoundingClientRect().left;
      const col = el.closest<HTMLElement>('[data-type="column"]');
      const prevCol = col?.previousElementSibling instanceof HTMLElement ? col.previousElementSibling : null;
      const clipLeft = prevCol ? prevCol.getBoundingClientRect().right : scrollerLeft;
      const availableLeft = r.left - clipLeft;

      // 分栏非首列（存在 prevCol）保持紧凑，只放 ⋮⋮ 停在列间分隔线右侧，绝不侵入左列文字
      const showAdd = !prevCol && availableLeft >= FULL_GROUP_W + 2;
      const baseGap = nested ? NESTED_BRIDGE_GAP : HANDLE_BRIDGE_GAP;
      const bridgeGap = showAdd
        ? baseGap
        : Math.max(2, Math.min(baseGap, availableLeft - HANDLE_W));

      return {
        blockId,
        top: r.top - c.top,
        height: r.height,
        handleTop: vis.handleClientTop - c.top,
        handleCenterClientY: vis.handleClientTop + HANDLE_H / 2,
        textLeft: r.left - c.left,
        textLeftClient: r.left,
        textWidth: r.width,
        showAdd,
        bridgeGap,
        nested,
      };
    },
    [],
  );

  // 悬停：挂在滚动画布容器（覆盖正文左右留白与边注区），彻底消除从正文移向左侧把手时的
  // pointerleave 死区；按块视觉内容区首行中心对齐，避免漂浮在标题上方或块间空隙。
  useEffect(() => {
    if (!live(editor)) return;
    const dom = editor.view.dom as HTMLElement;
    const container = containerRef.current;
    if (!container) return;
    const hoverZone = scrollParent(container);

    const applyHover = (next: HoverState | null) => {
      setHover((prev) => {
        if (!prev && !next) return prev;
        if (
          prev &&
          next &&
          prev.blockId === next.blockId &&
          prev.showAdd === next.showAdd &&
          Math.abs(prev.handleTop - next.handleTop) < 0.5 &&
          Math.abs(prev.textLeft - next.textLeft) < 0.5
        ) {
          return prev;
        }
        return next;
      });
    };

    let lastPointer: { x: number; y: number } | null = null;
    let moveRaf: number | null = null;
    let pendingMove: { clientX: number; clientY: number; target: Node | null } | null = null;
    let docUpdateRaf: number | null = null;
    let scrollRaf: number | null = null;

    const processMove = () => {
      moveRaf = null;
      const ev = pendingMove;
      pendingMove = null;
      if (!ev || draggingIds.current.length > 0 || menuRef.current) return;

      const { clientX, clientY, target } = ev;
      const prevPtr = lastPointer;
      lastPointer = { x: clientX, y: clientY };
      const dx = prevPtr ? clientX - prevPtr.x : 0;
      const dy = prevPtr ? clientY - prevPtr.y : 0;

      // 指针停在把手组（+ / ⋮⋮ / 无死区悬停桥）上时牢牢锁定当前块
      if (target && handleGroupRef.current?.contains(target)) return;

      const targetEl = target instanceof HTMLElement ? target : target?.parentElement ?? null;
      if (targetEl?.closest('[role="dialog"], [role="menu"], [role="listbox"], [data-testid="bubble-toolbar"]')) {
        return;
      }

      const domRect = dom.getBoundingClientRect();
      if (
        clientX < domRect.left - GUTTER_TRACK_LEFT ||
        clientX > domRect.right + GUTTER_TRACK_RIGHT ||
        clientY < domRect.top - 8 ||
        clientY > domRect.bottom + 8
      ) {
        applyHover(null);
        return;
      }

      // 水平趋近粘滞：
      // 1) 在把手自身垂直带（±14px）且处于把手到正文左缘之间时保持锁定；
      // 2) 指针正以横向为主向左滑向当前把手（dx < -0.5 且 |dy| <= |dx| * 0.65），
      //    在把手走廊内容忍轻微垂直手抖，避免刚伸手去抓就跳到相邻行；
      //    垂直上下扫过各行时（|dy| > |dx|）立即切换，零粘滞感。
      const cur = hoverRef.current;
      if (cur) {
        const groupW = (cur.showAdd ? ADD_W : 0) + HANDLE_W + cur.bridgeGap;
        const groupLeftClient = cur.textLeftClient - groupW;
        const dyToHandle = Math.abs(clientY - cur.handleCenterClientY);
        const inHandleBand =
          clientX >= groupLeftClient - 6 &&
          clientX <= cur.textLeftClient + 4 &&
          dyToHandle <= HANDLE_H / 2 + 2;
        const movingLeftTowardHandle =
          dx < -0.5 &&
          Math.abs(dy) <= Math.abs(dx) * 0.65 &&
          clientX >= groupLeftClient - 8 &&
          clientX <= cur.textLeftClient + 120 &&
          dyToHandle <= 20;
        if (inHandleBand || movingLeftTowardHandle) {
          return;
        }
      }

      const el = findHandleableBlockAtPoint(dom, target, clientX, clientY);
      const id = el?.getAttribute("data-block-id");
      applyHover(el && id ? measure(el, dom, container, hoverZone, id) : null);
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      if (draggingIds.current.length > 0) return;
      // 块操作菜单打开期间锁定当前把手位置，避免菜单打开后把手乱跳
      if (menuRef.current) return;
      pendingMove = { clientX: e.clientX, clientY: e.clientY, target: e.target as Node | null };
      if (moveRaf === null) {
        moveRaf = window.requestAnimationFrame(processMove);
      }
    };
    // 触屏没有悬停：手指抬起时才把把手落到刚点的那一块上。
    // 不做这一步，手机上把手永远不出现，拖拽和块多选都无从进入
    let rangeAtDown: BlockRange | null = null;
    let touchStart: { x: number; y: number } | null = null;
    // 触屏上 mousedown 是在 pointerup 之后补发的，它带来的文本选区会清掉
    // 刚设好的块选区。所以扩展动作推迟到 click —— 那也是补发序列的末尾
    let pendingExtend: BlockRange | null = null;
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      touchStart = { x: e.clientX, y: e.clientY };
      // 触屏点正文时 ProseMirror 先落一个文本选区，块选区在那一刻就被清掉。
      // 先记下按下时的区间，抬起时据此扩展
      rangeAtDown = BlockSelectionKey.getState(editor.state)?.range ?? null;
    };
    const onTouchUp = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      const anchorRange = rangeAtDown;
      const start = touchStart;
      rangeAtDown = null;
      touchStart = null;
      pendingExtend = null;
      if (draggingIds.current.length > 0) return;
      // 滑动是在滚页面，不是点块。抬手处若已经离按下点很远，就不该冒出把手
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) return;
      const target = e.target as Node;
      if (!dom.contains(target)) return;
      const el = handleableBlockAt(dom, target);
      const id = el?.getAttribute("data-block-id");
      applyHover(el && id ? measure(el, dom, container, hoverZone, id) : null);
      // 已经在多选里：这一下算把「头」挪过来。触屏按不到 Shift，只能连点（仅根层）
      if (el && id && el.parentElement === dom && anchorRange) {
        pendingExtend = { anchor: anchorRange.anchor, head: id };
      }
    };
    const onClick = () => {
      const next = pendingExtend;
      pendingExtend = null;
      if (!next) return;
      editor.view.dispatch(setBlockSelection(editor.state, next));
    };
    const onLeave = (e: PointerEvent) => {
      if (draggingIds.current.length > 0) return;
      if (menuRef.current) return;
      // 触屏的 pointerleave 是抬手顺带发的，并不是「移开了」。清掉的话
      // 把手当场消失，而触屏不会再发 pointermove 把它找回来
      if (e.pointerType === "touch") return;
      const next = e.relatedTarget as Node | null;
      if (next && (hoverZone.contains(next) || handleGroupRef.current?.contains(next))) return;
      lastPointer = null;
      applyHover(null);
    };
    const onScroll = () => {
      if (draggingIds.current.length > 0 || menuRef.current) return;
      if (!hoverRef.current) return;
      if (scrollRaf !== null) return;
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = null;
        if (draggingIds.current.length > 0 || menuRef.current) return;
        if (hoverRef.current) applyHover(null);
      });
    };
    const onDocUpdate = () => {
      if (draggingIds.current.length > 0 || menuRef.current) return;
      if (!hoverRef.current) return;
      if (docUpdateRaf !== null) return;
      docUpdateRaf = window.requestAnimationFrame(() => {
        docUpdateRaf = null;
        if (draggingIds.current.length > 0 || menuRef.current) return;
        const cur = hoverRef.current;
        if (!cur) return;
        const el = dom.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(cur.blockId)}"]`);
        if (!el || !isHandleableBlockEl(el, dom)) {
          applyHover(null);
          return;
        }
        applyHover(measure(el, dom, container, hoverZone, cur.blockId));
      });
    };

    hoverZone.addEventListener("pointermove", onMove);
    hoverZone.addEventListener("pointerleave", onLeave);
    hoverZone.addEventListener("scroll", onScroll, { passive: true });
    editor.on("update", onDocUpdate);
    container.addEventListener("pointerdown", onDown, true);
    container.addEventListener("pointerup", onTouchUp);
    container.addEventListener("click", onClick);
    return () => {
      if (moveRaf !== null) window.cancelAnimationFrame(moveRaf);
      if (docUpdateRaf !== null) window.cancelAnimationFrame(docUpdateRaf);
      if (scrollRaf !== null) window.cancelAnimationFrame(scrollRaf);
      hoverZone.removeEventListener("pointermove", onMove);
      hoverZone.removeEventListener("pointerleave", onLeave);
      hoverZone.removeEventListener("scroll", onScroll);
      editor.off("update", onDocUpdate);
      container.removeEventListener("pointerdown", onDown, true);
      container.removeEventListener("pointerup", onTouchUp);
      container.removeEventListener("click", onClick);
    };
  }, [editor, containerRef, measure]);

  // 把手本身渲染在编辑区 DOM 之外，捕获阶段的外点监听会把它当成「编辑区外」。
  // 不排除它的话，每一次 Shift+点把手都会先被清空选区，扩展永远不生效。
  const handleRef = useRef<HTMLButtonElement>(null);

  // 点到编辑区外（侧栏、标题栏、面板）就退出多选。
  // 编辑区内的点击由插件自己的「selectionSet 即离开」规则处理。
  useEffect(() => {
    if (!live(editor)) return;
    const onDown = (e: PointerEvent) => {
      if (!BlockSelectionKey.getState(editor.state)?.range) return;
      const t = e.target as Node;
      if ((editor.view.dom as HTMLElement).contains(t)) return;
      if (barRef.current?.contains(t)) return;
      if (handleGroupRef.current?.contains(t) || handleRef.current?.contains(t)) return;
      editor.view.dispatch(setBlockSelection(editor.state, null));
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [editor]);

  // 块选区的几何：从插件状态读区间，从 DOM 量第一块的位置。
  // 订阅编辑器事务而不是自己存一份选区，选区是文档状态的派生值。
  useEffect(() => {
    if (!live(editor)) return;
    const container = containerRef.current;
    if (!container) return;
    // 正文所在的滚动容器：选区一长，第一块会滚出视口，操作条不能跟着跑出屏幕
    const scroller = scrollParent(container);

    let syncRaf: number | null = null;

    const sync = () => {
      if (!live(editor)) return;
      const range = BlockSelectionKey.getState(editor.state)?.range ?? null;
      const ids = range ? rangeIds(editor.state.doc, range) : [];
      if (!range || ids.length === 0) {
        setRun((prev) => (prev === null ? prev : null));
        return;
      }
      const dom = editor.view.dom as HTMLElement;
      const all = Array.from(dom.children).filter(
        (n): n is HTMLElement => n instanceof HTMLElement && n.hasAttribute("data-block-id"),
      );
      const roots = all.map((n) => n.getAttribute("data-block-id"));
      const firstIdx = roots.indexOf(ids[0]!);
      const lastIdx = roots.indexOf(ids[ids.length - 1]!);
      const firstEl = all[firstIdx];
      if (!firstEl) {
        setRun((prev) => (prev === null ? prev : null));
        return;
      }
      const c = container.getBoundingClientRect();
      const r = firstEl.getBoundingClientRect();
      // 操作条的实际高度渲染后才量得准（触屏按钮更大）；首帧退回桌面尺寸的估计值
      const barH = barRef.current?.offsetHeight || 38;
      const above = r.top - c.top;
      const flip = above < barH + 12;
      // 可视带（相对容器）。钳制在它里面：条锚在第一块上，多选一长，
      // 第一块出了视口，条就会停在负坐标上，看得见选中却点不到按钮
      const vis = scroller.getBoundingClientRect();
      // 留 8px 内缩：贴着滚动区边沿会被上顶栏压成一条缝，看着像被裁掉了
      const INSET = 8;
      const bandTop = Math.max(0, vis.top - c.top) + INSET;
      const bandBottom = Math.min(c.height, vis.bottom - c.top) - INSET;
      const roomy = bandBottom - bandTop >= barH + 8;
      const raw = flip ? r.bottom - c.top + 6 : above - 6;
      // 向上展开时条占 [top - barH, top]，向下时占 [top, top + barH]
      const top = roomy
        ? (flip
            ? Math.min(Math.max(raw, bandTop), bandBottom - barH)
            : Math.min(Math.max(raw, bandTop + barH), bandBottom))
        : raw;
      const nextRun: RunState = {
        count: ids.length,
        top,
        textLeft: r.left - c.left,
        atTop: firstIdx === 0,
        atBottom: lastIdx === all.length - 1,
        flip,
      };
      setRun((prev) => {
        if (
          prev &&
          prev.count === nextRun.count &&
          prev.atTop === nextRun.atTop &&
          prev.atBottom === nextRun.atBottom &&
          prev.flip === nextRun.flip &&
          Math.abs(prev.top - nextRun.top) < 0.5 &&
          Math.abs(prev.textLeft - nextRun.textLeft) < 0.5
        ) {
          return prev;
        }
        return nextRun;
      });
    };

    const scheduleSync = () => {
      if (syncRaf !== null) return;
      syncRaf = window.requestAnimationFrame(() => {
        syncRaf = null;
        sync();
      });
    };

    const onScrollSync = () => {
      if (!live(editor) || !BlockSelectionKey.getState(editor.state)?.range) return;
      scheduleSync();
    };

    scheduleSync();
    syncRef.current = sync;
    // transaction 已覆盖选区变化与文档更新，不再重复挂 update 导致每次按键执行两次 sync
    editor.on("transaction", scheduleSync);
    // 窗口尺寸变了块会重排，但不会产生事务 —— 手动重算一次。
    // 滚动同理：块没动，是视口在动，操作条得跟着重新钳制（以 rAF 节流且无选区时零开销）。
    window.addEventListener("resize", scheduleSync);
    document.addEventListener("scroll", onScrollSync, { passive: true, capture: true });
    return () => {
      if (syncRaf !== null) window.cancelAnimationFrame(syncRaf);
      editor.off("transaction", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      document.removeEventListener("scroll", onScrollSync, true);
    };
  }, [editor, containerRef]);

  // 操作条渲染出来才有真实高度。触屏按钮更大，按桌面尺寸估的阈值若没翻向，
  // 条会顶到容器上沿被裁掉 —— 量到高度后补算一次。
  // 依赖只取两个原始值：sync 每次都产生新对象，依赖对象会让这段无限重跑
  useEffect(() => {
    if (!run) return;
    const id = requestAnimationFrame(() => syncRef.current());
    return () => cancelAnimationFrame(id);
  }, [run?.count, run?.flip]);

  function onPointerDown(e: React.PointerEvent) {
    if (!hover || !live(editor)) return;
    // 触屏没有 Shift、也没有悬停：抬起手指的那一刻决定是「选中」还是「拖走」
    const isTouch = e.pointerType === "touch";
    // 只认主键：右键/中键也会触发 pointerdown，跟进来会把块甩到文档开头
    if (e.button !== 0) return;
    e.preventDefault();

    // Shift+点把手：扩展根层块选区，不启动拖拽。
    if (e.shiftKey && !hover.nested) {
      const current = BlockSelectionKey.getState(editor.state)?.range ?? null;
      const anchor = current?.anchor ?? hover.blockId;
      editor.view.dispatch(setBlockSelection(editor.state, { anchor, head: hover.blockId }));
      editor.view.focus();
      return;
    }

    // 点到已选中的块：拖的是整段；否则拖单块并顺带清掉选区
    const range = BlockSelectionKey.getState(editor.state)?.range ?? null;
    const runIds = !hover.nested && range && rangeIds(editor.state.doc, range).includes(hover.blockId)
      ? rangeIds(editor.state.doc, range)
      : null;
    if (!runIds) {
      const sel = BlockSelectionKey.getState(editor.state)?.range;
      if (sel) editor.view.dispatch(setBlockSelection(editor.state, null));
    }
    draggingIds.current = runIds ?? [hover.blockId];
    setDropState({
      side: "horizontal",
      top: hover.top,
      height: hover.height,
      textLeft: hover.textLeft,
      textWidth: hover.textWidth,
      targetId: null,
      position: "after",
      afterId: null,
      ghost: null,
    });

    const container = containerRef.current;
    const dom = editor.view.dom as HTMLElement;
    if (!container) return;

    // 被拖块的快照。用 DOM 克隆而不是重新渲染 React：
    // 这里要的是「松开前那一刻长什么样」，内容含 ProseMirror 的 mark 结构，
    // 重新拼一遍只会漂移。ghost 只是视觉，不接收事件
    const movingEls = draggingIds.current
      .map((id) => dom.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(id)}"]`))
      .filter((el): el is HTMLElement => !!el);
    const ghostHtml = movingEls.map((el) => el.outerHTML).join("");
    const ghostHeight = movingEls.reduce((sum, el) => sum + el.getBoundingClientRect().height, 0);
    const startX = e.clientX;
    const startY = e.clientY;
    // 拖动中给原块降透明度，明确「它正在被搬走」。
    const dimStyle = document.createElement("style");
    dimStyle.setAttribute("data-drag-dim", "");
    dimStyle.textContent = draggingIds.current
      .map((id) => `[data-block-id="${CSS.escape(id)}"] { opacity: .35; transition: opacity 100ms ease; }`)
      .join("\n");
    document.head.appendChild(dimStyle);

    let moved = false;
    let dragMoveRaf: number | null = null;
    let pendingDragPos: { x: number; y: number } | null = null;
    // 拖拽期间按需缓存候选块几何，仅在滚动时失效，避免每次 pointermove 对整篇块做两次 querySelectorAll + getBoundingClientRect
    let dropCache: DropLayoutCache | null = null;
    const dragScroller = scrollParent(container);
    const invalidateDropCache = () => {
      dropCache = null;
    };
    const flushDragMove = () => {
      dragMoveRaf = null;
      const pos = pendingDragPos;
      pendingDragPos = null;
      if (!pos || draggingIds.current.length === 0) return;
      const far = Math.hypot(pos.x - startX, pos.y - startY) > 4;
      if (far) moved = true;
      if (!dropCache) {
        dropCache = buildDropLayoutCache(dom, container, draggingIds.current);
      }
      const target = computeDropTarget(
        dropCache,
        pos.x,
        pos.y,
        draggingIds.current.length === 1,
      );
      const prev = dropRef.current;
      if (!prev) return;
      const ghost = far
        ? {
            x: pos.x,
            y: pos.y,
            height: ghostHeight,
            html: ghostHtml,
            count: draggingIds.current.length,
          }
        : null;
      setDropState({ ...prev, ...target, ghost });
    };
    const onMove = (ev: PointerEvent) => {
      // 4px 阈值：手抖不算拖动，插入线也不会在原点闪一下
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 4) moved = true;
      pendingDragPos = { x: ev.clientX, y: ev.clientY };
      if (dragMoveRaf === null) {
        dragMoveRaf = window.requestAnimationFrame(flushDragMove);
      }
    };
    const cleanupDrag = () => {
      if (dragMoveRaf !== null) {
        window.cancelAnimationFrame(dragMoveRaf);
        dragMoveRaf = null;
      }
      dropCache = null;
      dragScroller.removeEventListener("scroll", invalidateDropCache);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      dragCleanupRef.current = null;
      draggingIds.current = [];
      setDropState(null);
      dimStyle.remove();
    };
    const onCancel = () => {
      cleanupDrag();
    };
    const onUp = () => {
      if (dragMoveRaf !== null) {
        window.cancelAnimationFrame(dragMoveRaf);
        dragMoveRaf = null;
        flushDragMove();
      }
      const wasMoved = moved;
      const moving = [...draggingIds.current];
      const target = dropRef.current;
      cleanupDrag();

      if (!wasMoved) {
        if (isTouch) {
          if (!hover.nested) {
            const current = BlockSelectionKey.getState(editor.state)?.range ?? null;
            editor.view.dispatch(setBlockSelection(editor.state, {
              anchor: current?.anchor ?? hover.blockId,
              head: hover.blockId,
            }));
          }
          setHover(hover);
        } else {
          // 鼠标点击把手：弹出块操作菜单（根层块顺带选中）
          if (!hover.nested) {
            editor.view.dispatch(setBlockSelection(editor.state, {
              anchor: hover.blockId,
              head: hover.blockId,
            }));
          }
          const anchorRect = handleRef.current?.getBoundingClientRect() ?? new DOMRect();
          setMenu({ blockId: hover.blockId, anchor: anchorRect });
          setHover(hover);
        }
        return;
      }
      setHover(null);

      if (moving.length === 0 || !target) return;

      let tr = null;
      if (target.side === "right" && moving.length === 1 && target.targetId) {
        tr = dropBlockToRightColumn(editor.state, moving[0]!, target.targetId);
      } else if (moving.length === 1 && target.targetId) {
        tr = moveBlockVerticalAnyDepth(editor.state, moving[0]!, target.targetId, target.position);
      } else {
        if (target.afterId === moving[moving.length - 1]) return;
        tr = moveBlocks(editor.state, moving, { afterId: target.afterId })?.tr ?? null;
      }
      if (!tr || !tr.docChanged) return;

      const springFrom = prefersReducedMotion() ? null : measureBlocks(dom);
      editor.view.dispatch(tr);
      if (!springFrom) return;
      const springTo = measureBlocks(dom);
      for (const [id, from] of springFrom) {
        const to = springTo.get(id);
        if (!to) continue;
        const dy = from - to;
        if (Math.abs(dy) < 1) continue;
        const el = dom.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(id)}"]`);
        el?.animate(
          [{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }],
          { duration: 320, easing: "cubic-bezier(0.34, 1.36, 0.64, 1)" },
        );
      }
    };

    dragCleanupRef.current = cleanupDrag;
    dragScroller.addEventListener("scroll", invalidateDropCache, { passive: true });
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }

  /**
   * 对当前块选区执行一次批量操作。
   *
   * 事务来自纯函数（deleteBlocks / moveBlocksBy），这里只负责派发与
   * 收尾：删除后选区已经无意义，必须退出并落一个正文光标；
   * 移动后选区保持，用户能连续按方向键。
   */
  function act(build: (range: { anchor: string; head: string }) => ReturnType<typeof deleteBlocks> | null | undefined) {
    if (!live(editor)) return;
    const range = BlockSelectionKey.getState(editor.state)?.range ?? null;
    if (!range) return;
    const tr = build(range);
    if (!tr || !tr.docChanged) return;
    // 选区覆盖的块已经没了（删除）：退出选区模式；否则显式保留块选区，避免批量转换的 tr.setSelection 触发自动退出
    if (rangeIds(tr.doc, range).length === 0) {
      tr.setMeta(BlockSelectionKey, { range: null });
    } else {
      tr.setMeta(BlockSelectionKey, { range });
    }
    editor.view.dispatch(tr);
    editor.view.focus();
  }

  function handleDuplicateSelection() {
    if (!live(editor)) return;
    const range = BlockSelectionKey.getState(editor.state)?.range ?? null;
    if (!range) return;
    const ids = rangeIds(editor.state.doc, range);
    const res = duplicateBlocks(editor.state, ids);
    if (!res || !res.tr.docChanged) return;
    let tr = res.tr.setMeta(BlockSelectionKey, { range: res.newRange });
    if (res.newRange) {
      let anchorPos = -1;
      tr.doc.forEach((node, offset) => {
        if (anchorPos < 0 && node.attrs[BLOCK_ID] === res.newRange!.anchor) anchorPos = offset;
      });
      if (anchorPos >= 0) {
        tr = tr.setSelection(TextSelection.near(tr.doc.resolve(anchorPos + 1)));
      }
    }
    setTransformMenuOpen(false);
    editor.view.dispatch(tr);
    editor.view.focus();
  }

  if (!live(editor)) return null;

  return (
    <>
      {drop?.ghost && drop.side === "horizontal" && (
        <div
          className={styles.dropLine}
          data-drop-side="horizontal"
          style={{ top: drop.top, left: drop.textLeft, width: drop.textWidth }}
          aria-hidden
        />
      )}
      {drop?.ghost && drop.side === "right" && (
        <div
          className={styles.dropLineVertical}
          data-drop-side="right"
          data-testid="drop-indicator-right"
          style={{ top: drop.top, left: drop.textLeft, height: Math.max(24, drop.height) }}
          aria-hidden
        />
      )}
      {drop?.ghost && (
        // 预览挂在 body 坐标系里（position: fixed），不随正文滚动；
        // 指针在把手左侧，整体往右下错开一点，别挡住插入线
        <div
          className={styles.ghost}
          style={{
            left: drop.ghost.x + 12,
            top: drop.ghost.y + 10,
            maxHeight: Math.max(60, drop.ghost.height),
          }}
          aria-hidden
        >
          <div dangerouslySetInnerHTML={{ __html: drop.ghost.html }} />
          {drop.ghost.count > 1 && (
            <span className={styles.ghostCount}>{drop.ghost.count} 块</span>
          )}
        </div>
      )}
      {run && !menu && (
        <div
          ref={barRef}
          className={styles.bar}
          data-flip={String(run.flip)}
          style={{ top: run.top, left: run.textLeft }}
          role="toolbar"
          aria-label={`已选中 ${run.count} 个块`}
        >
          <span className={styles.barCount}>{run.count} 块</span>
          <span className={styles.barSep} aria-hidden />
          <button
            className={styles.barBtn}
            disabled={run.atTop}
            onClick={() => act((sel) => moveBlocksBy(editor.state, rangeIds(editor.state.doc, sel), -1)?.tr)}
            title="上移 (⇧↑)"
            aria-label="整段上移"
          >
            <ArrowUpIcon />
          </button>
          <button
            className={styles.barBtn}
            disabled={run.atBottom}
            onClick={() => act((sel) => moveBlocksBy(editor.state, rangeIds(editor.state.doc, sel), 1)?.tr)}
            title="下移 (⇧↓)"
            aria-label="整段下移"
          >
            <ArrowDownIcon />
          </button>
          <span className={styles.barSep} aria-hidden />
          <div className={styles.barMenuWrap}>
            <button
              type="button"
              className={styles.barBtn}
              data-testid="multi-block-transform-btn"
              aria-expanded={transformMenuOpen}
              aria-haspopup="menu"
              onClick={() => setTransformMenuOpen((v) => !v)}
              title="批量转换为…"
              aria-label="批量转换块类型"
            >
              <span>转换为 ▾</span>
            </button>
            {transformMenuOpen && (
              <div className={styles.barSubmenu} role="menu" aria-label="选择目标块类型">
                {BLOCK_TRANSFORM_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitem"
                    className={styles.barSubItem}
                    data-testid={`multi-transform-${opt.id}`}
                    onClick={() => {
                      act((sel) =>
                        transformBlocksByIds(editor.state, rangeIds(editor.state.doc, sel), opt.id),
                      );
                      setTransformMenuOpen(false);
                    }}
                  >
                    {opt.shortLabel}
                  </button>
                ))}
              </div>
            )}
          </div>
          <button
            type="button"
            className={styles.barBtn}
            data-testid="multi-block-duplicate-btn"
            onClick={handleDuplicateSelection}
            title="创建副本 (⌘D)"
            aria-label="创建选中块的副本"
          >
            <DuplicateIcon />
          </button>
          <span className={styles.barSep} aria-hidden />
          <button
            className={styles.barBtn}
            onClick={() => act((sel) => deleteBlocks(editor.state, rangeIds(editor.state.doc, sel)))}
            title="删除选中的块 (⌫)"
            aria-label="删除选中的块"
            data-danger="true"
          >
            <TrashIcon />
          </button>
          <button
            className={styles.barBtn}
            onClick={() => {
              if (!live(editor)) return;
              editor.view.dispatch(setBlockSelection(editor.state, null));
              editor.view.focus();
            }}
            title="退出选区 (Esc)"
            aria-label="退出多选"
          >
            <CloseIcon />
          </button>
        </div>
      )}
      {hover && (
        <div
          ref={handleGroupRef}
          className={styles.handleGroup}
          data-testid="block-handle-group"
          data-target-block-id={hover.blockId}
          style={{
            top: hover.handleTop,
            left: hover.textLeft - ((hover.showAdd ? ADD_W : 0) + HANDLE_W + hover.bridgeGap),
            height: HANDLE_H,
            paddingRight: hover.bridgeGap,
          }}
        >
          {/* "+" 插入按钮：空间充足时出现在拖动把手左侧，点击在当前块之前插入空段落 */}
          {hover.showAdd && (
            <button
              type="button"
              className={styles.addBtn}
              data-testid="block-add-btn"
              style={{
                width: ADD_W,
                height: ADD_H,
              }}
              onMouseDown={(e) => { e.preventDefault(); }}
              onClick={() => {
                if (!live(editor)) return;
                const hit = findBlockById(editor.state.doc, hover.blockId);
                if (!hit) return;
                editor
                  .chain()
                  .insertContentAt(hit.pos, { type: "paragraph" })
                  .focus(hit.pos + 1)
                  .run();
                setHover(null);
              }}
              aria-label="在此块前插入新段落"
              title="插入块"
            >
              <PlusIcon />
            </button>
          )}
          <button
            ref={handleRef}
            type="button"
            className={styles.handle}
            data-testid="block-handle"
            data-nested={hover.nested ? "true" : undefined}
            data-target-block-id={hover.blockId}
            style={{
              width: HANDLE_W,
              height: HANDLE_H,
            }}
            onPointerDown={onPointerDown}
            aria-label="拖动块或点击打开操作菜单"
            title={`拖动调整块顺序（拖至另一块右侧生成分栏）\n点击打开操作菜单`}
            data-dragging={String(drop !== null)}
          >
            <GripIcon />
          </button>
        </div>
      )}
      {menu && live(editor) && (
        <Suspense fallback={null}>
          <BlockActionMenu
            editor={editor}
            blockId={menu.blockId}
            nodeId={nodeId}
            anchor={menu.anchor}
            onClose={() => setMenu(null)}
            onFeedback={showToast}
          />
        </Suspense>
      )}
      {toast && (
        <div className={styles.toast} role="status" aria-live="polite" data-testid="block-action-toast">
          {toast}
        </div>
      )}
    </>
  );
}

/**
 * 最近的纵向滚动祖先；没有就退回文档滚动元素。
 *
 * 只看 overflow 声明，不看「当前是否真的超出」。这个函数在挂载时就会跑，
 * 那时正文往往还没加载完，容器高度等于内容高度；按当前高度判定会把真正的
 * 滚动容器跳过去，绑到 document 上，之后用户滚动正文，操作条就再也不重算。
 */
function scrollParent(el: HTMLElement): HTMLElement {
  let cur = el.parentElement;
  while (cur) {
    const oy = getComputedStyle(cur).overflowY;
    if (oy === "auto" || oy === "scroll") return cur;
    cur = cur.parentElement;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

const NON_HANDLEABLE_TAGS = new Set(["LI", "TR", "TD", "TH"]);

/**
 * 找到 `el` 所属的直接块级父容器：
 * - `dom`（`.tiptap` 根文档）
 * - `div[data-type="column"]`（多栏分栏列）
 * - `div[data-type="toggle"]`（折叠块正文容器）
 * - 若先遇到其它带 `data-block-id` 的封闭块（blockquote / callout / li / ul / ol / table 等），
 *   返回该封闭块本身，据此排除其内部子段独立出把手（防止把手压到引用竖线/列表符号/强调框图标/表格边框）。
 */
function enclosingBlockContainer(el: HTMLElement, dom: HTMLElement): HTMLElement | null {
  let p = el.parentElement;
  while (p && p !== dom) {
    if (p.getAttribute("data-type") === "column") return p;
    if (p.getAttribute("data-type") === "toggle") return p;
    if (p.hasAttribute("data-block-id")) return p;
    p = p.parentElement;
  }
  return p === dom ? dom : null;
}

function isHandleableBlockEl(el: HTMLElement, dom: HTMLElement): boolean {
  if (!el.hasAttribute("data-block-id")) return false;
  if (el === dom) return false;
  if (NON_HANDLEABLE_TAGS.has(el.tagName)) return false;
  if (el.getAttribute("data-type") === "column") return false;
  const parent = enclosingBlockContainer(el, dom);
  if (!parent) return false;
  return (
    parent === dom ||
    parent.getAttribute("data-type") === "column" ||
    parent.getAttribute("data-type") === "toggle"
  );
}

/** 从事件目标向上找最近的可操作块（根块、分栏内子块、折叠块内正文块） */
function handleableBlockAt(dom: HTMLElement, target: Node): HTMLElement | null {
  let el = target instanceof HTMLElement ? target : target.parentElement;
  while (el && el !== dom) {
    if (isHandleableBlockEl(el, dom)) return el;
    el = el.parentElement;
  }
  return null;
}

interface BlockVisualMetrics {
  handleClientTop: number;
  visualTop: number;
  visualBottom: number;
}

function parseLineHeight(cs: CSSStyleDeclaration): number {
  const lh = parseFloat(cs.lineHeight);
  if (Number.isFinite(lh) && lh > 0) return lh;
  const fs = parseFloat(cs.fontSize);
  return (Number.isFinite(fs) && fs > 0 ? fs : 16) * 1.5;
}

function measureFirstLineCenter(target: HTMLElement): { centerY: number; top: number; bottom: number } {
  const r = target.getBoundingClientRect();
  const cs = getComputedStyle(target);
  const padTop = parseFloat(cs.paddingTop) || 0;
  const padBottom = parseFloat(cs.paddingBottom) || 0;
  const borderTop = parseFloat(cs.borderTopWidth) || 0;
  const borderBottom = parseFloat(cs.borderBottomWidth) || 0;
  const contentTop = r.top + borderTop + padTop;
  const contentBottom = Math.max(contentTop, r.bottom - borderBottom - padBottom);
  const lineH = parseLineHeight(cs);
  const clampedLineH = contentBottom > contentTop ? Math.min(lineH, contentBottom - contentTop) : lineH;
  return {
    centerY: contentTop + clampedLineH / 2,
    top: contentTop,
    bottom: contentBottom,
  };
}

/**
 * 测量块的视觉内容纵坐标与首行垂直中心：
 * 让 24px 高的 `+ ⋮⋮` 精准居中在首行文字 / 卡片首栏旁，
 * 跳过标题 24–32px 的 padding-top、段落 8px padding-top 与 NodeView 卡片外留白。
 */
function measureBlockVisual(el: HTMLElement): BlockVisualMetrics {
  const r = el.getBoundingClientRect();

  if (el.tagName === "HR") {
    const mid = r.top + r.height / 2;
    return {
      handleClientTop: mid - HANDLE_H / 2,
      visualTop: mid - 6,
      visualBottom: mid + 6,
    };
  }

  if (el.getAttribute("data-type") === "toggle") {
    const titleEl = el.querySelector<HTMLElement>(".toggle-title");
    if (titleEl) {
      const m = measureFirstLineCenter(titleEl);
      return {
        handleClientTop: m.centerY - HANDLE_H / 2,
        visualTop: m.top,
        visualBottom: r.bottom,
      };
    }
  }

  if (el.classList.contains("react-renderer") || el.getAttribute("data-type") === "callout") {
    const card = el.firstElementChild instanceof HTMLElement ? el.firstElementChild : el;
    const cr = card.getBoundingClientRect();
    if (cr.height > 0) {
      const ccs = getComputedStyle(card);
      const padTop = parseFloat(ccs.paddingTop) || 0;
      const borderTop = parseFloat(ccs.borderTopWidth) || 0;
      if (el.classList.contains("node-callout") || el.getAttribute("data-type") === "callout") {
        const firstP = card.querySelector<HTMLElement>("p, h1, h2, h3");
        if (firstP) {
          const m = measureFirstLineCenter(firstP);
          return {
            handleClientTop: m.centerY - HANDLE_H / 2,
            visualTop: cr.top,
            visualBottom: cr.bottom,
          };
        }
        const iconBtn = card.querySelector<HTMLElement>("button");
        if (iconBtn) {
          const ir = iconBtn.getBoundingClientRect();
          return {
            handleClientTop: ir.top + ir.height / 2 - HANDLE_H / 2,
            visualTop: cr.top,
            visualBottom: cr.bottom,
          };
        }
      }
      const handleClientTop =
        padTop >= 4
          ? cr.top + borderTop + padTop
          : cr.top + Math.min(4, Math.max(0, (cr.height - HANDLE_H) / 2));
      return {
        handleClientTop,
        visualTop: cr.top,
        visualBottom: cr.bottom,
      };
    }
  }

  if (el.tagName === "BLOCKQUOTE") {
    const firstChild = el.firstElementChild instanceof HTMLElement ? el.firstElementChild : null;
    if (firstChild) {
      const m = measureFirstLineCenter(firstChild);
      return {
        handleClientTop: m.centerY - HANDLE_H / 2,
        visualTop: r.top,
        visualBottom: r.bottom,
      };
    }
  }

  if (el.tagName === "UL" || el.tagName === "OL") {
    const firstItem = el.querySelector<HTMLElement>(":scope > li");
    const firstContent = firstItem?.querySelector<HTMLElement>("p") ?? firstItem;
    if (firstContent) {
      const m = measureFirstLineCenter(firstContent);
      return {
        handleClientTop: m.centerY - HANDLE_H / 2,
        visualTop: firstItem ? firstItem.getBoundingClientRect().top : r.top,
        visualBottom: r.bottom,
      };
    }
  }

  if (el.tagName === "TABLE") {
    const firstRow = el.querySelector<HTMLElement>("tr");
    if (firstRow) {
      const tr = firstRow.getBoundingClientRect();
      const rowMid = tr.top + Math.min(tr.height, 36) / 2;
      return {
        handleClientTop: rowMid - HANDLE_H / 2,
        visualTop: r.top,
        visualBottom: r.bottom,
      };
    }
  }

  const m = measureFirstLineCenter(el);
  return {
    handleClientTop: m.centerY - HANDLE_H / 2,
    visualTop: m.top,
    visualBottom: m.bottom,
  };
}

/** 取出与 `el` 同级且可挂把手的相邻兄弟块（兼容 `.tableWrapper` 包裹的 `<table>`） */
function unwrapHandleableSibling(node: Element | null, dom: HTMLElement): HTMLElement | null {
  if (!(node instanceof HTMLElement)) return null;
  if (isHandleableBlockEl(node, dom)) return node;
  if (node.classList.contains("tableWrapper")) {
    const tbl = node.querySelector<HTMLElement>(":scope > table[data-block-id]");
    if (tbl && isHandleableBlockEl(tbl, dom)) return tbl;
  }
  return null;
}

/** 在给定容器（如 column / toggle-content）的直接子块中按纵坐标找视觉距离最近的块 */
function findDirectChildBlockByY(
  parentEl: HTMLElement,
  dom: HTMLElement,
  clientY: number,
  maxDist = 24,
): HTMLElement | null {
  let best: HTMLElement | null = null;
  let bestDist = Infinity;
  for (const child of Array.from(parentEl.children)) {
    const block = unwrapHandleableSibling(child, dom);
    if (!block) continue;
    const r = block.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const vis = measureBlockVisual(block);
    const dist =
      clientY < vis.visualTop
        ? vis.visualTop - clientY
        : clientY > vis.visualBottom
          ? clientY - vis.visualBottom
          : 0;
    if (dist < bestDist) {
      bestDist = dist;
      best = block;
      if (dist === 0) break;
    }
  }
  return best && bestDist <= maxDist ? best : null;
}

/**
 * 视觉中点修正：当指针落在带大块顶距（如 H1/H2/H3 顶部 24–32px padding）的空白区时，
 * 按前一块视觉底缘与当前块视觉顶缘的真实中点判定归属，消除“指在上一行下方却冒出下一行把手”。
 */
function refineVisualBoundary(el: HTMLElement, dom: HTMLElement, clientY: number): HTMLElement {
  const vis = measureBlockVisual(el);
  if (clientY >= vis.visualTop - 4) return el;
  const host = el.parentElement?.classList.contains("tableWrapper") ? el.parentElement : el;
  const prev = unwrapHandleableSibling(host.previousElementSibling, dom);
  if (!prev) return el;
  const prevVis = measureBlockVisual(prev);
  const distToPrev = Math.max(0, clientY - prevVis.visualBottom);
  const distToCur = Math.max(0, vis.visualTop - clientY);
  return distToPrev < distToCur ? prev : el;
}

/**
 * 根据指针位置与目标节点，解析当前归属的可操作块：
 * 1) 优先处理指针直接命中的块，并对多栏列间空隙、展开折叠块左侧缩进区做精准子块路由；
 * 2) 指针落在左右留白边注区或块间空隙时，用 O(1) 的 `elementsFromPoint` 横向探测对应行，
 *    既支持 10k+ 块长文档零卡顿，又能让鼠标在左侧边注自由上下扫动不丢焦。
 */
function findHandleableBlockAtPoint(
  dom: HTMLElement,
  target: Node | null,
  clientX: number,
  clientY: number,
): HTMLElement | null {
  const resolveBlock = (raw: HTMLElement | null): HTMLElement | null => {
    if (!raw) return null;

    // 多栏列间空隙 / 边距：优先匹配右侧邻近列或指针正所在列的子块，避免把手跳回整行 column-list
    if (raw.getAttribute("data-type") === "column-list") {
      const cols = Array.from(raw.children).filter(
        (n): n is HTMLElement => n instanceof HTMLElement && n.getAttribute("data-type") === "column",
      );
      for (const col of cols) {
        const cr = col.getBoundingClientRect();
        if (clientX >= cr.left - (HANDLE_W + NESTED_BRIDGE_GAP + 10) && clientX <= cr.right + 8) {
          const hit = findDirectChildBlockByY(col, dom, clientY);
          if (hit) return refineVisualBoundary(hit, dom, clientY);
        }
      }
      // 指针在多栏最左侧文档边注中时，路由至第 1 列对应行的子块
      const firstCol = cols[0];
      if (firstCol && clientX < firstCol.getBoundingClientRect().left) {
        const hit = findDirectChildBlockByY(firstCol, dom, clientY);
        if (hit) return refineVisualBoundary(hit, dom, clientY);
      }
      return raw;
    }

    // 展开的折叠块：指针落在正文行左侧的 30px 缩进空带时，直接命中对应正文子块
    if (raw.getAttribute("data-type") === "toggle" && raw.getAttribute("data-open") === "true") {
      const titleEl = raw.querySelector<HTMLElement>(".toggle-title");
      const contentEl = raw.querySelector<HTMLElement>(".toggle-content");
      if (titleEl && contentEl && clientY > titleEl.getBoundingClientRect().bottom + 2) {
        const hit = findDirectChildBlockByY(contentEl, dom, clientY);
        if (hit) return refineVisualBoundary(hit, dom, clientY);
      }
    }

    return refineVisualBoundary(raw, dom, clientY);
  };

  if (target && dom.contains(target)) {
    const direct = handleableBlockAt(dom, target);
    if (direct) return resolveBlock(direct);
  }

  // 指针在左右边注区、分割线 margin 或块间缝隙中：横向投影到正文内探测命中块
  const domRect = dom.getBoundingClientRect();
  const probeX = Math.min(Math.max(clientX, domRect.left + 8), domRect.right - 8);
  const probeAtY = (y: number): HTMLElement | null => {
    const els = document.elementsFromPoint(probeX, y);
    for (const candidate of els) {
      if (!dom.contains(candidate) || candidate === dom) continue;
      const found = handleableBlockAt(dom, candidate);
      if (found) return resolveBlock(found);
    }
    return null;
  };

  const exact = probeAtY(clientY);
  if (exact) return exact;

  // 落在 <hr> 上下 6px margin 等极窄缝隙时，向微距上下探测取视觉距离更近者
  const above = probeAtY(clientY - 8);
  const below = probeAtY(clientY + 8);
  if (above && !below) return above;
  if (below && !above) return below;
  if (above && below) {
    const av = measureBlockVisual(above);
    const bv = measureBlockVisual(below);
    const da = Math.abs(clientY - Math.min(Math.max(clientY, av.visualTop), av.visualBottom));
    const db = Math.abs(clientY - Math.min(Math.max(clientY, bv.visualTop), bv.visualBottom));
    return da <= db ? above : below;
  }
  return null;
}

interface CachedDropRect {
  id: string;
  isRoot: boolean;
  isColumnList: boolean;
  top: number;
  bottom: number;
  left: number;
  right: number;
  width: number;
  height: number;
  canDropRight: boolean;
}

interface DropLayoutCache {
  containerTop: number;
  containerLeft: number;
  draggingColumnList: boolean;
  candidates: CachedDropRect[];
  rootBlocks: CachedDropRect[];
}

/** 拖拽开始（及拖拽中滚动后）一次性快照所有候选落点与根块几何，避免每帧重复触发布局 */
function buildDropLayoutCache(
  dom: HTMLElement,
  container: HTMLElement,
  draggingIds: readonly string[],
): DropLayoutCache {
  const c = container.getBoundingClientRect();
  const dragSet = new Set(draggingIds);
  const draggedEls: HTMLElement[] = [];
  for (const id of draggingIds) {
    const el = dom.querySelector<HTMLElement>(`[data-block-id="${CSS.escape(id)}"]`);
    if (el) draggedEls.push(el);
  }
  const draggedEl = draggingIds.length === 1 ? (draggedEls[0] ?? null) : null;
  const draggingColumnList = draggedEl?.getAttribute("data-type") === "column-list";

  // 缓存每个 column-list 的列数与是否包含被拖块，避免反复遍历 parentColList.children
  const colListCanAdd = new Map<HTMLElement, boolean>();
  const canAddToColList = (parentColList: HTMLElement): boolean => {
    const hit = colListCanAdd.get(parentColList);
    if (hit !== undefined) return hit;
    let colCount = 0;
    for (let i = 0; i < parentColList.children.length; i++) {
      const ch = parentColList.children[i];
      if (ch instanceof HTMLElement && ch.getAttribute("data-type") === "column") {
        colCount++;
      }
    }
    const draggedInsideSameList = draggedEl ? parentColList.contains(draggedEl) : false;
    const ok = draggedInsideSameList || colCount < MAX_DRAG_COLUMNS;
    colListCanAdd.set(parentColList, ok);
    return ok;
  };

  const candidates: CachedDropRect[] = [];
  const rootRectByEl = new Map<HTMLElement, CachedDropRect>();

  for (const el of dom.querySelectorAll<HTMLElement>("[data-block-id]")) {
    const isRoot = el.parentElement === dom;
    const id = el.getAttribute("data-block-id");
    if (!id) continue;
    const isHandleable = isHandleableBlockEl(el, dom);
    const isDraggedOrDesc =
      dragSet.has(id) || draggedEls.some((d) => d.contains(el));

    if (!isRoot && (!isHandleable || isDraggedOrDesc)) continue;

    const r = el.getBoundingClientRect();
    const isColumnList = el.getAttribute("data-type") === "column-list";
    let canDropRight = !isColumnList;
    if (canDropRight && !isDraggedOrDesc && isHandleable) {
      const parentColList = el.closest<HTMLElement>('[data-type="column-list"]');
      if (parentColList) {
        canDropRight = canAddToColList(parentColList);
      }
    }
    const entry: CachedDropRect = {
      id,
      isRoot,
      isColumnList,
      top: r.top,
      bottom: r.bottom,
      left: r.left,
      right: r.right,
      width: r.width,
      height: r.height,
      canDropRight,
    };
    if (isRoot) rootRectByEl.set(el, entry);
    if (isHandleable && !isDraggedOrDesc) {
      candidates.push(entry);
    }
  }

  const rootBlocks: CachedDropRect[] = [];
  for (let i = 0; i < dom.children.length; i++) {
    const child = dom.children[i];
    if (!(child instanceof HTMLElement)) continue;
    const cached = rootRectByEl.get(child);
    if (cached) rootBlocks.push(cached);
  }

  return {
    containerTop: c.top,
    containerLeft: c.left,
    draggingColumnList,
    candidates,
    rootBlocks,
  };
}

/**
 * 计算拖拽落点（纯数值计算，零 DOM 查询与布局读取）：
 * - 单块拖拽时，若指针落在某非 columnList 块的右侧热区（右 24% 宽度或贴右缘 28px 内）
 *   且所在分栏列数 < 4，返回竖向蓝线（side: "right"）；
 * - 否则计算最近的块（优先命中嵌套在分栏/容器内指针正下方的子块）并返回横向蓝线。
 */
function computeDropTarget(
  cache: DropLayoutCache,
  clientX: number,
  clientY: number,
  single: boolean,
): Omit<DropState, "ghost"> {
  const { containerTop, containerLeft, draggingColumnList, candidates, rootBlocks } = cache;

  // 1. 单块拖拽（且非 columnList）：检测右侧分栏热区
  if (single && !draggingColumnList) {
    // 优先命中更深层（更具体）的块：从后往前（DOM 顺序更深的节点在后）
    for (let i = candidates.length - 1; i >= 0; i--) {
      const item = candidates[i]!;
      if (!item.canDropRight || item.width <= 0 || item.height <= 0) continue;
      if (clientY < item.top - 4 || clientY > item.bottom + 4) continue;
      const rightHotStart = item.left + item.width * 0.76;
      if (clientX >= rightHotStart && clientX <= item.right + 32) {
        return {
          side: "right",
          top: item.top - containerTop,
          height: item.height,
          textLeft: item.right - containerLeft + 4,
          textWidth: 3,
          targetId: item.id,
          position: "after",
          afterId: null,
        };
      }
    }
  }

  // 2. 单块拖拽命中嵌套容器（如 column / toggle / callout）内某个子块时，在子块上/下画横向蓝线
  if (single && !draggingColumnList) {
    for (let i = candidates.length - 1; i >= 0; i--) {
      const item = candidates[i]!;
      if (item.isRoot || item.width <= 0 || item.height <= 0) continue;
      if (
        clientX >= item.left - 8 &&
        clientX <= item.right + 8 &&
        clientY >= item.top &&
        clientY <= item.bottom
      ) {
        const before = clientY < item.top + item.height / 2;
        return {
          side: "horizontal",
          top: (before ? item.top : item.bottom) - containerTop,
          height: 2,
          textLeft: item.left - containerLeft,
          textWidth: item.width,
          targetId: item.id,
          position: before ? "before" : "after",
          afterId: null,
        };
      }
    }
  }

  // 3. 根层块纵向排序（兼容多块拖拽）
  if (rootBlocks.length === 0) {
    return {
      side: "horizontal",
      top: 0,
      height: 2,
      textLeft: 0,
      textWidth: 0,
      targetId: null,
      position: "after",
      afterId: null,
    };
  }

  for (let i = 0; i < rootBlocks.length; i++) {
    const item = rootBlocks[i]!;
    if (clientY < item.top + item.height / 2) {
      const prev = rootBlocks[i - 1];
      return {
        side: "horizontal",
        top: item.top - containerTop,
        height: 2,
        textLeft: item.left - containerLeft,
        textWidth: item.width,
        targetId: item.id,
        position: "before",
        afterId: i === 0 ? null : (prev?.id ?? null),
      };
    }
  }

  const last = rootBlocks[rootBlocks.length - 1]!;
  return {
    side: "horizontal",
    top: last.bottom - containerTop,
    height: 2,
    textLeft: last.left - containerLeft,
    textWidth: last.width,
    targetId: last.id,
    position: "after",
    afterId: last.id,
  };
}

function GripIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <circle cx="9" cy="6" r="1.6" />
      <circle cx="15" cy="6" r="1.6" />
      <circle cx="9" cy="12" r="1.6" />
      <circle cx="15" cy="12" r="1.6" />
      <circle cx="9" cy="18" r="1.6" />
      <circle cx="15" cy="18" r="1.6" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function ArrowUpIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="19" x2="12" y2="5" /><polyline points="5 12 12 5 19 12" />
    </svg>
  );
}

function ArrowDownIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="5" x2="12" y2="19" /><polyline points="19 12 12 19 5 12" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M6 6l1 14h10l1-14" />
    </svg>
  );
}

function DuplicateIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" />
    </svg>
  );
}
