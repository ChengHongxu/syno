/**
 * MathBlock / InlineMath：数学公式块与行内数学公式节点。
 *
 * - `mathBlock`：块级 LaTeX 公式原子节点，HTML 为 `<div data-type="math-block" data-latex="...">`。
 * - `inlineMath`：行内 LaTeX 公式原子节点，HTML 为 `<span data-type="inline-math" data-latex="...">`，
 *   内置 `$...$` InputRule（跳过 `$$` 与前后空格冲突）。
 * - 严禁静态导入 `katex` 或 `@syno/blocks` 运行时值（渲染器由 Web 端按需懒加载 KaTeX）。
 */
import { InputRule, Node, mergeAttributes } from "@tiptap/core";

export interface MathBlockOptions {
  HTMLAttributes: Record<string, unknown>;
}

export interface InlineMathOptions {
  HTMLAttributes: Record<string, unknown>;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    mathBlock: {
      /** 插入块级数学公式节点 */
      insertMathBlock: (latex?: string) => ReturnType;
    };
    inlineMath: {
      /** 插入行内数学公式节点 */
      insertInlineMath: (latex?: string) => ReturnType;
    };
  }
}

/** 行内公式输入规则：匹配 `$...$`（非空、非 `$$`、起止不贴空格、不跨行） */
const INLINE_MATH_INPUT_RE = /(?<![$\\])\$(?!\s)([^$\n]+?)(?<!\s)\$$/;

function hasSingleOuterMathWrapper(text: string, open: "\\(" | "\\[", close: "\\)" | "\\]"): boolean {
  if (!text.startsWith(open) || !text.endsWith(close) || text.length < 4) return false;
  let trailingSlashes = 0;
  for (let k = text.length - 2; k >= 0 && text[k] === "\\"; k--) {
    trailingSlashes++;
  }
  if (trailingSlashes % 2 === 0) return false;

  let depth = 1;
  for (let i = 2; i < text.length - 2; i++) {
    if (text[i] !== "\\") continue;
    const next = text[i + 1];
    if (next === "\\") {
      i++;
      continue;
    }
    const pair = `\\${next ?? ""}`;
    if (pair === open) {
      depth++;
      i++;
    } else if (pair === close) {
      depth--;
      if (depth === 0) return false;
      i++;
    }
  }
  return depth === 1;
}

/**
 * 归一化 LaTeX 公式源码：
 * - 去除首尾空白；
 * - 若整段公式被多余的一层 `\(...\)` 或 `\[...\]` 包裹，剥离该单层外框后再去首尾空白；
 * - 绝不改写 `\_` 等 LaTeX 自身转义序列。
 */
export function normalizeMathLatex(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (hasSingleOuterMathWrapper(trimmed, "\\(", "\\)")) {
    return trimmed.slice(2, -2).trim();
  }
  if (hasSingleOuterMathWrapper(trimmed, "\\[", "\\]")) {
    return trimmed.slice(2, -2).trim();
  }
  return trimmed;
}

export const MathBlock = Node.create<MathBlockOptions>({
  name: "mathBlock",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-latex") ?? el.textContent ?? "",
        renderHTML: (attrs) => ({
          "data-latex": typeof attrs["latex"] === "string" ? attrs["latex"] : "",
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="math-block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "math-block",
        class: "syno-math-block",
      }),
    ];
  },

  addCommands() {
    return {
      insertMathBlock:
        (latex = "") =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: { latex: typeof latex === "string" ? latex : "" },
          }),
    };
  },
});

export const InlineMath = Node.create<InlineMathOptions>({
  name: "inlineMath",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addOptions() {
    return { HTMLAttributes: {} };
  },

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-latex") ?? el.textContent ?? "",
        renderHTML: (attrs) => ({
          "data-latex": typeof attrs["latex"] === "string" ? attrs["latex"] : "",
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="inline-math"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, {
        "data-type": "inline-math",
        class: "syno-inline-math",
      }),
    ];
  },

  addCommands() {
    return {
      insertInlineMath:
        (latex = "") =>
        ({ commands }) =>
          commands.insertContent({
            type: this.name,
            attrs: { latex: typeof latex === "string" ? latex : "" },
          }),
    };
  },

  addInputRules() {
    return [
      new InputRule({
        find: INLINE_MATH_INPUT_RE,
        handler: ({ state, range, match }) => {
          if (state.selection.$from.parent.type.spec.code) return null;
          const latex = (match[1] ?? "").trim();
          if (!latex) return null;
          const node = this.type.create({ latex });
          state.tr.replaceWith(range.from, range.to, node);
        },
      }),
    ];
  },
});
