import { useCallback, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import { moveBlock } from "@syno/editor";
import styles from "./BlockHandle.module.css";

interface Props {
  editor: Editor | null;
  /** 编辑区外层容器：把手与插入线都相对它定位 */
  containerRef: React.RefObject<HTMLDivElement | null>;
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
  const draggingId = useRef<string | null>(null);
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
      if (draggingId.current) return;
      const target = e.target as Node;
      // 指针在把手上（或插入线上）时保持当前悬停块不变
      if (!dom.contains(target)) return;

      const el = topLevelBlockAt(dom, target);
      const id = el?.getAttribute("data-block-id");
      // 没有 blockId 的块拖不动：moveBlock 只能按 ID 定位
      setHover(el && id ? measure(el, container, id) : null);
    };
    const onLeave = (e: PointerEvent) => {
      if (draggingId.current) return;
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

  function onPointerDown(e: React.PointerEvent) {
    if (!hover || !editor) return;
    e.preventDefault();
    draggingId.current = hover.blockId;
    setDropState({
      top: hover.top,
      textLeft: hover.textLeft,
      textWidth: hover.textWidth,
      afterId: null,
    });

    const container = containerRef.current;
    const dom = editor.view.dom as HTMLElement;
    if (!container) return;

    const onMove = (ev: PointerEvent) => {
      const target = dropTarget(dom, container, ev.clientY);
      const prev = dropRef.current;
      if (prev) setDropState({ ...prev, ...target });
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);

      const sourceId = draggingId.current;
      const target = dropRef.current;
      draggingId.current = null;
      setDropState(null);
      setHover(null);

      if (!sourceId || !target) return;
      if (target.afterId === sourceId) return; // 落回原位，不产生事务
      const result = moveBlock(editor.state, sourceId, { afterId: target.afterId });
      if (result) editor.view.dispatch(result.tr);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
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
      {hover && (
        <button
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
