/**
 * 应用的图标集合。
 *
 * 之前每个用到图标的地方都自己写一份内联 SVG 或拿文字符号顶上（`✕`、`☐`、`•`、
 * `▦`）——文字符号在不同字体下形状和基线都不一样，斜杠菜单里那排小方块一换字体
 * 就歪。这里统一成一套 stroke 图标：尺寸只用 16 / 20 两档，线宽 2（16px）
 * 与 1.5（20px），颜色继承 currentColor，由使用处用 CSS 决定。
 *
 * 路径取自 Lucide（ISC 许可）的常见形状，只抽仓库里真正用到的那些，
 * 不为图标引一个图标库：整个包只有一个文件，tree-shaking 之外还省掉一次依赖。
 */
import type { ReactNode, SVGProps } from "react";

export type IconSize = 16 | 20;

interface IconProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  size?: IconSize;
}

/** 所有图标共用的外壳；stroke-width 随尺寸走，小图标稍粗才不显虚 */
function Svg({ size = 16, children, ...rest }: IconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={size === 16 ? 2 : 1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

/* ── 通用 ── */

export function XIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </Svg>
  );
}

/* ── 斜杠菜单 ── */

export function ParagraphIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M13 4v16" />
      <path d="M17 4v16" />
      <path d="M19 4H9.5a4.5 4.5 0 0 0 0 9H13" />
    </Svg>
  );
}

/** 标题 1/2/3 共用一个字形，靠 body 里的数字区分（和 H1/H2/H3 的记号一致） */
export function HeadingIcon({ level, ...props }: IconProps & { level: 1 | 2 | 3 }) {
  return (
    <Svg {...props}>
      <path d="M4 6v12" />
      <path d="M12 6v12" />
      <path d="M4 12h8" />
      <text
        x="16"
        y="19"
        fontSize="11"
        stroke="none"
        fill="currentColor"
        textAnchor="middle"
        style={{ fontFamily: "var(--font-mono)", fontWeight: 600 }}
      >
        {level}
      </text>
    </Svg>
  );
}

export function BulletListIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M8 6h13" />
      <path d="M8 12h13" />
      <path d="M8 18h13" />
      <path d="M3 6h.01" />
      <path d="M3 12h.01" />
      <path d="M3 18h.01" />
    </Svg>
  );
}

export function OrderedListIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 6h11" />
      <path d="M10 12h11" />
      <path d="M10 18h11" />
      <path d="M4 6h1v4" />
      <path d="M4 10h2" />
      <path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1" />
    </Svg>
  );
}

export function TaskListIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="5" width="6" height="6" rx="1" />
      <path d="m4.5 8 1.5 1.5L7.5 7" />
      <path d="M13 8h8" />
      <path d="M13 16h8" />
      <path d="M3 16h6" />
    </Svg>
  );
}

export function QuoteIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 11H6a1 1 0 0 1-1-1V8a2 2 0 0 1 2-2h1" />
      <path d="M10 11c0 4-2 6-5 7" />
      <path d="M19 11h-4a1 1 0 0 1-1-1V8a2 2 0 0 1 2-2h1" />
      <path d="M19 11c0 4-2 6-5 7" />
    </Svg>
  );
}

export function CodeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m8 6-6 6 6 6" />
      <path d="m16 6 6 6-6 6" />
    </Svg>
  );
}

export function DividerIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 12h18" />
      <path d="M6 7h12" opacity=".4" />
      <path d="M6 17h12" opacity=".4" />
    </Svg>
  );
}

export function CalloutIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 8v5" />
      <path d="M12 17h.01" />
      <rect x="3" y="3" width="18" height="18" rx="4" />
    </Svg>
  );
}

export function ToggleIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m9 6 6 6-6 6" />
      <path d="M4 4v16" opacity=".35" />
    </Svg>
  );
}

export function PageLinkIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14 4h6v6" />
      <path d="M20 4 10 14" />
      <path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
    </Svg>
  );
}

export function BlockRefIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M9 5c-2.5 2-4 4.5-4 7s1.5 5 4 7" />
      <path d="M15 5c2.5 2 4 4.5 4 7s-1.5 5-4 7" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
    </Svg>
  );
}

export function EmbedBlockIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 8h10" />
      <path d="M7 12h7" />
      <path d="M7 16h5" />
    </Svg>
  );
}

export function TableIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 10h18" />
      <path d="M9 10v10" />
    </Svg>
  );
}

export function InlineDatabaseIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <ellipse cx="12" cy="6" rx="8" ry="3" />
      <path d="M4 6v6c0 1.66 3.58 3 8 3s8-1.34 8-3V6" />
      <path d="M4 12v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6" />
    </Svg>
  );
}

export function LinkedDatabaseIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="5" width="14" height="15" rx="2" />
      <path d="M3 10h14" />
      <path d="M8 10v10" />
      <path d="M15 4h5v5" />
      <path d="M20 4 13 11" />
    </Svg>
  );
}

export function ImageIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="8.5" cy="9.5" r="1.5" />
      <path d="m21 16-4.5-4.5L7 20" />
    </Svg>
  );
}

export function Columns2Icon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M12 4v16" />
    </Svg>
  );
}

export function Columns3Icon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16M15 4v16" />
    </Svg>
  );
}

export function ToggleHeadingIcon({ level, ...props }: IconProps & { level: 1 | 2 | 3 }) {
  return (
    <Svg {...props}>
      <path d="m4 8 4 4-4 4" />
      <path d="M11 7v10M16 7v10M11 12h5" />
      <text
        x="20"
        y="19"
        fontSize="9"
        stroke="none"
        fill="currentColor"
        textAnchor="middle"
        style={{ fontFamily: "var(--font-mono)", fontWeight: 600 }}
      >
        {level}
      </text>
    </Svg>
  );
}

