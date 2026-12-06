/**
 * CodeBlock：接入 lowlight 语法高亮与软换行（wrap）属性。
 *
 * 设计要点：
 * - 节点名保持 "codeBlock"，与块树、Markdown、已有协作数据完全兼容。
 * - lowlight 语法集（common，37 种常用语言）按需异步加载进独立 chunk，
 *   不污染首屏或普通文档打开预算；加载完成后通过事务 meta 原地刷新
 *   Decoration，不改文档内容、不污染撤销栈与 Yjs 历史。
 * - wrap 属性（boolean，默认 false）随 block.props 持久化。
 */
import { findChildren } from "@tiptap/core";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";
import { createLowlight } from "lowlight";

export interface CodeLanguageOption {
  /** lowlight / highlight.js 规范语言名，同时写入 codeBlock.attrs.language */
  value: string;
  /** 语言选择器展示名 */
  label: string;
  /** 常见别名，便于前端搜索过滤 */
  aliases?: readonly string[];
}

/**
 * 与 lowlight `common` 语言集保持严格一致的语言清单，供前端代码块语言下拉复用。
 * `value: ""` 代表自动识别 / 未指定语言。
 */
export const CODE_LANGUAGES: readonly CodeLanguageOption[] = [
  { value: "", label: "自动识别", aliases: ["auto"] },
  { value: "plaintext", label: "纯文本", aliases: ["text", "txt", "plain"] },
  { value: "typescript", label: "TypeScript", aliases: ["ts", "tsx"] },
  { value: "javascript", label: "JavaScript", aliases: ["js", "jsx", "mjs", "cjs"] },
  { value: "python", label: "Python", aliases: ["py"] },
  { value: "bash", label: "Bash / Shell", aliases: ["sh", "zsh"] },
  { value: "shell", label: "Shell Session", aliases: ["console"] },
  { value: "json", label: "JSON" },
  { value: "yaml", label: "YAML", aliases: ["yml"] },
  { value: "sql", label: "SQL" },
  { value: "go", label: "Go", aliases: ["golang"] },
  { value: "rust", label: "Rust", aliases: ["rs"] },
  { value: "java", label: "Java" },
  { value: "c", label: "C", aliases: ["h"] },
  { value: "cpp", label: "C++", aliases: ["cc", "cxx", "hpp"] },
  { value: "csharp", label: "C#", aliases: ["cs", "dotnet"] },
  { value: "xml", label: "HTML / XML", aliases: ["html", "svg", "xhtml"] },
  { value: "css", label: "CSS" },
  { value: "scss", label: "SCSS", aliases: ["sass"] },
  { value: "less", label: "Less" },
  { value: "markdown", label: "Markdown", aliases: ["md"] },
  { value: "mermaid", label: "Mermaid", aliases: ["mmd"] },
  { value: "diff", label: "Diff", aliases: ["patch"] },
  { value: "php", label: "PHP" },
  { value: "ruby", label: "Ruby", aliases: ["rb"] },
  { value: "kotlin", label: "Kotlin", aliases: ["kt"] },
  { value: "swift", label: "Swift" },
  { value: "lua", label: "Lua" },
  { value: "r", label: "R" },
  { value: "perl", label: "Perl", aliases: ["pl"] },
  { value: "ini", label: "INI / TOML", aliases: ["toml"] },
  { value: "makefile", label: "Makefile", aliases: ["mk"] },
  { value: "graphql", label: "GraphQL", aliases: ["gql"] },
  { value: "objectivec", label: "Objective-C", aliases: ["objc", "mm"] },
  { value: "vbnet", label: "VB.NET", aliases: ["vb"] },
  { value: "wasm", label: "WebAssembly", aliases: ["wat"] },
  { value: "arduino", label: "Arduino", aliases: ["ino"] },
] as const;

/** 归一化代码块语言标识（如 `mmd` → `mermaid`） */
export function normalizeCodeLanguage(raw: string | null | undefined): string {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return "";
  if (/^mmd$/i.test(trimmed)) return "mermaid";
  return trimmed;
}

export const lowlight = createLowlight();

export const LOWLIGHT_REFRESH_META = "synoLowlightRefresh";
const LOWLIGHT_PLUGIN_KEY = new PluginKey<DecorationSet>("synoLowlight");

let loadPromise: Promise<void> | null = null;
let loaded = false;

/** 检查 common 语言集是否已完成注册 */
export function isLowlightLoaded(): boolean {
  return loaded;
}

/** 幂等地异步加载并注册 lowlight `common` 语言集 */
export function ensureLowlightLoaded(): Promise<void> {
  if (loaded) return Promise.resolve();
  if (!loadPromise) {
    loadPromise = import("./code-languages-common.js")
      .then(({ common }) => {
        lowlight.register(common);
        // Mermaid 不在 lowlight common 中，注册为 plaintext 别名，避免触发误判的 highlightAuto
        lowlight.registerAlias({ plaintext: ["mermaid", "mmd"] });
        loaded = true;
      })
      .catch((err) => {
        loadPromise = null;
        throw err;
      });
  }
  return loadPromise;
}

interface HastNode {
  type?: string;
  value?: string;
  properties?: { className?: string[] };
  children?: HastNode[];
}

