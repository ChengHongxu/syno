/**
 * CodeBlock：接入 lowlight 语法高亮与软换行（wrap）属性。
 *
 * 设计要点：
 * - 节点名保持 "codeBlock"，与块树、Markdown、已有协作数据完全兼容。
 * - lowlight 核心与语法集（common，37 种常用语言）均按需异步加载进独立 chunk，
 *   不污染首屏、普通文档打开预算与开发态冷启动；加载完成后通过事务 meta 原地刷新
 *   Decoration，不改文档内容、不污染撤销栈与 Yjs 历史。
 * - 规范化围栏语言 token（如 `python title:customize` → `python`），未知显式语言与
 *   纯文本/Mermaid 直接跳过（绝不对未知语言执行 37 语法 highlightAuto）。
 * - 模块级 500 项 LRU 高亮 span 缓存 + 12ms 首帧预算与空闲切片增量回填。
 * - wrap 属性（boolean，默认 false）随 block.props 持久化。
 */
import { findChildren, type Node as TiptapNode } from "@tiptap/core";
import type { CodeBlockLowlightOptions } from "@tiptap/extension-code-block-lowlight";
import StarterKit from "@tiptap/starter-kit";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { Node as PMNode } from "@tiptap/pm/model";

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

const LANGUAGE_ALIASES: Record<string, string> = {
  py: "python",
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  yml: "yaml",
  html: "xml",
  htm: "xml",
  svg: "xml",
  xhtml: "xml",
  md: "markdown",
  mmd: "mermaid",
  rs: "rust",
  cs: "csharp",
  "c#": "csharp",
  h: "cpp",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  "c++": "cpp",
  golang: "go",
  rb: "ruby",
  kt: "kotlin",
  pl: "perl",
  toml: "ini",
  mk: "makefile",
  gql: "graphql",
  objc: "objectivec",
  mm: "objectivec",
  vb: "vbnet",
  wat: "wasm",
  ino: "arduino",
  patch: "diff",
  sass: "scss",
};

const SKIP_HIGHLIGHT_LANGUAGES = new Set([
  "plaintext",
  "text",
  "txt",
  "plain",
  "mermaid",
  "mmd",
  "none",
  "raw",
]);

/** 仅对真正未标定语言的短代码块（<=2500 字符）在精选高频子集上做自动检测 */
const AUTO_DETECT_SUBSET = [
  "python",
  "typescript",
  "javascript",
  "bash",
  "json",
  "sql",
  "cpp",
  "xml",
];
const AUTO_DETECT_MAX_CHARS = 2500;

/**
 * 归一化代码块语言标识：
 * - 提取首个空白分隔 token（支持 `python title:customize` / `cpp title:kernel.cpp fold` 等围栏元信息）
 * - 去掉前导 `.` 并转小写
 * - 映射常见别名（`py`→`python`、`ts`/`tsx`→`typescript`、`mmd`→`mermaid` 等）
 */
export function normalizeCodeLanguage(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const spaceIdx = trimmed.search(/\s/);
  const firstToken = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const cleaned = firstToken.replace(/^\.+/, "");
  if (!cleaned) return "";
  return LANGUAGE_ALIASES[cleaned] ?? cleaned;
}

export interface LowlightHastNode {
  type?: string;
  value?: string;
  properties?: { className?: string[] };
  children?: LowlightHastNode[];
}

export interface LowlightRoot {
  type: "root";
  children: LowlightHastNode[];
  data?: Record<string, unknown>;
}

export interface LazyLowlight {
  highlight(language: string, value: string, options?: { prefix?: string }): LowlightRoot;
  highlightAuto(
    value: string,
    options?: { prefix?: string; subset?: string[] },
  ): LowlightRoot;
  registered(aliasOrName: string): boolean;
  listLanguages(): string[];
  register(...args: unknown[]): void;
  registerAlias(...args: unknown[]): void;
}

