/**
 * 编辑器文字颜色与背景高亮色板（Notion 10 色对齐）。
 * 由 BubbleToolbar 与 BlockActionMenu 共同复用，颜色通过 tokens.css CSS 变量
 * 实现暗色/浅色双主题自动适配。
 */

export interface ColorSwatch {
  id: string;
  label: string;
  /** 写入 mark attrs.color 的值；null 代表恢复默认/清除标记 */
  value: string | null;
  /** 预览色值（用于色块/字色样本渲染） */
  preview: string;
}

export const NOTION_TEXT_COLORS: readonly ColorSwatch[] = [
  { id: "default", label: "默认文字", value: null, preview: "var(--ink)" },
  { id: "gray", label: "灰色文字", value: "var(--notion-text-gray)", preview: "var(--notion-text-gray)" },
  { id: "brown", label: "棕色文字", value: "var(--notion-text-brown)", preview: "var(--notion-text-brown)" },
  { id: "orange", label: "橙色文字", value: "var(--notion-text-orange)", preview: "var(--notion-text-orange)" },
  { id: "yellow", label: "黄色文字", value: "var(--notion-text-yellow)", preview: "var(--notion-text-yellow)" },
  { id: "green", label: "绿色文字", value: "var(--notion-text-green)", preview: "var(--notion-text-green)" },
  { id: "blue", label: "蓝色文字", value: "var(--notion-text-blue)", preview: "var(--notion-text-blue)" },
  { id: "purple", label: "紫色文字", value: "var(--notion-text-purple)", preview: "var(--notion-text-purple)" },
  { id: "pink", label: "粉色文字", value: "var(--notion-text-pink)", preview: "var(--notion-text-pink)" },
  { id: "red", label: "红色文字", value: "var(--notion-text-red)", preview: "var(--notion-text-red)" },
] as const;

export const NOTION_BG_COLORS: readonly ColorSwatch[] = [
  { id: "default", label: "默认背景", value: null, preview: "transparent" },
  { id: "gray", label: "灰色背景", value: "var(--notion-bg-gray)", preview: "var(--notion-bg-gray)" },
  { id: "brown", label: "棕色背景", value: "var(--notion-bg-brown)", preview: "var(--notion-bg-brown)" },
  { id: "orange", label: "橙色背景", value: "var(--notion-bg-orange)", preview: "var(--notion-bg-orange)" },
  { id: "yellow", label: "黄色背景", value: "var(--notion-bg-yellow)", preview: "var(--notion-bg-yellow)" },
  { id: "green", label: "绿色背景", value: "var(--notion-bg-green)", preview: "var(--notion-bg-green)" },
  { id: "blue", label: "蓝色背景", value: "var(--notion-bg-blue)", preview: "var(--notion-bg-blue)" },
  { id: "purple", label: "紫色背景", value: "var(--notion-bg-purple)", preview: "var(--notion-bg-purple)" },
  { id: "pink", label: "粉色背景", value: "var(--notion-bg-pink)", preview: "var(--notion-bg-pink)" },
  { id: "red", label: "红色背景", value: "var(--notion-bg-red)", preview: "var(--notion-bg-red)" },
] as const;
