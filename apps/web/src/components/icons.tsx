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
  pageLink: PageLinkIcon,
  table: TableIcon,
  image: ImageIcon,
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