type RealLowlightInstance = {
  highlight: (language: string, value: string, options?: { prefix?: string }) => unknown;
  highlightAuto: (value: string, options?: { prefix?: string; subset?: string[] }) => unknown;
  registered: (aliasOrName: string) => boolean;
  listLanguages: () => string[];
  register: (...args: unknown[]) => void;
  registerAlias: (...args: unknown[]) => void;
};

let lowlightInstance: RealLowlightInstance | null = null;
let loadPromise: Promise<void> | null = null;
let loaded = false;

/** 轻量延迟代理：在真正遇到代码块前不静态加载 lowlight / highlight.js */
export const lowlight: LazyLowlight = {
  highlight(language, value, options) {
    if (!lowlightInstance) {
      return { type: "root", children: value ? [{ type: "text", value }] : [] };
    }
    return lowlightInstance.highlight(language, value, options) as LowlightRoot;
  },
  highlightAuto(value, options) {
    if (!lowlightInstance) {
      return { type: "root", children: value ? [{ type: "text", value }] : [] };
    }
    return lowlightInstance.highlightAuto(value, options) as LowlightRoot;
  },
  registered(aliasOrName) {
    return lowlightInstance ? lowlightInstance.registered(aliasOrName) : false;
  },
  listLanguages() {
    return lowlightInstance ? lowlightInstance.listLanguages() : [];
  },
  register(...args) {
    lowlightInstance?.register(...args);
  },
  registerAlias(...args) {
    lowlightInstance?.registerAlias(...args);
  },
};

export const LOWLIGHT_REFRESH_META = "synoLowlightRefresh";
export const LOWLIGHT_PATCH_META = "synoLowlightPatch";

interface PendingCodeBlock {
  pos: number;
  size: number;
}

interface LowlightPluginState {
  decorations: DecorationSet;
  pending: PendingCodeBlock[];
}

interface LowlightPatchPayload {
  doc: PMNode;
  patchedRanges: Array<{ from: number; to: number }>;
  added: Decoration[];
  remaining: PendingCodeBlock[];
}

const EMPTY_PLUGIN_STATE: LowlightPluginState = {
  decorations: DecorationSet.empty,
  pending: [],
};

const LOWLIGHT_PLUGIN_KEY = new PluginKey<LowlightPluginState>("synoLowlight");

/** 检查 common 语言集是否已完成注册 */
export function isLowlightLoaded(): boolean {
  return loaded;
}

/** 幂等地异步加载并注册 lowlight 核心与 `common` 语言集 */
export function ensureLowlightLoaded(): Promise<void> {
  if (loaded) return Promise.resolve();
  if (!loadPromise) {
    loadPromise = import("./code-languages-common.js")
      .then(({ createLowlight, common }) => {
        const instance = createLowlight() as unknown as RealLowlightInstance;
        instance.register(common);
        // Mermaid 不在 lowlight common 中，注册为 plaintext 别名，避免触发误判的 highlightAuto
        instance.registerAlias({ plaintext: ["mermaid", "mmd"] });
        lowlightInstance = instance;
        loaded = true;
      })
      .catch((err) => {
        loadPromise = null;
        throw err;
      });
  }
  return loadPromise;
}

export interface HighlightSpan {
  from: number;
  to: number;
  className: string;
}

const EMPTY_SPANS: readonly HighlightSpan[] = [];
const HIGHLIGHT_CACHE_MAX = 500;
const highlightCache = new Map<string, readonly HighlightSpan[]>();
let highlightCacheHits = 0;
let highlightCacheMisses = 0;

function getCachedSpans(key: string): readonly HighlightSpan[] | undefined {
  const hit = highlightCache.get(key);
  if (hit !== undefined) {
    highlightCache.delete(key);
    highlightCache.set(key, hit);
  }
  return hit;
}

