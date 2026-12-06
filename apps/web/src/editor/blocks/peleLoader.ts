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

const DISALLOWED_SVG_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "applet",
  "animate",
  "set",
  "animatemotion",
  "animatetransform",
  "handler",
  "link",
  "meta",
  "base",
]);

function isUnsafeSvgUri(val: string): boolean {
  const normalized = val.replace(/[\u0000-\u0020]+/g, "").toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html") ||
    normalized.startsWith("data:application/xhtml")
  );
}

/**
 * 深度净化 Mermaid 渲染产出的 SVG，剥离脚本、foreignObject、事件处理器（on*）与危险 URI。
 */
export function sanitizeSvgOutput(svg: string): string {
  if (typeof DOMParser !== "undefined" && typeof XMLSerializer !== "undefined") {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(svg, "image/svg+xml");
      const root = doc.documentElement;
      if (root && root.tagName.toLowerCase() === "svg" && !doc.querySelector("parsererror")) {
        const walk = (el: Element) => {
          for (const child of Array.from(el.children)) {
            if (DISALLOWED_SVG_TAGS.has(child.tagName.toLowerCase())) {
              child.remove();
              continue;
            }
            walk(child);
          }
          for (const attr of Array.from(el.attributes)) {
            const name = attr.name.toLowerCase();
            if (name.startsWith("on")) {
              el.removeAttribute(attr.name);
              continue;
            }
            if (
              name === "href" ||
              name === "xlink:href" ||
              name === "src" ||
              name === "action" ||
              name === "formaction"
            ) {
              if (isUnsafeSvgUri(attr.value)) {
                el.removeAttribute(attr.name);
              }
              continue;
            }
            if (name === "style" && /expression\s*\(|javascript:|url\s*\(\s*['"]?\s*javascript:/i.test(attr.value)) {
              el.removeAttribute(attr.name);
            }
          }
        };
        walk(root);
        return new XMLSerializer().serializeToString(root);
      }
    } catch {
      // 回退到保守正则剥离
    }
  }
  return svg
    .replace(/<(script|foreignObject|iframe|object|embed|applet|animate|set|handler)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(script|foreignObject|iframe|object|embed|applet|animate|set|handler)\b[^>]*\/?>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s(?:xlink:)?href\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, "");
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
