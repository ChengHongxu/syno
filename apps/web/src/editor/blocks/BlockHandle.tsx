import { useCallback, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import { deleteBlocks, moveBlock, moveBlocks, moveBlocksBy, rangeIds } from "@syno/editor";
import { BlockSelectionKey, setBlockSelection } from "./BlockSelection.ts";
import styles from "./BlockHandle.module.css";

interface Props {
  editor: Editor | null;
  /** 编辑区外层容器：把手与插入线都相对它定位 */
  containerRef: React.RefObject<HTMLDivElement | null>;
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
}

const HANDLE_W = 22;

/**
 * 块拖拽把手。
 *
 * 只操作文档根层的块（嵌套容器内的块不支持，与 moveBlock 的边界一致）。
 * 拖放结果通过 moveBlock 生成事务，块 ID 原样保留 —— 不走浏览器的
 * 原生拖放，因为原生 drop 是「复制/粘贴内容」，会让被移的块换一个新 ID，
 * 块引用与审计线索当场断掉。
 */
export default function BlockHandle({ editor, containerRef }: Props) {
  const [hover, setHover] = useState<HoverState | null>(null);
  const [drop, setDrop] = useState<DropState | null>(null);
  const [run, setRun] = useState<RunState | null>(null);
  const draggingIds = useRef<string[]>([]);
  // 拖拽期间 onUp 里要读最新落点；state 是渲染快照，读不到本次移动的结果
  const dropRef = useRef<DropState | null>(null);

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
    if (!editor) return;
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
    const onLeave = (e: PointerEvent) => {
      if (draggingIds.current.length > 0) return;
      const next = e.relatedTarget as Node | null;
      if (next && container.contains(next)) return;
      setHover(null);
    };

    container.addEventListener("pointermove", onMove);
    container.addEventListener("pointerleave", onLeave);
    return () => {
      container.removeEventListener("pointermove", onMove);
      container.removeEventListener("pointerleave", onLeave);
    };
  }, [editor, containerRef, measure]);

  const barRef = useRef<HTMLDivElement>(null);
  // 把手本身渲染在编辑区 DOM 之外，捕获阶段的外点监听会把它当成「编辑区外」。
  // 不排除它的话，每一次 Shift+点把手都会先被清空选区，扩展永远不生效。
  const handleRef = useRef<HTMLButtonElement>(null);

  // 点到编辑区外（侧栏、标题栏、面板）就退出多选。
  // 编辑区内的点击由插件自己的「selectionSet 即离开」规则处理。
  useEffect(() => {
    if (!editor) return;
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
    if (!editor) return;
    const container = containerRef.current;
    if (!container) return;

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
      const above = r.top - c.top;
      // 34px ≈ 操作条自身高度 + 6px 间距；不够就翻到块的下面
      const flip = above < 40;
      setRun({
        count: ids.length,
        top: flip ? r.bottom - c.top + 6 : above - 6,
        textLeft: r.left - c.left,
        atTop: firstIdx === 0,
        atBottom: lastIdx === all.length - 1,
        flip,
      });
    };

    sync();
    editor.on("transaction", sync);
    editor.on("update", sync);
    // 窗口尺寸变了块会重排，但不会产生事务 —— 手动重算一次
    window.addEventListener("resize", sync);
    return () => {
      editor.off("transaction", sync);
      editor.off("update", sync);
      window.removeEventListener("resize", sync);
    };
  }, [editor, containerRef]);

  function onPointerDown(e: React.PointerEvent) {
    if (!hover || !editor) return;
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
    });

    const container = containerRef.current;
    const dom = editor.view.dom as HTMLElement;
    if (!container) return;

    // 只有真的拖过才提交。初始 drop 状态的 afterId 是 null（= 文档开头），
    // 不做这个判断的话，单纯点一下把手就会把块移到最前面。
    let moved = false;
    const onMove = (ev: PointerEvent) => {
      moved = true;
      const target = dropTarget(dom, container, ev.clientY);
      const prev = dropRef.current;
      if (prev) setDropState({ ...prev, ...target });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);

      const wasMoved = moved;
      const moving = draggingIds.current;
      const target = dropRef.current;
      draggingIds.current = [];
      setDropState(null);
      setHover(null);

      if (!wasMoved || moving.length === 0 || !target) return;
      // 落回原位不产生事务（moveBlocks 自己也会判定，这里先挡掉空拖）
      if (target.afterId === moving[moving.length - 1]) return;
      const single = moving.length === 1;
      const result = single
        ? moveBlock(editor.state, moving[0]!, { afterId: target.afterId })
        : moveBlocks(editor.state, moving, { afterId: target.afterId });
      if (result && result.tr.docChanged) editor.view.dispatch(result.tr);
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
    if (!editor) return;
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

  if (!editor) return null;

  return (
    <>
      {drop && (
        <div
          className={styles.dropLine}
          style={{ top: drop.top, left: drop.textLeft, width: drop.textWidth }}
          aria-hidden
        />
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
        <button
          ref={handleRef}
          className={styles.handle}
          style={{
            top: hover.top + Math.max(0, (hover.height - HANDLE_W) / 2),
            left: hover.textLeft - HANDLE_W - 6,
            width: HANDLE_W,
            height: HANDLE_W,
          }}
          onPointerDown={onPointerDown}
          aria-label="拖动块"
          title="拖动调整块顺序"
          data-dragging={String(drop !== null)}
        >
          <GripIcon />
        </button>
      )}
    </>
  );
}

/** 从事件目标向上找，直到父元素是编辑区根节点；不是块则返回 null */
function topLevelBlockAt(dom: HTMLElement, target: Node): HTMLElement | null {
  let el = target instanceof HTMLElement ? target : target.parentElement;
  while (el && el.parentElement !== dom) el = el.parentElement;
  return el && el.hasAttribute("data-block-id") ? el : null;
}

/** 按指针 Y 坐标算插入位置：落在某块上半 → 插到它前面，下半 → 插到它后面 */
function dropTarget(dom: HTMLElement, container: HTMLElement, clientY: number): DropState {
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
    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
      <circle cx="9" cy="6" r="1.6" />
      <circle cx="15" cy="6" r="1.6" />
      <circle cx="9" cy="12" r="1.6" />
      <circle cx="15" cy="12" r="1.6" />
      <circle cx="9" cy="18" r="1.6" />
      <circle cx="15" cy="18" r="1.6" />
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
