import {
  Columns2Icon,
  FileAttachIcon,
  FileDocIcon,
  ImageIcon,
  PageLinkIcon,
  Svg,
  TableIcon,
  TemplateIcon,
  TocIcon,
  type IconProps,
} from "../../components/icons.tsx";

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
