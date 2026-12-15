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

export function showsCaptureSource(kind: CaptureKind, initial?: Partial<CaptureDraft>) {
  return kind === "quote" || Boolean(initial?.sourceUrl || initial?.sourceTitle);
}

export const CAPTURE_KIND_LABEL: Record<CaptureKind, string> = {
  note: "闪念",
  todo: "待办",
  quote: "摘录",
};

export { CAPTURE_INBOX_PROP, CAPTURE_PARAM_KEYS, readCaptureParams } from "./capture-params.ts";
export { CAPTURE_NOTEBOOK_TITLE as CAPTURE_INBOX_TITLE } from "../lib/domain-labels.ts";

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