function setCachedSpans(key: string, spans: readonly HighlightSpan[]): void {
  if (highlightCache.has(key)) {
    highlightCache.delete(key);
  } else if (highlightCache.size >= HIGHLIGHT_CACHE_MAX) {
    const oldest = highlightCache.keys().next().value;
    if (oldest !== undefined) highlightCache.delete(oldest);
  }
  highlightCache.set(key, spans);
}

/** 清空模块级语法高亮 LRU 缓存（供单测与诊断使用） */
export function clearHighlightCache(): void {
  highlightCache.clear();
  highlightCacheHits = 0;
  highlightCacheMisses = 0;
}

/** 读取语法高亮 LRU 缓存统计（供单测验证命中率） */
export function getHighlightCacheStats(): { size: number; hits: number; misses: number } {
  return {
    size: highlightCache.size,
    hits: highlightCacheHits,
    misses: highlightCacheMisses,
  };
}

function collectHastSpans(
  nodes: readonly LowlightHastNode[],
  inheritedClass: string,
  offsetRef: { pos: number },
  out: HighlightSpan[],
): void {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    const own = node.properties?.className;
    const cls =
      own && own.length > 0
        ? inheritedClass
          ? `${inheritedClass} ${own.join(" ")}`
          : own.join(" ")
        : inheritedClass;
    if (node.children) {
      collectHastSpans(node.children, cls, offsetRef, out);
    } else if (typeof node.value === "string") {
      const len = node.value.length;
      if (len > 0) {
        const from = offsetRef.pos;
        const to = from + len;
        if (cls) {
          out.push({ from, to, className: cls });
        }
        offsetRef.pos = to;
      }
    }
  }
}

/**
 * 计算单个代码块的块内相对高亮区间（带 500 项 LRU 缓存）。
 * - 纯文本 / Mermaid / 未注册的显式语言：0ms 直接返回空数组，绝不退化到 37 语言 highlightAuto。
 * - 未指定语言：仅在 text.length <= 2500 时使用精简 8 语言子集自动识别。
 */
export function computeCodeHighlightSpans(
  rawLang: string | null | undefined,
  text: string,
): readonly HighlightSpan[] {
  if (!text) return EMPTY_SPANS;
  const language = normalizeCodeLanguage(rawLang);
  if (language && SKIP_HIGHLIGHT_LANGUAGES.has(language)) return EMPTY_SPANS;
  if (!loaded || !lowlightInstance) return EMPTY_SPANS;
  if (language && !lowlightInstance.registered(language)) return EMPTY_SPANS;
  if (!language && text.length > AUTO_DETECT_MAX_CHARS) return EMPTY_SPANS;

  const cacheKey = `${language}\0${text}`;
  const cached = getCachedSpans(cacheKey);
  if (cached !== undefined) {
    highlightCacheHits++;
    return cached;
  }
  highlightCacheMisses++;

  let tree: LowlightRoot | null = null;
  try {
    if (language) {
      tree = lowlightInstance.highlight(language, text) as LowlightRoot;
    } else {
      tree = lowlightInstance.highlightAuto(text, { subset: AUTO_DETECT_SUBSET }) as LowlightRoot;
    }
  } catch {
    return EMPTY_SPANS;
  }
  if (!tree?.children || tree.children.length === 0) {
    setCachedSpans(cacheKey, EMPTY_SPANS);
    return EMPTY_SPANS;
  }

  const spans: HighlightSpan[] = [];
  collectHastSpans(tree.children, "", { pos: 0 }, spans);
  const result = spans.length > 0 ? spans : EMPTY_SPANS;
  setCachedSpans(cacheKey, result);
  return result;
}

function appendCodeBlockDecorations(
  node: PMNode,
  pos: number,
  defaultLanguage: string | null,
  out: Decoration[],
): void {
  const rawLang = (node.attrs["language"] as string | null) || defaultLanguage;
  const spans = computeCodeHighlightSpans(rawLang, node.textContent);
  if (spans.length === 0) return;
  const base = pos + 1;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    out.push(Decoration.inline(base + s.from, base + s.to, { class: s.className }));
  }
}