export function MathIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M18 5H7l6 7-6 7h11" />
    </Svg>
  );
}

export function BookmarkIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18l-6-4-6 4V4z" />
    </Svg>
  );
}

export function FileAttachIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </Svg>
  );
}

export function CommentIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
    </Svg>
  );
}

export function HistoryIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l3 2" />
    </Svg>
  );
}

export function QueryViewIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="10" cy="10" r="6" />
      <path d="m20 20-4.2-4.2" />
      <path d="M7.5 10h5M10 7.5v5" />
    </Svg>
  );
}

export function McpWidgetIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18" />
      <path d="m10 14 2 2 4-4" />
    </Svg>
  );
}

export function TemplateIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M8 8h8M8 12h8M8 16h5" />
    </Svg>
  );
}

/* ── 按名字查表 ── */

/**
 * 斜杠菜单的定义在 `.ts` 文件里（还挂着 Tiptap 扩展），那里不能写 JSX，
 * 所以菜单项只存名字，渲染时在这里查组件。名字表也一并充当白名单：
 * 写错名字是类型错误，而不是运行时一个空白方块。
 */
export const SLASH_ICONS = {
  paragraph: ParagraphIcon,
  heading1: (p: IconProps) => <HeadingIcon {...p} level={1} />,
  heading2: (p: IconProps) => <HeadingIcon {...p} level={2} />,
  heading3: (p: IconProps) => <HeadingIcon {...p} level={3} />,
  bulletList: BulletListIcon,
  orderedList: OrderedListIcon,
  taskList: TaskListIcon,
  quote: QuoteIcon,
  code: CodeIcon,
  divider: DividerIcon,
  callout: CalloutIcon,
  toggle: ToggleIcon,
  toggleH1: (p: IconProps) => <ToggleHeadingIcon {...p} level={1} />,
  toggleH2: (p: IconProps) => <ToggleHeadingIcon {...p} level={2} />,
  toggleH3: (p: IconProps) => <ToggleHeadingIcon {...p} level={3} />,
  columns2: Columns2Icon,
  columns3: Columns3Icon,
  subpage: FileDocIcon,
  math: MathIcon,
  bookmark: BookmarkIcon,
  file: FileAttachIcon,
  pageLink: PageLinkIcon,
  blockRef: BlockRefIcon,
  embedBlock: EmbedBlockIcon,
  table: TableIcon,
  inlineDatabase: InlineDatabaseIcon,
  linkedDatabase: LinkedDatabaseIcon,
  queryView: QueryViewIcon,
  mcpWidget: McpWidgetIcon,
  template: TemplateIcon,
  image: ImageIcon,
  toc: TocIcon,
} as const;

export type SlashIconName = keyof typeof SLASH_ICONS;

export function ExternalLinkIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6" />
    </Svg>
  );
}

/* ── 主题 ── */

export function SunIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4" />
    </Svg>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
    </Svg>
  );
}

/** 跟随系统：一台显示器。和「亮/暗」区分开，它不是一种颜色而是一种策略 */
export function MonitorIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </Svg>
  );
}

/** 公开分享图标：地球 / 外链节点 */
export function ShareIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 0 0 18M12 3a14 14 0 0 1 0 18" />
    </Svg>
  );
}

/** 快速捕获图标：闪电 */
export function BoltIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z" />
    </Svg>
  );
}

/** 沉浸阅读模式图标：翻开的书 */
export function BookOpenIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H10a2 2 0 0 1 2 2v14.5a1.5 1.5 0 0 0-1.5-1.5h-6A2.5 2.5 0 0 0 2 20.5V5.5Z" />
      <path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H14a2 2 0 0 0-2 2v14.5a1.5 1.5 0 0 1 1.5-1.5h6A2.5 2.5 0 0 1 22 20.5V5.5Z" />
    </Svg>
  );
}

/** 返回编辑图标：铅笔 */
export function EditIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </Svg>
  );
}

/** 文档目录（TOC）图标 */
export function TocIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 6h16M4 12h11M4 18h14" />
    </Svg>
  );
}

/** 收藏星标图标 */
export function StarIcon({ filled = false, ...props }: IconProps & { filled?: boolean }) {
  return (
    <Svg {...props} fill={filled ? "currentColor" : "none"}>
      <path d="m12 2.8 2.85 5.77 6.37.93-4.61 4.49 1.09 6.34L12 17.34l-5.7 2.99 1.09-6.34-4.61-4.49 6.37-.93L12 2.8z" />
    </Svg>
  );
}

/** 复制链接图标 */
export function LinkIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </Svg>
  );
}

/** 对勾图标 */
export function CheckIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 6 9 17l-5-5" />
    </Svg>
  );
}

/** 锁定图标 */
export function LockIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="4" y="11" width="16" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </Svg>
  );
}

/** 复制/副本图标 */
export function CopyIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </Svg>
  );
}

/** 回收站/删除图标 */
export function TrashIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 6h18" />
      <path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2" />
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
    </Svg>
  );
}

export function EyeIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </Svg>
  );
}

export function RestoreIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="m9 14-5-5 5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </Svg>
  );
}

/** 设置齿轮图标 */
export function SettingsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </Svg>
  );
}

/** 文档页面图标（单色线性，适配暗色卡片与弹窗） */
export function FileDocIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </Svg>
  );
}

/** Agent 标识图标（六边形 + 中心核，与作者边注字形语义一致） */
export function AgentIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 2.5 20.5 7.5v9L12 21.5 3.5 16.5v-9L12 2.5Z" />
      <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
    </Svg>
  );
}
