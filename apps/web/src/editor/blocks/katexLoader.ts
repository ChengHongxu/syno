/**
 * KaTeX 按需懒加载器（N6-B）：
 * 严禁静态导入 `katex` 或 `katex/dist/katex.min.css`，仅当文档中真实渲染公式时
 * 动态加载一次，避免污染首屏与 openDocJs 包体积预算。
 */
type KatexModule = typeof import("katex").default;

let katexPromise: Promise<KatexModule> | null = null;

function loadKatex(): Promise<KatexModule> {
  if (!katexPromise) {
    katexPromise = Promise.all([
      import("katex"),
      import("katex/dist/katex.min.css"),
    ])
      .then(([mod]) => mod.default ?? (mod as unknown as KatexModule))
      .catch((err: unknown) => {
        katexPromise = null;
        throw err;
      });
  }
  return katexPromise;
}

function hasSingleOuterDelimiter(s: string, open: string, close: string): boolean {
  if (!s.startsWith(open) || !s.endsWith(close) || s.length < open.length + close.length) {
    return false;
  }
  const inner = s.slice(open.length, -close.length);
  return !inner.includes(close);
}

/**
 * 规范化传入 KaTeX 的公式源码：
 * 仅剥离外层多余的 `\(...\)` 或 `\[...\]` 包裹，保留内部转义（如 `\_`）原样不动。
 */
export function normalizeMathSource(raw: string): string {
  const s = raw.trim();
  if (hasSingleOuterDelimiter(s, "\\(", "\\)")) {
    return s.slice(2, -2).trim();
  }
  if (hasSingleOuterDelimiter(s, "\\[", "\\]")) {
    return s.slice(2, -2).trim();
  }
  return s;
}

export async function renderLatexToHtml(
  latex: string,
  displayMode: boolean,
): Promise<string> {
  const normalized = normalizeMathSource(latex);
  if (!normalized) return "";
  const katex = await loadKatex();
  return katex.renderToString(normalized, {
    displayMode,
    throwOnError: false,
    strict: "ignore",
    output: "htmlAndMathml",
    errorColor: "var(--danger)",
  });
}
