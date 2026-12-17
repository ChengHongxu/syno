/**
 * 应用的图标集合。
 *
 * 之前每个用到图标的地方都自己写一份内联 SVG 或拿文字符号顶上（`✕`、`☐`、`•`、
 * `▦`）——文字符号在不同字体下形状和基线都不一样，斜杠菜单里那排小方块一换字体
 * 就歪。这里统一成一套 stroke 图标：尺寸只用 16 / 20 两档，线宽 2（16px）
 * 与 1.5（20px），颜色继承 currentColor，由使用处用 CSS 决定。
 *
 * 路径取自 Lucide（ISC 许可）的常见形状，只抽仓库里真正用到的那些，
 * 不为图标引一个图标库。
 */
import { Svg, type IconProps } from "./SvgIcon.tsx";

export { Svg, type IconProps, type IconSize } from "./SvgIcon.tsx";
export { CalendarIcon, CheckSquareIcon, XIcon, Columns2Icon, ShareIcon, BoltIcon, StarIcon, LockIcon, TrashIcon, SettingsIcon, AgentIcon } from "./navigationIcons.tsx";

export function TagIcon(props: IconProps) {
  return <Svg {...props} strokeWidth="1.5"><path d="M3 4h8l10 10-7 7L3 10z" /><circle cx="7.5" cy="8" r="1" /></Svg>;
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

export function TableIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 10h18" />
      <path d="M9 10v10" />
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

export function TemplateIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M8 8h8M8 12h8M8 16h5" />
    </Svg>
  );
}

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
/** 快速捕获图标：闪电 */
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
