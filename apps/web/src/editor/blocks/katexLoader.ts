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

export async function renderLatexToHtml(
  latex: string,
  displayMode: boolean,
): Promise<string> {
  const trimmed = latex.trim();
  if (!trimmed) return "";
  const katex = await loadKatex();
  return katex.renderToString(trimmed, {
    displayMode,
    throwOnError: false,
    strict: "ignore",
    output: "htmlAndMathml",
  });
}