const SYNC_HIGHLIGHT_BLOCK_THRESHOLD = 12;
const INITIAL_SYNC_BUDGET_MS = 12;
const IDLE_SLICE_BUDGET_MS = 12;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function buildCodeDecorations(
  doc: PMNode,
  name: string,
  defaultLanguage: string | null,
  allowIdleSlice: boolean,
): LowlightPluginState {
  if (!loaded || !lowlightInstance) {
    return EMPTY_PLUGIN_STATE;
  }
  const blocks = findChildren(doc, (n) => n.type.name === name);
  if (blocks.length === 0) return EMPTY_PLUGIN_STATE;

  const shouldSlice = allowIdleSlice && blocks.length > SYNC_HIGHLIGHT_BLOCK_THRESHOLD;
  const startedAt = shouldSlice ? nowMs() : 0;
  const decorations: Decoration[] = [];
  const pending: PendingCodeBlock[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const { node, pos } = blocks[i]!;
    appendCodeBlockDecorations(node, pos, defaultLanguage, decorations);
    if (shouldSlice && i + 1 < blocks.length && nowMs() - startedAt >= INITIAL_SYNC_BUDGET_MS) {
      for (let j = i + 1; j < blocks.length; j++) {
        const rest = blocks[j]!;
        pending.push({ pos: rest.pos, size: rest.node.nodeSize });
      }
      break;
    }
  }

  return {
    decorations: decorations.length > 0 ? DecorationSet.create(doc, decorations) : DecorationSet.empty,
    pending,
  };
}

function docHasHighlightableCodeBlock(
  doc: PMNode,
  name: string,
  defaultLanguage: string | null,
): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (node.type.name === name) {
      const rawLang = (node.attrs["language"] as string | null) || defaultLanguage;
      const lang = normalizeCodeLanguage(rawLang);
      if (!lang || !SKIP_HIGHLIGHT_LANGUAGES.has(lang)) {
        found = true;
      }
      return false;
    }
    return true;
  });
  return found;
}

function collectChangedRanges(tr: Transaction): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  for (let i = 0; i < tr.mapping.maps.length; i++) {
    const stepMap = tr.mapping.maps[i]!;
    const rest = tr.mapping.slice(i + 1);
    let hadMapRange = false;
    stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      hadMapRange = true;
      const from = rest.map(newStart, -1);
      const to = rest.map(newEnd, 1);
      ranges.push({ from: Math.min(from, to), to: Math.max(from, to) });
    });
    if (!hadMapRange) {
      // 处理 AttrStep（setNodeAttribute）与 MarkStep 等 StepMap 为空的事务步
      const step = tr.steps[i] as { pos?: number; from?: number; to?: number } | undefined;
      if (step && typeof step.pos === "number") {
        const mappedPos = rest.map(step.pos, -1);
        ranges.push({ from: mappedPos, to: mappedPos + 1 });
      } else if (step && typeof step.from === "number" && typeof step.to === "number") {
        const from = rest.map(step.from, -1);
        const to = rest.map(step.to, 1);
        ranges.push({ from: Math.min(from, to), to: Math.max(from, to) });
      }
    }
  }
  return ranges;
}

