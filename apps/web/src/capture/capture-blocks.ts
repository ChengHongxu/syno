/**
 * 快速捕获 → 块树输入。
 *
 * 不引入编辑器包：捕获面板要在移动端秒开，不能为了拼三种块把整个
 * Tiptap/ProseMirror 拖进首屏。这里直接拼 InputBlock（服务端 normalizeTree
 * 会补 id 与作者），结构与 codec 的容器/叶子约定保持一致：
 *   闪念 → paragraph（时间戳加粗 + 正文，多行用 hardBreak）
 *   待办 → taskList › taskItem(checked=false) › paragraph
 *   摘录 → blockquote › paragraph（正文）+ paragraph（来源链接）
 */

import { extractCaptureTags, normalizeTags } from "../lib/tags.ts";

export type CaptureKind = "note" | "todo" | "quote";

export const CAPTURE_KIND_LABEL: Record<CaptureKind, string> = {
  note: "闪念",
  todo: "待办",
  quote: "摘录",
};

/** 速记本（历史版本称「收集箱」）节点的标记：props.captureInbox === true */
export const CAPTURE_INBOX_PROP = "captureInbox";
export const CAPTURE_INBOX_TITLE = "速记本";

type Inline =
  | { type: "text"; text: string; marks?: (string | { type: string; attrs: Record<string, unknown> })[] }
  | { type: "hardBreak" };

export interface CaptureInputBlock {
  type: string;
  content?: Inline[];
  props?: Record<string, unknown>;
  children?: CaptureInputBlock[];
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function captureStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 多行文本 → 内联节点，行间用软换行；空行折叠 */
function linesToInline(text: string): Inline[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd());
  const out: Inline[] = [];
  lines.forEach((line, i) => {
    if (i > 0) out.push({ type: "hardBreak" });
    if (line) out.push({ type: "text", text: line });
  });
  // 尾部多余的换行去掉
  while (out.length && out[out.length - 1]!.type === "hardBreak") out.pop();
  return out;
}

function safeUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export interface CaptureDraft {
  kind: CaptureKind;
  text: string;
  tags?: string[];
  /** 摘录来源（分享进来的网页地址等），只接受 http/https */
  sourceUrl?: string;
  sourceTitle?: string;
}

export function prepareCaptureDraft(draft: CaptureDraft): CaptureDraft & { tags: string[] } {
  const inline = extractCaptureTags(draft.text);
  return { ...draft, text: inline.text, tags: normalizeTags([...(draft.tags ?? []), ...inline.tags]) };
}

export function buildCaptureBlocks(draft: CaptureDraft, now = new Date()): CaptureInputBlock[] {
  const stamp = `${captureStamp(now)} · ${CAPTURE_KIND_LABEL[draft.kind]}`;
  const header: Inline[] = [{ type: "text", text: stamp, marks: ["bold"] }];
  if (draft.tags?.length) {
    header.push({ type: "text", text: " · " + draft.tags.map((tag) => "#" + tag).join(" "), marks: ["code"] });
  }
  const body = linesToInline(draft.text.trim());
  const url = safeUrl(draft.sourceUrl);

  if (draft.kind === "todo") {
    // 每个非空行一条待办，方便一次记下好几件事
    const items = draft.text
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*(?:[-*]\s*)?(?:\[\s?\]\s*)?/, "").trim())
      .filter(Boolean);
    return [
      ...(draft.tags?.length ? [{ type: "paragraph", content: header }] : []),
      {
        type: "taskList",
        children: items.map((t) => ({
          type: "taskItem",
          props: { checked: false },
          children: [{ type: "paragraph", content: [{ type: "text", text: t }] }],
        })),
      },
    ];
  }

  if (draft.kind === "quote") {
    const children: CaptureInputBlock[] = [{ type: "paragraph", content: body }];
    const source = header;
    if (url) {
      source.push({ type: "text", text: " · " });
      source.push({
        type: "text",
        text: draft.sourceTitle?.trim() || url,
        marks: [{ type: "link", attrs: { href: url } }],
      });
    } else if (draft.sourceTitle?.trim()) {
      source.push({ type: "text", text: ` · ${draft.sourceTitle.trim()}` });
    }
    children.push({ type: "paragraph", content: source });
    return [{ type: "blockquote", children }];
  }

  const content = header;
  if (body.length) content.push({ type: "hardBreak" }, ...body);
  if (url) {
    content.push({ type: "hardBreak" });
    content.push({
      type: "text",
      text: draft.sourceTitle?.trim() || url,
      marks: [{ type: "link", attrs: { href: url } }],
    });
  }
  return [{ type: "paragraph", content }];
}

/** 判定草稿是否有实质内容（待办要至少一行） */
export function captureIsEmpty(draft: CaptureDraft): boolean {
  return draft.text.trim().length === 0 && !safeUrl(draft.sourceUrl);
}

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
