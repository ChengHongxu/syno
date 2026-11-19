import { useCallback, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import { deleteBlocks, moveBlock, moveBlocks, moveBlocksBy, rangeIds, type BlockRange } from "@syno/editor";
import { BlockSelectionKey, setBlockSelection } from "./BlockSelection.ts";
import BlockActionMenu from "./BlockActionMenu.tsx";
import styles from "./BlockHandle.module.css";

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
  top: number;
  height: number;
  textLeft: number;
  textWidth: number;
}

interface DropState {
  /** 插入线相对容器顶部的偏移 */
  top: number;
  textLeft: number;
  textWidth: number;
  /** 插到这个块之后；null 表示插到最前面 */
  afterId: string | null;
  /** 跟随指针的预览：视口坐标，未超过阈值前不显示 */
  ghost: { x: number; y: number; height: number; html: string; count: number } | null;
}

/* 06 实测：⋮⋮ 18×24 位于正文栏左缘 −28px，+ 24×24 紧贴其左（间隙 0），
   图标 20px。位置按栏左缘相对定位，不写死边注区宽度（GAP.md 第 3 节）。 */
const HANDLE_W = 18;
const HANDLE_H = 24;
const ADD_W = 24;
const ADD_H = 24;
const HANDLE_INSET = 28;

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
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2000);
  }, []);
  useEffect(() => () => { window.clearTimeout(toastTimer.current); }, []);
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
    (el: HTMLElement, container: HTMLElement, blockId: string): HoverState => {
      const r = el.getBoundingClientRect();
      const c = container.getBoundingClientRect();
      return {
        blockId,
        top: r.top - c.top,
        height: r.height,
        textLeft: r.left - c.left,
        textWidth: r.width,
      };
    },
    [],
  );

  // 悬停：跟踪鼠标所在的顶层块。
  // 监听挂在容器而非编辑区上：把手本身在编辑区外面，监听编辑区的话
  // 鼠标一移向把手就会触发 pointerleave，把手还没点就消失了。
  useEffect(() => {
    if (!live(editor)) return;
    const dom = editor.view.dom as HTMLElement;
    const container = containerRef.current;
    if (!container) return;

    const onMove = (e: PointerEvent) => {
      if (draggingIds.current.length > 0) return;
      const target = e.target as Node;
      // 指针在把手上（或插入线上）时保持当前悬停块不变
      if (!dom.contains(target)) return;

      const el = topLevelBlockAt(dom, target);
      const id = el?.getAttribute("data-block-id");
      // 没有 blockId 的块拖不动：moveBlock 只能按 ID 定位
      setHover(el && id ? measure(el, container, id) : null);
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
      const el = topLevelBlockAt(dom, target);
      const id = el?.getAttribute("data-block-id");
      setHover(el && id ? measure(el, container, id) : null);
      // 已经在多选里：这一下算把「头」挪过来。触屏按不到 Shift，只能连点
      if (el && id && anchorRange) pendingExtend = { anchor: anchorRange.anchor, head: id };
    };
    const onClick = () => {
      const next = pendingExtend;
      pendingExtend = null;
      if (!next) return;
      editor.view.dispatch(setBlockSelection(editor.state, next));
    };
    const onLeave = (e: PointerEvent) => {
      if (draggingIds.current.length > 0) return;
      // 触屏的 pointerleave 是抬手顺带发的，并不是「移开了」。清掉的话
      // 把手当场消失，而触屏不会再发 pointermove 把它找回来
      if (e.pointerType === "touch") return;
      const next = e.relatedTarget as Node | null;
      if (next && container.contains(next)) return;
      setHover(null);
    };

    container.addEventListener("pointerdown", onDown, true);
    container.addEventListener("pointermove", onMove);
    container.addEventListener("pointerleave", onLeave);
    container.addEventListener("pointerup", onTouchUp);
    container.addEventListener("click", onClick);
    return () => {
      container.removeEventListener("pointerdown", onDown, true);
      container.removeEventListener("pointermove", onMove);
      container.removeEventListener("pointerleave", onLeave);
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
      if (handleRef.current?.contains(t)) return;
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

    const sync = () => {
      const range = BlockSelectionKey.getState(editor.state)?.range ?? null;
      const ids = range ? rangeIds(editor.state.doc, range) : [];
      if (!range || ids.length === 0) {
        setRun(null);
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
        setRun(null);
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
      setRun({
        count: ids.length,
        top,
        textLeft: r.left - c.left,
        atTop: firstIdx === 0,
        atBottom: lastIdx === all.length - 1,
        flip,
      });
    };

    sync();
    syncRef.current = sync;
    editor.on("transaction", sync);
    editor.on("update", sync);
    // 窗口尺寸变了块会重排，但不会产生事务 —— 手动重算一次。
    // 滚动同理：块没动，是视口在动，操作条得跟着重新钳制。
    // 滚动事件不冒泡，但会经过捕获阶段；挂在 document 上就不用猜真正的
    // 滚动容器是谁（正文、文档、未来的外层都可能滚）
    window.addEventListener("resize", sync);
    document.addEventListener("scroll", sync, { passive: true, capture: true });
    return () => {
      editor.off("transaction", sync);
      editor.off("update", sync);
      window.removeEventListener("resize", sync);
      document.removeEventListener("scroll", sync, true);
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

    // Shift+点把手：扩展块选区，不启动拖拽。
    // 第一次点设锚点，之后每次点把「头」挪过去 —— 和文本选区的习惯一致。
    if (e.shiftKey) {
      const current = BlockSelectionKey.getState(editor.state)?.range ?? null;
      const anchor = current?.anchor ?? hover.blockId;
      editor.view.dispatch(setBlockSelection(editor.state, { anchor, head: hover.blockId }));
      editor.view.focus();
      return;
    }

    // 点到已选中的块：拖的是整段；否则拖单块并顺带清掉选区
    const range = BlockSelectionKey.getState(editor.state)?.range ?? null;
    const runIds = range && rangeIds(editor.state.doc, range).includes(hover.blockId)
      ? rangeIds(editor.state.doc, range)
      : null;
    if (!runIds) {
      const sel = BlockSelectionKey.getState(editor.state)?.range;
      if (sel) editor.view.dispatch(setBlockSelection(editor.state, null));
    }
    draggingIds.current = runIds ?? [hover.blockId];
    setDropState({
      top: hover.top,
      textLeft: hover.textLeft,
      textWidth: hover.textWidth,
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
    // 不能直接往这些 DOM 节点上打属性：拖拽期间 ProseMirror 可能整棵重建，
    // 属性随旧节点一起消失（实测拖到一半标记就没了）。改成往 head 里插一段
    // 按 blockId 命中的样式，节点重建后规则照样生效
    const dimStyle = document.createElement("style");
    dimStyle.setAttribute("data-drag-dim", "");
    dimStyle.textContent = draggingIds.current
      .map((id) => `[data-block-id="${CSS.escape(id)}"] { opacity: .35; transition: opacity 100ms ease; }`)
      .join("\n");
    document.head.appendChild(dimStyle);

    // 只有真的拖过才提交。初始 drop 状态的 afterId 是 null（= 文档开头），
    // 不做这个判断的话，单纯点一下把手就会把块移到最前面。
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      moved = true;
      const target = dropTarget(dom, container, ev.clientY);
      const prev = dropRef.current;
      if (!prev) return;
      // 4px 阈值：手抖不算拖动，插入线也不会在原点闪一下
      const far = Math.hypot(ev.clientX - startX, ev.clientY - startY) > 4;
      const ghost = far
        ? {
            x: ev.clientX,
            y: ev.clientY,
            height: ghostHeight,
            html: ghostHtml,
            count: draggingIds.current.length,
          }
        : null;
      setDropState({ ...prev, ...target, ghost });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);

      const wasMoved = moved;
      const moving = draggingIds.current;
      const target = dropRef.current;
      draggingIds.current = [];
      setDropState(null);
      dimStyle.remove();

      if (!wasMoved) {
        // 触屏点把手 = 选中这一块。没有 Shift 可按，这是唯一的多选入口，
        // 已有选区时保留锚点、只把「头」挪过来。鼠标保持原样，点一下不改变状态
        if (isTouch) {
          const current = BlockSelectionKey.getState(editor.state)?.range ?? null;
          editor.view.dispatch(setBlockSelection(editor.state, {
            anchor: current?.anchor ?? hover.blockId,
            head: hover.blockId,
          }));
          setHover(hover);
        } else {
          // 鼠标点击把手：选中块并弹出块操作菜单（H-07）
          editor.view.dispatch(setBlockSelection(editor.state, {
            anchor: hover.blockId,
            head: hover.blockId,
          }));
          const anchorRect = handleRef.current?.getBoundingClientRect() ?? new DOMRect();
          setMenu({ blockId: hover.blockId, anchor: anchorRect });
          setHover(hover);
        }
        return;
      }
      setHover(null);

      if (moving.length === 0 || !target) return;
      // 落回原位不产生事务（moveBlocks 自己也会判定，这里先挡掉空拖）
      if (target.afterId === moving[moving.length - 1]) return;
      const single = moving.length === 1;
      const result = single
        ? moveBlock(editor.state, moving[0]!, { afterId: target.afterId })
        : moveBlocks(editor.state, moving, { afterId: target.afterId });
      if (!result || !result.tr.docChanged) return;

      // 松开手指/鼠标时块是「跳」到新位置的。用一次 FLIP 把它从旧位置
      // 弹过去：先量旧位置，派发后再量新位置，把差值当起点做回弹。
      // 只动 transform，不触发重排；reduced-motion 下用户明确不要动效，直接跳过
      const springFrom = prefersReducedMotion() ? null : measureBlocks(dom);
      editor.view.dispatch(result.tr);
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

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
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
    // 选区覆盖的块已经没了（删除）：退出选区模式，否则操作条会指向空位置
    if (rangeIds(tr.doc, range).length === 0) {
      tr.setMeta(BlockSelectionKey, { range: null });
    }
    editor.view.dispatch(tr);
    editor.view.focus();
  }

  if (!live(editor)) return null;

  return (
    <>
      {drop && (
        <div
          className={styles.dropLine}
          style={{ top: drop.top, left: drop.textLeft, width: drop.textWidth }}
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
      {run && (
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
        <>
          {/* "+" 插入按钮：悬停时出现在拖动把手左侧，点击在当前块之前插入空段落 */}
          <button
            type="button"
            className={styles.addBtn}
            style={{
              // 06：顶部与块文字对齐，不按块高居中
              top: hover.top,
              left: hover.textLeft - HANDLE_INSET - ADD_W,
              width: ADD_W,
              height: ADD_H,
            }}
            onMouseDown={(e) => { e.preventDefault(); }}
            onClick={() => {
              if (!live(editor)) return;
              const doc = editor.state.doc;
              let targetPos: number | null = null;
              doc.forEach((node, offset) => {
                if (node.attrs["blockId"] === hover.blockId) targetPos = offset;
              });
              if (targetPos === null) return;
              editor
                .chain()
                .insertContentAt(targetPos, { type: "paragraph" })
                .focus(targetPos + 1)
                .run();
              setHover(null);
            }}
            aria-label="在此块前插入新段落"
            title="插入块"
          >
            <PlusIcon />
          </button>
          <button
            ref={handleRef}
            className={styles.handle}
            style={{
              // 06：顶部与块文字对齐，不按块高居中
              top: hover.top,
              left: hover.textLeft - HANDLE_INSET,
              width: HANDLE_W,
              height: HANDLE_H,
            }}
            onPointerDown={onPointerDown}
            aria-label="拖动块或点击打开操作菜单"
            title={`拖动调整块顺序\n点击打开操作菜单`}
            data-dragging={String(drop !== null)}
          >
            <GripIcon />
          </button>
        </>
      )}
      {menu && live(editor) && (
        <BlockActionMenu
          editor={editor}
          blockId={menu.blockId}
          nodeId={nodeId}
          anchor={menu.anchor}
          onClose={() => setMenu(null)}
          onFeedback={showToast}
        />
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

/** 从事件目标向上找，直到父元素是编辑区根节点；不是块则返回 null */
function topLevelBlockAt(dom: HTMLElement, target: Node): HTMLElement | null {
  let el = target instanceof HTMLElement ? target : target.parentElement;
  while (el && el.parentElement !== dom) el = el.parentElement;
  return el && el.hasAttribute("data-block-id") ? el : null;
}

/** 按指针 Y 坐标算插入位置：落在某块上半 → 插到它前面，下半 → 插到它后面 */
function dropTarget(
  dom: HTMLElement,
  container: HTMLElement,
  clientY: number,
): Omit<DropState, "ghost"> {
  const c = container.getBoundingClientRect();
  const blocks = Array.from(dom.children).filter(
    (n): n is HTMLElement => n instanceof HTMLElement && n.hasAttribute("data-block-id"),
  );

  if (blocks.length === 0) {
    return { top: 0, textLeft: 0, textWidth: 0, afterId: null };
  }

  for (let i = 0; i < blocks.length; i++) {
    const el = blocks[i]!;
    const r = el.getBoundingClientRect();
    if (clientY < r.top + r.height / 2) {
      const prev = blocks[i - 1];
      return {
        top: r.top - c.top,
        textLeft: r.left - c.left,
        textWidth: r.width,
        afterId: i === 0 ? null : (prev?.getAttribute("data-block-id") ?? null),
      };
    }
  }

  const last = blocks[blocks.length - 1]!;
  const r = last.getBoundingClientRect();
  return {
    top: r.bottom - c.top,
    textLeft: r.left - c.left,
    textWidth: r.width,
    afterId: last.getAttribute("data-block-id"),
  };
}

function GripIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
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
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden>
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

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="6" y1="6" x2="18" y2="18" /><line x1="18" y1="6" x2="6" y2="18" />
    </svg>
  );
}
