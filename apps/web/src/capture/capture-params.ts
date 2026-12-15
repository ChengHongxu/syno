import type { CaptureDraft } from "./capture-blocks.ts";

/** 速记本（历史版本称「收集箱」）节点的标记：props.captureInbox === true */
export const CAPTURE_INBOX_PROP = "captureInbox";

/**
 * 系统分享面板（Web Share Target）与 PWA 快捷方式带进来的参数。
 * 读完后由调用方把它们从地址栏抹掉，避免刷新重复弹出。
 */
export function readCaptureParams(search: string): { open: boolean; draft: Partial<CaptureDraft> } {
  const p = new URLSearchParams(search);
  const title = p.get("capture_title") ?? "";
  const text = p.get("capture_text") ?? "";
  let url = p.get("capture_url") ?? "";
  // 不少安卓应用把链接塞在 text 里
  if (!url) {
    const m = text.match(/https?:\/\/\S+/);
    if (m) url = m[0];
  }
  const open = p.get("capture") === "1" || !!(title || text || url);
  if (!open) return { open: false, draft: {} };
  const bodyText = url ? text.replace(url, "").trim() : text;
  return {
    open: true,
    draft: {
      kind: url ? "quote" : "note",
      text: bodyText,
      sourceUrl: url || undefined,
      sourceTitle: title || undefined,
    },
  };
}

export const CAPTURE_PARAM_KEYS = ["capture", "capture_title", "capture_text", "capture_url"];
