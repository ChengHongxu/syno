/**
 * Pele（Mermaid 轻量 SVG 渲染器）按需懒加载器：
 * 严禁静态导入 `pele` 或 `pele/lazy`，仅当文档中真实渲染 `mermaid` 代码块时
 * 动态加载一次，避免污染首屏与 openDocJs 包体积预算。
 */
type PeleLazyModule = typeof import("pele/lazy");

let pelePromise: Promise<PeleLazyModule> | null = null;

function loadPele(): Promise<PeleLazyModule> {
  if (!pelePromise) {
    pelePromise = import("pele/lazy").catch((err: unknown) => {
      pelePromise = null;
      throw err;
    });
  }
  return pelePromise;
}

export interface MermaidRenderOptions {
  maxWidth?: number;
  fontFamily?: string;
  fontFamilyMono?: string;
  idPrefix?: string;
}

export type MermaidRenderResult =
  | { svg: string; diagramType: string }
  | { error: string };

/** 防御性剥离潜在 <script> 标签（Pele 本身已对文本转义并过滤不安全链接与样式） */
function sanitizeSvgOutput(svg: string): string {
  return svg.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
}

function formatPeleError(err: unknown): string {
  if (err && typeof err === "object") {
    const maybe = err as { code?: unknown; message?: unknown };
    if (maybe.code === "unsupported-diagram") {
      return "未识别的 Mermaid 图表类型，请以 flowchart、sequenceDiagram、classDiagram、stateDiagram-v2、erDiagram、pie 等关键字开头。";
    }
    if (typeof maybe.message === "string" && maybe.message.trim()) {
      return maybe.message.trim();
    }
  }
  return "Mermaid 图表渲染失败，请检查语法。";
}

export async function renderMermaidSvg(
  source: string,
  opts?: MermaidRenderOptions,
): Promise<MermaidRenderResult> {
  const trimmed = source.trim();
  if (!trimmed) {
    return { svg: "", diagramType: "" };
  }
  try {
    const { renderAsync } = await loadPele();
    const rendered = await renderAsync(trimmed, {
      responsive: true,
      links: true,
      linkRel: "noopener noreferrer",
      maxWidth: opts?.maxWidth,
      fontFamily: opts?.fontFamily,
      fontFamilyMono: opts?.fontFamilyMono,
      idPrefix: opts?.idPrefix,
    });
    return {
      svg: sanitizeSvgOutput(rendered.svg),
      diagramType: rendered.type,
    };
  } catch (err: unknown) {
    return { error: formatPeleError(err) };
  }
}
