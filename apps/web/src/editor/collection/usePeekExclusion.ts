/**
 * Side Peek 与右侧审计面板的互斥（D-25）。
 *
 * 两个方向：
 * 1. 视图里打开 / 关闭 peek 时通过 onPeekChange 通知 Shell，
 *    Shell 收到「打开」就收起审计面板（D-25 正向）。
 * 2. Shell 打开审计面板时把 peekCloseSignal 加一，视图看到信号变化
 *    就关掉自己的 peek（D-25 反向）。
 *
 * 用计数信号而不是布尔：布尔值从 false→true 才触发关闭，而这里需要的是
 * 「每次打开都关」—— 面板开着的状态下用户又点了一次顶栏，也应该连同
 * 新开的 peek 一起关掉，计数每次都会变。
 */
import { useEffect, useRef } from "react";

export function usePeekExclusion({
  peekOpen,
  onPeekChange,
  peekCloseSignal,
  closePeek,
}: {
  peekOpen: boolean;
  onPeekChange?: (open: boolean) => void;
  peekCloseSignal?: number;
  closePeek: () => void;
}) {
  // peek 的开关状态通知外层，Shell 据此收起审计面板
  useEffect(() => {
    onPeekChange?.(peekOpen);
  }, [peekOpen, onPeekChange]);

  // 信号变化就关 peek。用 ref 记住上次值：首次挂载时信号本来就等于
  // 当前值，不该把刚恢复出来的 peek 立刻关掉
  const lastSignal = useRef(peekCloseSignal);
  useEffect(() => {
    if (peekCloseSignal === undefined) return;
    if (lastSignal.current === peekCloseSignal) return;
    lastSignal.current = peekCloseSignal;
    closePeek();
  }, [peekCloseSignal, closePeek]);
}
