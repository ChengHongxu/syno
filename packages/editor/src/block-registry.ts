/**
 * 统一块描述符注册表（BlockDescriptorRegistry）。
 *
 * 目标：新增块类型只需在一处注册 `BlockDescriptor`，自动贯通：
 * 1. Tiptap schema / extensions 组装；
 * 2. 块身份属性（BlockIdentity / BLOCK_NODE_TYPES）；
 * 3. 块树 ⇄ ProseMirror 编解码分类（container / void / atomic）；
 * 4. Markdown 导出与导入往返；
 * 5. 斜杠命令元信息。
 */
import type { AnyExtension, Extensions } from "@tiptap/core";
import type { Block, InputBlock } from "@syno/blocks";
import {
  QueryView,
  isQueryViewMarkdownStart,
  parseQueryViewMarkdown,
  serializeQueryViewMarkdown,
} from "./blocks/query-view.js";
import {
  McpAppWidget,
  isMcpAppWidgetMarkdownStart,
  parseMcpAppWidgetMarkdown,
  serializeMcpAppWidgetMarkdown,
} from "./blocks/mcp-app-widget.js";

export type BlockCategory = "basic" | "layout" | "media" | "database" | "advanced" | "widget";

export interface BlockSlashCommandMeta {
  title: string;
  description: string;
  group?: string;
  keywords?: readonly string[];
  icon?: string;
}

export interface BlockDescriptor {
  /** ProseMirror / BlockTree 节点类型名（全局唯一） */
  type: string;
  /** 语义分类 */
  category: BlockCategory;
  /** 是否为容器块（仅包含子块） */
  isContainer?: boolean;
  /** 是否为空块（无内联内容也无子块） */
  isVoid?: boolean;
  /** 是否为原子块（内容完全由 props/attrs 承载） */
  isAtomic?: boolean;
  /** 是否参与 blockId / author / lastEdit 块身份管理（默认 true） */
  hasBlockIdentity?: boolean;
  /** 对应的 Tiptap Node/Extension */
  extension: AnyExtension;
  /** 块树 → Markdown 投影 */
  toMarkdown?: (block: Block, indent: number) => string;
  /** Markdown 单行 → InputBlock 还原 */
  fromMarkdownLine?: (line: string) => InputBlock | null;
  /** 判断裁剪后单行是否为该块起始（用于打断段落合并） */
  isMarkdownStart?: (trimmedLine: string) => boolean;
  /** 可选斜杠菜单元信息 */
  slashCommand?: BlockSlashCommandMeta;
}

export interface RegisterBlockOptions {
  /** 是否允许覆盖已存在的同名块描述符（默认 false） */
  override?: boolean;
}

type RegistryListener = (type: string, descriptor: BlockDescriptor | null) => void;

export class BlockDescriptorRegistry {
  private readonly descriptors = new Map<string, BlockDescriptor>();
  private readonly listeners = new Set<RegistryListener>();

  register(desc: BlockDescriptor, opts: RegisterBlockOptions = {}): this {
    const type = desc.type.trim();
    if (!type) {
      throw new Error("BlockDescriptor.type 不能为空");
    }
    if (this.descriptors.has(type) && !opts.override) {
      throw new Error(`块类型已注册: ${type}（如需替换请显式传 override: true）`);
    }
    const normalized: BlockDescriptor = {
      ...desc,
      type,
      hasBlockIdentity: desc.hasBlockIdentity ?? true,
    };
    this.descriptors.set(type, normalized);
    for (const listener of this.listeners) listener(type, normalized);
    return this;
  }

  unregister(type: string): boolean {
    const existed = this.descriptors.delete(type);
    if (existed) {
      for (const listener of this.listeners) listener(type, null);
    }
    return existed;
  }

  has(type: string): boolean {
    return this.descriptors.has(type);
  }

  get(type: string): BlockDescriptor | undefined {
    return this.descriptors.get(type);
  }

  list(filter?: { category?: BlockCategory }): BlockDescriptor[] {
    const all = [...this.descriptors.values()];
    if (!filter?.category) return all;
    return all.filter((d) => d.category === filter.category);
  }

  extensions(): Extensions {
    return [...this.descriptors.values()].map((d) => d.extension);
  }

  identityTypes(): string[] {
    return [...this.descriptors.values()]
      .filter((d) => d.hasBlockIdentity !== false)
      .map((d) => d.type);
  }

  containerTypes(): string[] {
    return [...this.descriptors.values()].filter((d) => d.isContainer).map((d) => d.type);
  }

  voidTypes(): string[] {
    return [...this.descriptors.values()].filter((d) => d.isVoid).map((d) => d.type);
  }

  atomicTypes(): string[] {
    return [...this.descriptors.values()].filter((d) => d.isAtomic).map((d) => d.type);
  }

  toMarkdown(block: Block, indent: number): string | null {
    const desc = this.descriptors.get(block.type);
    if (!desc?.toMarkdown) return null;
    return desc.toMarkdown(block, indent);
  }

  fromMarkdownLine(line: string): InputBlock | null {
    for (const desc of this.descriptors.values()) {
      if (!desc.fromMarkdownLine) continue;
      const parsed = desc.fromMarkdownLine(line);
      if (parsed) return parsed;
    }
    return null;
  }

  isMarkdownStart(trimmedLine: string): boolean {
    for (const desc of this.descriptors.values()) {
      if (desc.isMarkdownStart?.(trimmedLine)) return true;
    }
    return false;
  }

  subscribe(listener: RegistryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/** 全局默认扩展块注册表（内置预注册 queryView 与 mcpAppWidget） */
export const defaultBlockRegistry = new BlockDescriptorRegistry()
  .register({
    type: "queryView",
    category: "database",
    isAtomic: true,
    extension: QueryView,
    toMarkdown: serializeQueryViewMarkdown,
    fromMarkdownLine: parseQueryViewMarkdown,
    isMarkdownStart: isQueryViewMarkdownStart,
    slashCommand: {
      title: "跨库查询视图",
      description: "按类型、标签、复核状态实时汇总跨空间页面",
      group: "数据库",
      keywords: ["query", "bases", "view", "filter", "查询", "跨库查询", "视图"],
      icon: "queryView",
    },
  })
  .register({
    type: "mcpAppWidget",
    category: "widget",
    isAtomic: true,
    extension: McpAppWidget,
    toMarkdown: serializeMcpAppWidgetMarkdown,
    fromMarkdownLine: parseMcpAppWidgetMarkdown,
    isMarkdownStart: isMcpAppWidgetMarkdownStart,
    slashCommand: {
      title: "MCP App 沙箱组件",
      description: "嵌入 SEP-1865 隔离沙箱交互式扩展组件",
      group: "高级块",
      keywords: ["widget", "mcp", "app", "iframe", "plugin", "组件", "沙箱", "插件"],
      icon: "mcpWidget",
    },
  });