function flattenHast(nodes: readonly HastNode[], className: string[] = []): Array<{ text: string; classes: string[] }> {
  const out: Array<{ text: string; classes: string[] }> = [];
  for (const node of nodes) {
    const classes = [...className, ...(node.properties?.className ?? [])];
    if (node.children) {
      out.push(...flattenHast(node.children, classes));
    } else if (typeof node.value === "string") {
      out.push({ text: node.value, classes });
    }
  }
  return out;
}

function highlightCodeBlockNode(
  node: PMNode,
  pos: number,
  defaultLanguage: string | null,
): Decoration[] {
  const decorations: Decoration[] = [];
  const rawLang = (node.attrs["language"] as string | null) || defaultLanguage;
  const language = typeof rawLang === "string" ? rawLang.trim().toLowerCase() : "";
  const text = node.textContent;
  if (!text) return decorations;

  let tree: { children?: HastNode[] } | null = null;
  try {
    if (language && lowlight.registered(language)) {
      tree = lowlight.highlight(language, text) as { children?: HastNode[] };
    } else if (lowlight.listLanguages().length > 0) {
      tree = lowlight.highlightAuto(text) as { children?: HastNode[] };
    }
  } catch {
    return decorations;
  }
  if (!tree?.children) return decorations;

  let from = pos + 1;
  for (const leaf of flattenHast(tree.children)) {
    const to = from + leaf.text.length;
    if (leaf.classes.length > 0 && to > from) {
      decorations.push(Decoration.inline(from, to, { class: leaf.classes.join(" ") }));
    }
    from = to;
  }
  return decorations;
}

function buildCodeDecorations(doc: PMNode, name: string, defaultLanguage: string | null): DecorationSet {
  if (!loaded || lowlight.listLanguages().length === 0) {
    return DecorationSet.empty;
  }
  const decorations: Decoration[] = [];
  for (const { node, pos } of findChildren(doc, (n) => n.type.name === name)) {
    decorations.push(...highlightCodeBlockNode(node, pos, defaultLanguage));
  }
  return DecorationSet.create(doc, decorations);
}

function docHasCodeBlock(doc: PMNode, name: string): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (node.type.name === name) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function lazyLowlightPlugin(name: string, defaultLanguage: string | null): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: LOWLIGHT_PLUGIN_KEY,
    state: {
      init: (_, { doc }) => buildCodeDecorations(doc, name, defaultLanguage),
      apply(tr, decorationSet, _oldState, newState) {
        if (tr.getMeta(LOWLIGHT_REFRESH_META)) {
          return buildCodeDecorations(newState.doc, name, defaultLanguage);
        }
        if (!tr.docChanged) return decorationSet;
        if (!loaded || lowlight.listLanguages().length === 0) return DecorationSet.empty;

        // 先按本次事务映射既有装饰，再仅重算与修改区间重叠的代码块，避免单次按键触发全文档所有代码块重算。
        let mapped = decorationSet.map(tr.mapping, tr.doc);
        const changedRanges: Array<{ from: number; to: number }> = [];
        for (let i = 0; i < tr.mapping.maps.length; i++) {
          const stepMap = tr.mapping.maps[i]!;
          const rest = tr.mapping.slice(i + 1);
          stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
            const from = rest.map(newStart, -1);
            const to = rest.map(newEnd, 1);
            changedRanges.push({ from: Math.min(from, to), to: Math.max(from, to) });
          });
        }
        if (changedRanges.length === 0) return mapped;

        const stale: Decoration[] = [];
        const fresh: Decoration[] = [];
        tr.doc.descendants((node, pos) => {
          if (node.type.name !== name) return true;
          const end = pos + node.nodeSize;
          const overlaps = changedRanges.some((r) => r.from <= end && r.to >= pos);
          if (overlaps) {
            stale.push(...mapped.find(pos, end));
            fresh.push(...highlightCodeBlockNode(node, pos, defaultLanguage));
          }
          return false;
        });

        if (stale.length > 0) mapped = mapped.remove(stale);
        if (fresh.length > 0) mapped = mapped.add(tr.doc, fresh);
        return mapped;
      },
    },
    props: {
      decorations(state) {
        return LOWLIGHT_PLUGIN_KEY.getState(state) ?? DecorationSet.empty;
      },
    },
    view(editorView) {
      let triggered = false;
      const maybeLoad = (doc: PMNode) => {
        if (loaded || triggered) return;
        if (!docHasCodeBlock(doc, name)) return;
        triggered = true;
        void ensureLowlightLoaded().then(() => {
          if (!editorView.isDestroyed) {
            editorView.dispatch(editorView.state.tr.setMeta(LOWLIGHT_REFRESH_META, true));
          }
        });
      };

      maybeLoad(editorView.state.doc);
      return {
        update(view) {
          maybeLoad(view.state.doc);
        },
      };
    },
  });
}

export const CodeBlock = CodeBlockLowlight.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      wrap: {
        default: false,
        parseHTML: (el) => el.getAttribute("data-wrap") === "true",
        renderHTML: (attrs) => (attrs["wrap"] ? { "data-wrap": "true" } : {}),
      },
    };
  },

  addProseMirrorPlugins() {
    // 继承 CodeBlock 的基础插件，去掉父类自带的同步 LowlightPlugin，
    // 换成支持按需异步加载 + meta 刷新的 lazyLowlightPlugin
    const parentPlugins = (this.parent?.() ?? []).filter((p) => {
      const key = (p as { key?: string }).key ?? "";
      return !key.startsWith("lowlight$");
    });
    return [...parentPlugins, lazyLowlightPlugin(this.name, this.options.defaultLanguage ?? null)];
  },
});