function lazyLowlightPlugin(name: string, defaultLanguage: string | null): Plugin<LowlightPluginState> {
  const canSlice = typeof window !== "undefined";

  return new Plugin<LowlightPluginState>({
    key: LOWLIGHT_PLUGIN_KEY,
    state: {
      init: (_, { doc }) => buildCodeDecorations(doc, name, defaultLanguage, canSlice),
      apply(tr, pluginState, _oldState, newState) {
        if (tr.getMeta(LOWLIGHT_REFRESH_META)) {
          return buildCodeDecorations(newState.doc, name, defaultLanguage, canSlice);
        }

        const patch = tr.getMeta(LOWLIGHT_PATCH_META) as LowlightPatchPayload | undefined;
        if (patch) {
          if (patch.doc !== newState.doc) return pluginState;
          let nextDecs = pluginState.decorations;
          if (patch.patchedRanges.length > 0) {
            const stale: Decoration[] = [];
            for (let i = 0; i < patch.patchedRanges.length; i++) {
              const r = patch.patchedRanges[i]!;
              if (r.to - 1 >= r.from + 1) {
                const found = nextDecs.find(r.from + 1, r.to - 1);
                for (let j = 0; j < found.length; j++) stale.push(found[j]!);
              }
            }
            if (stale.length > 0) nextDecs = nextDecs.remove(stale);
          }
          if (patch.added.length > 0) {
            nextDecs = nextDecs.add(newState.doc, patch.added);
          }
          return {
            decorations: nextDecs,
            pending: patch.remaining,
          };
        }

        if (!tr.docChanged) return pluginState;
        if (!loaded || !lowlightInstance) return EMPTY_PLUGIN_STATE;

        // 先按本次事务映射既有装饰，再仅通过 nodesBetween 重算与修改区间重叠的代码块
        let mapped = pluginState.decorations.map(tr.mapping, tr.doc);
        const changedRanges = collectChangedRanges(tr);

        let nextPending = pluginState.pending;
        if (nextPending.length > 0) {
          const remapped: PendingCodeBlock[] = [];
          for (let i = 0; i < nextPending.length; i++) {
            const item = nextPending[i]!;
            const res = tr.mapping.mapResult(item.pos, 1);
            if (res.deleted) continue;
            const node = res.pos >= 0 && res.pos < tr.doc.content.size ? tr.doc.nodeAt(res.pos) : null;
            if (!node || node.type.name !== name) continue;
            const end = res.pos + node.nodeSize;
            const touched = changedRanges.some((r) => r.from <= end && r.to >= res.pos);
            if (!touched) {
              remapped.push({ pos: res.pos, size: node.nodeSize });
            }
          }
          nextPending = remapped;
        }

        if (changedRanges.length === 0) {
          return { decorations: mapped, pending: nextPending };
        }

        const docSize = tr.doc.content.size;
        if (docSize === 0) return EMPTY_PLUGIN_STATE;

        const stale: Decoration[] = [];
        const fresh: Decoration[] = [];
        const visited = new Set<number>();

        for (let i = 0; i < changedRanges.length; i++) {
          const r = changedRanges[i]!;
          const from = Math.max(0, Math.min(docSize, r.from - 1));
          const to = Math.max(from, Math.min(docSize, r.to + 1));
          if (from === to) continue;
          tr.doc.nodesBetween(from, to, (node, pos) => {
            if (node.type.name !== name) return true;
            if (visited.has(pos)) return false;
            visited.add(pos);
            const end = pos + node.nodeSize;
            if (end - 1 >= pos + 1) {
              const oldDecs = mapped.find(pos + 1, end - 1);
              for (let j = 0; j < oldDecs.length; j++) stale.push(oldDecs[j]!);
            }
            appendCodeBlockDecorations(node, pos, defaultLanguage, fresh);
            return false;
          });
        }

        if (stale.length > 0) mapped = mapped.remove(stale);
        if (fresh.length > 0) mapped = mapped.add(tr.doc, fresh);
        return { decorations: mapped, pending: nextPending };
      },
    },
    props: {
      decorations(state) {
        return LOWLIGHT_PLUGIN_KEY.getState(state)?.decorations ?? DecorationSet.empty;
      },
    },
    view(editorView) {
      let triggered = false;
      let idleHandle: number | null = null;
      let idleKind: "ric" | "timeout" | null = null;

      const cancelIdle = () => {
        if (idleHandle === null) return;
        if (idleKind === "ric" && typeof window !== "undefined" && typeof window.cancelIdleCallback === "function") {
          window.cancelIdleCallback(idleHandle);
        } else {
          globalThis.clearTimeout(idleHandle);
        }
        idleHandle = null;
        idleKind = null;
      };

      const scheduleNextSlice = () => {
        if (idleHandle !== null || editorView.isDestroyed || !loaded) return;
        const st = LOWLIGHT_PLUGIN_KEY.getState(editorView.state);
        if (!st || st.pending.length === 0) return;

        const runSlice = (deadline?: { timeRemaining: () => number }) => {
          idleHandle = null;
          idleKind = null;
          if (editorView.isDestroyed || !loaded) return;
          const cur = LOWLIGHT_PLUGIN_KEY.getState(editorView.state);
          if (!cur || cur.pending.length === 0) return;

          const doc = editorView.state.doc;
          const budgetMs = deadline
            ? Math.max(4, Math.min(IDLE_SLICE_BUDGET_MS, deadline.timeRemaining()))
            : IDLE_SLICE_BUDGET_MS;
          const startedAt = nowMs();
          const added: Decoration[] = [];
          const patchedRanges: Array<{ from: number; to: number }> = [];
          let idx = 0;

          while (idx < cur.pending.length) {
            const item = cur.pending[idx]!;
            idx++;
            const node = item.pos >= 0 && item.pos < doc.content.size ? doc.nodeAt(item.pos) : null;
            if (node && node.type.name === name) {
              patchedRanges.push({ from: item.pos, to: item.pos + node.nodeSize });
              appendCodeBlockDecorations(node, item.pos, defaultLanguage, added);
            }
            if (idx < cur.pending.length && nowMs() - startedAt >= budgetMs) {
              break;
            }
          }

          const remaining = cur.pending.slice(idx);
          const payload: LowlightPatchPayload = { doc, patchedRanges, added, remaining };
          editorView.dispatch(editorView.state.tr.setMeta(LOWLIGHT_PATCH_META, payload));
        };

        if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
          idleKind = "ric";
          idleHandle = window.requestIdleCallback(runSlice, { timeout: 120 });
        } else {
          idleKind = "timeout";
          idleHandle = globalThis.setTimeout(() => runSlice(), 0) as unknown as number;
        }
      };

      const maybeLoad = (doc: PMNode) => {
        if (loaded || triggered) return;
        if (!docHasHighlightableCodeBlock(doc, name, defaultLanguage)) return;
        triggered = true;
        void ensureLowlightLoaded().then(() => {
          if (!editorView.isDestroyed) {
            editorView.dispatch(editorView.state.tr.setMeta(LOWLIGHT_REFRESH_META, true));
          }
        });
      };

      maybeLoad(editorView.state.doc);
      scheduleNextSlice();
      return {
        update(view, prevState) {
          if (!loaded && !triggered && (!prevState || prevState.doc !== view.state.doc)) {
            maybeLoad(view.state.doc);
          }
          scheduleNextSlice();
        },
        destroy() {
          cancelIdle();
        },
      };
    },
  });
}

function extractStarterKitCodeBlock(): TiptapNode<CodeBlockLowlightOptions, unknown> {
  const addExtensions = StarterKit.config.addExtensions;
  const list = addExtensions?.call({ options: {} } as never) ?? [];
  const found = list.find((ext) => ext.name === "codeBlock");
  if (!found) {
    throw new Error("StarterKit 中缺少扩展: codeBlock");
  }
  return found as TiptapNode<CodeBlockLowlightOptions, unknown>;
}

export const CodeBlock = extractStarterKitCodeBlock().extend<CodeBlockLowlightOptions>({
  addOptions() {
    return {
      ...this.parent?.(),
      lowlight,
      languageClassPrefix: "language-",
      exitOnTripleEnter: true,
      exitOnArrowDown: true,
      exitOnArrowUp: true,
      defaultLanguage: null,
      enableTabIndentation: false,
      tabSize: 4,
      HTMLAttributes: {},
    };
  },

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
    const parentPlugins = this.parent?.() ?? [];
    return [...parentPlugins, lazyLowlightPlugin(this.name, this.options.defaultLanguage ?? null)];
  },
});
