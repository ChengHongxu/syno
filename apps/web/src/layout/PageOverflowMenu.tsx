import React, { useEffect, useMemo, useRef, useState } from "react";
import { AgentIcon } from "../components/icons.tsx";
import { resolveEffectiveKeybindings, subscribeKeybindings } from "../lib/commands.ts";
import { formatShortcut } from "../lib/shortcuts";
import styles from "./PageOverflowMenu.module.css";

export type PageFontStyle = "sans" | "serif" | "mono";

export interface PageOverflowMenuProps {
  open: boolean;
  onClose: () => void;
  isCollection: boolean;
  font: PageFontStyle;
  onSetFont: (font: PageFontStyle) => void;
  smallText: boolean;
  onToggleSmallText: () => void;
  fullWidth: boolean;
  onToggleFullWidth: () => void;
  locked: boolean;
  onToggleLocked: () => void;
  canEdit?: boolean;
  reviewState?: string | null;
  verifyDueDays: number;
  onChangeVerifyDueDays: (days: number) => void;
  onMarkVerified: () => void;
  onClearVerified: () => void;
  onMarkStale: () => void;
  reviewBusy?: boolean;
  copiedLink?: boolean;
  duplicating?: boolean;
  importDisabled?: boolean;
  exportDisabled?: boolean;
  auditActive?: boolean;
  historyActive?: boolean;
  onCopyLink: () => void;
  onDuplicate: () => void;
  onMove: () => void;
  onTrash: () => void;
  onOpenBlockAcl: () => void;
  onOpenPermissions: () => void;
  onOpenAudit: () => void;
  onDispatchAgent: () => void;
  onOpenHistory: () => void;
  onImportMarkdown: () => void;
  onOpenExport: () => void;
  wordCount?: number | null;
  editedRelative?: string | null;
  editedFull?: string | null;
  editedByName?: string | null;
}

type SubmenuView = "root" | "appearance" | "governance";

interface SearchableAction {
  id: string;
  label: string;
  keywords: string;
  icon: React.ReactNode;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  checked?: boolean;
  kind?: "action" | "switch" | "radio";
  testId?: string;
  onSelect: () => void;
}

const VERIFY_DAY_PRESETS = [30, 60, 90, 180] as const;

const FONT_OPTIONS: readonly {
  id: PageFontStyle;
  sample: string;
  label: string;
  searchLabel: string;
  keywords: string;
  sampleClass: string | undefined;
}[] = [
  {
    id: "sans",
    sample: "Aa",
    label: "无衬线",
    searchLabel: "字体：无衬线",
    keywords: "字体 默认 无衬线 sans font",
    sampleClass: styles.fontSampleSans,
  },
  {
    id: "serif",
    sample: "衬",
    label: "衬线",
    searchLabel: "字体：衬线",
    keywords: "字体 衬线 宋体 serif font",
    sampleClass: styles.fontSampleSerif,
  },
  {
    id: "mono",
    sample: "等",
    label: "等宽",
    searchLabel: "字体：等宽",
    keywords: "字体 等宽 代码 mono font",
    sampleClass: styles.fontSampleMono,
  },
];

export const PageOverflowMenu: React.FC<PageOverflowMenuProps> = ({
  open,
  onClose,
  isCollection,
  font,
  onSetFont,
  smallText,
  onToggleSmallText,
  fullWidth,
  onToggleFullWidth,
  locked,
  onToggleLocked,
  canEdit = true,
  reviewState = null,
  verifyDueDays,
  onChangeVerifyDueDays,
  onMarkVerified,
  onClearVerified,
  onMarkStale,
  reviewBusy = false,
  copiedLink,
  duplicating = false,
  importDisabled = false,
  exportDisabled = false,
  auditActive = false,
  historyActive = false,
  onCopyLink,
  onDuplicate,
  onMove,
  onTrash,
  onOpenBlockAcl,
  onOpenPermissions,
  onOpenAudit,
  onDispatchAgent,
  onOpenHistory,
  onImportMarkdown,
  onOpenExport,
  wordCount,
  editedRelative,
  editedFull,
  editedByName,
}) => {
  const [query, setQuery] = useState("");
  const [submenu, setSubmenu] = useState<SubmenuView>("root");
  const [localCopied, setLocalCopied] = useState(false);

  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const isCopied = copiedLink ?? localCopied;
  const copyShortcut = useMemo(() => formatShortcut("Mod+Shift+L"), []);
  const readAuditShortcut = () => formatShortcut(resolveEffectiveKeybindings()["panel.audit"]);
  const [auditShortcut, setAuditShortcut] = useState(readAuditShortcut);
  useEffect(() => subscribeKeybindings(() => setAuditShortcut(readAuditShortcut())), []);

  // 关闭时重置子菜单与检索词；打开时将焦点轻轻放到搜索框
  useEffect(() => {
    if (!open) {
      setQuery("");
      setSubmenu("root");
      setLocalCopied(false);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
      return;
    }
    const raf = requestAnimationFrame(() => {
      searchRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [open]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  // 捕获阶段处理 Escape：若在子菜单中先退回主菜单，否则关闭弹层
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (submenu !== "root") {
          setSubmenu("root");
          return;
        }
        onCloseRef.current();
      }
    };
    document.addEventListener("keydown", handleKeyDown, true);
    return () => document.removeEventListener("keydown", handleKeyDown, true);
  }, [open, submenu]);

  const handleCopyLink = () => {
    onCopyLink();
    if (copiedLink === undefined) {
      setLocalCopied(true);
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = window.setTimeout(() => {
        setLocalCopied(false);
        copiedTimerRef.current = null;
      }, 1600);
    }
  };

  const runAndClose = (fn: () => void) => {
    onCloseRef.current();
    fn();
  };

  const trimmedQuery = query.trim().toLowerCase();

  const searchableActions = useMemo<SearchableAction[]>(() => {
    const items: SearchableAction[] = [];

    if (!isCollection) {
      for (const opt of FONT_OPTIONS) {
        items.push({
          id: `font-${opt.id}`,
          label: opt.searchLabel,
          keywords: opt.keywords,
          icon: <TypographyIcon />,
          kind: "radio",
          checked: font === opt.id,
          disabled: !canEdit,
          testId: `page-font-${opt.id}`,
          onSelect: () => onSetFont(opt.id),
        });
      }
      items.push(
        {
          id: "small-text",
          label: "小字号",
          keywords: "外观 布局 小字号 字体 small text",
          icon: <SmallTextIcon />,
          kind: "switch",
          checked: smallText,
          disabled: !canEdit,
          testId: "page-toggle-small-text",
          onSelect: onToggleSmallText,
        },
        {
          id: "full-width",
          label: "全宽页面",
          keywords: "外观 布局 全宽 宽度 full width",
          icon: <FullWidthIcon />,
          kind: "switch",
          checked: fullWidth,
          disabled: !canEdit,
          testId: "page-toggle-full-width",
          onSelect: onToggleFullWidth,
        },
        {
          id: "lock-page",
          label: "锁定页面",
          keywords: "外观 布局 锁定 只读 保护 lock",
          icon: <LockIcon />,
          kind: "switch",
          checked: locked,
          disabled: !canEdit,
          testId: "page-toggle-lock",
          onSelect: onToggleLocked,
        },
      );
    }

    items.push(
      {
        id: "copy-link",
        label: isCopied ? "已复制链接" : "复制链接",
        keywords: "复制 链接 分享 copy link url",
        icon: isCopied ? <CheckIcon /> : <LinkIcon />,
        shortcut: copyShortcut,
        testId: "topbar-copy-link",
        onSelect: handleCopyLink,
      },
      {
        id: "duplicate",
        label: "创建副本",
        keywords: "创建 副本 复制 页面 duplicate clone",
        icon: <CopyIcon />,
        disabled: duplicating,
        testId: "page-duplicate-btn",
        onSelect: () => runAndClose(onDuplicate),
      },
      {
        id: "move",
        label: "移动到…",
        keywords: "移动 目录 空间 move",
        icon: <MoveIcon />,
        disabled: !canEdit,
        testId: "page-move-btn",
        onSelect: () => runAndClose(onMove),
      },
      {
        id: "verify",
        label: reviewState === "verified" ? "取消已验证" : "标记为已验证",
        keywords: "知识 治理 验证 复审 审批 verified",
        icon: <VerifiedIcon />,
        disabled: !canEdit || reviewBusy,
        testId: "page-verify-btn",
        onSelect: () => runAndClose(reviewState === "verified" ? onClearVerified : onMarkVerified),
      },
    );

    if (reviewState !== "stale") {
      items.push({
        id: "stale",
        label: "标记为已过期",
        keywords: "知识 治理 过期 陈旧 复盘 stale",
        icon: <StaleIcon />,
        disabled: !canEdit || reviewBusy,
        testId: "page-stale-btn",
        onSelect: () => runAndClose(onMarkStale),
      });
    }

    items.push(
      {
        id: "block-acl",
        label: "块级权限例外",
        keywords: "知识 治理 权限 块级 例外 block acl",
        icon: <BlockAclIcon />,
        testId: "page-block-acl-btn",
        onSelect: () => runAndClose(onOpenBlockAcl),
      },
      {
        id: "permissions",
        label: "权限与继承链",
        keywords: "知识 治理 权限 继承 矩阵 permissions",
        icon: <ShieldIcon />,
        testId: "page-permissions-btn",
        onSelect: () => runAndClose(onOpenPermissions),
      },
      {
        id: "dispatch-agent",
        label: "委派 Agent 处理当前页",
        keywords: "委派 派发 任务 agent task",
        icon: <AgentIcon size={16} />,
        testId: "page-dispatch-agent",
        onSelect: () => runAndClose(onDispatchAgent),
      },
      {
        id: "audit",
        label: "页面动态",
        keywords: "页面 动态 审计 更新 记录 audit activity",
        icon: <ActivityIcon />,
        shortcut: auditShortcut,
        testId: "page-audit-btn",
        onSelect: () => runAndClose(onOpenAudit),
      },
    );

    if (!isCollection) {
      items.push({
        id: "history",
        label: "页面历史",
        keywords: "页面 历史 版本 快照 恢复 history revisions",
        icon: <HistoryIcon />,
        testId: "page-history-btn",
        onSelect: () => runAndClose(onOpenHistory),
      });
    }

    items.push(
      {
        id: "import-md",
        label: "导入 Markdown",
        keywords: "导入 markdown md import",
        icon: <ImportIcon />,
        disabled: importDisabled,
        testId: "page-import-btn",
        onSelect: () => runAndClose(onImportMarkdown),
      },
      {
        id: "export",
        label: "导出…",
        keywords: "导出 下载 markdown md export",
        icon: <ExportIcon />,
        disabled: exportDisabled,
        testId: "page-export-btn",
        onSelect: () => runAndClose(onOpenExport),
      },
      {
        id: "trash",
        label: "移至回收站",
        keywords: "删除 移至 回收站 垃圾箱 trash delete",
        icon: <TrashIcon />,
        danger: true,
        disabled: !canEdit,
        testId: "page-trash-btn",
        onSelect: () => runAndClose(onTrash),
      },
    );

    return items;
  }, [
    isCollection,
    font,
    canEdit,
    smallText,
    fullWidth,
    locked,
    copiedLink,
    isCopied,
    copyShortcut,
    duplicating,
    reviewState,
    reviewBusy,
    auditShortcut,
    importDisabled,
    exportDisabled,
    onSetFont,
    onToggleSmallText,
    onToggleFullWidth,
    onToggleLocked,
    onCopyLink,
    onDuplicate,
    onMove,
    onTrash,
    onClearVerified,
    onMarkVerified,
    onMarkStale,
    onOpenBlockAcl,
    onOpenPermissions,
    onOpenAudit,
    onDispatchAgent,
    onOpenHistory,
    onImportMarkdown,
    onOpenExport,
  ]);

  const filteredActions = useMemo(() => {
    if (!trimmedQuery) return [];
    return searchableActions.filter(
      (item) =>
        item.label.toLowerCase().includes(trimmedQuery) ||
        item.keywords.toLowerCase().includes(trimmedQuery),
    );
  }, [searchableActions, trimmedQuery]);

  if (!open) return null;

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft" && submenu !== "root" && document.activeElement !== searchRef.current) {
      e.preventDefault();
      setSubmenu("root");
      return;
    }

    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const root = menuRef.current;
    if (!root) return;
    const items = Array.from(
      root.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not(:disabled), [role="menuitemcheckbox"]:not(:disabled), [role="menuitemradio"]:not(:disabled)',
      ),
    );
    if (items.length === 0) return;

    e.preventDefault();
    const currentIndex = items.indexOf(document.activeElement as HTMLElement);
    const delta = e.key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      currentIndex === -1
        ? delta > 0
          ? 0
          : items.length - 1
        : (currentIndex + delta + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const reviewMetaLabel =
    reviewState === "verified" ? "已验证" : reviewState === "stale" ? "已过期" : null;

  const editedDisplay = editedRelative || editedFull;
  const showWordCount = !isCollection && wordCount !== null && wordCount !== undefined;
  const showFooter = showWordCount || Boolean(editedDisplay);

  return (
    <div
      ref={menuRef}
      className={styles.menu}
      role="menu"
      aria-label="页面更多操作"
      data-testid="page-more-menu"
      onKeyDown={handleMenuKeyDown}
    >
      {/* 顶部搜索栏：始终保留，输入时直接平铺检索含子菜单的全部操作 */}
      <div className={styles.searchWrap}>
        <SearchIcon className={styles.searchIcon} />
        <input
          id="page-menu-search"
          name="pageMenuSearch"
          ref={searchRef}
          type="text"
          className={styles.searchInput}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索操作…"
          aria-label="搜索页面操作"
          autoComplete="off"
          data-focus-ring="none"
          data-testid="page-menu-search"
        />
        {query && (
          <button
            type="button"
            className={styles.searchClear}
            onClick={() => {
              setQuery("");
              searchRef.current?.focus();
            }}
            aria-label="清除搜索"
          >
            <CloseSmallIcon />
          </button>
        )}
      </div>

      {/* 检索模式：扁平左对齐列表 */}
      {trimmedQuery ? (
        <div className={styles.section} role="group" aria-label="搜索结果">
          {filteredActions.length === 0 ? (
            <div className={styles.empty}>未找到匹配的操作</div>
          ) : (
            filteredActions.map((item) => {
              if (item.kind === "switch") {
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={Boolean(item.checked)}
                    className={styles.item}
                    disabled={item.disabled}
                    data-testid={item.testId}
                    onClick={item.onSelect}
                  >
                    <span className={styles.itemIcon}>{item.icon}</span>
                    <span className={styles.itemLabel}>{item.label}</span>
                    <span
                      className={styles.switchTrack}
                      data-checked={item.checked ? "true" : "false"}
                      aria-hidden="true"
                    >
                      <span className={styles.switchThumb} />
                    </span>
                  </button>
                );
              }

              if (item.kind === "radio") {
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={Boolean(item.checked)}
                    className={styles.item}
                    disabled={item.disabled}
                    data-testid={item.testId}
                    onClick={item.onSelect}
                  >
                    <span className={styles.itemIcon}>{item.icon}</span>
                    <span className={styles.itemLabel}>{item.label}</span>
                    {item.checked && <CheckIcon className={styles.itemCheck} />}
                  </button>
                );
              }

              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  className={`${styles.item} ${item.danger ? styles.itemDanger : ""}`}
                  disabled={item.disabled}
                  data-testid={item.testId}
                  onClick={item.onSelect}
                >
                  <span className={styles.itemIcon}>{item.icon}</span>
                  <span className={styles.itemLabel}>{item.label}</span>
                  {item.shortcut && <span className={styles.itemMeta}>{item.shortcut}</span>}
                </button>
              );
            })
          )}
        </div>
      ) : submenu === "appearance" ? (
        /* 子菜单 1：外观与布局 */
        <>
          <button
            type="button"
            className={styles.submenuHeader}
            data-testid="page-submenu-back"
            onClick={() => setSubmenu("root")}
          >
            <ChevronLeftIcon className={styles.submenuBackIcon} />
            <span>外观与布局</span>
          </button>
          <div className={styles.section} role="group" aria-label="外观与布局">
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={smallText}
              className={styles.item}
              disabled={!canEdit}
              data-testid="page-toggle-small-text"
              onClick={onToggleSmallText}
            >
              <span className={styles.itemIcon}>
                <SmallTextIcon />
              </span>
              <span className={styles.itemLabel}>小字号</span>
              <span
                className={styles.switchTrack}
                data-checked={smallText ? "true" : "false"}
                aria-hidden="true"
              >
                <span className={styles.switchThumb} />
              </span>
            </button>

            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={fullWidth}
              className={styles.item}
              disabled={!canEdit}
              data-testid="page-toggle-full-width"
              onClick={onToggleFullWidth}
            >
              <span className={styles.itemIcon}>
                <FullWidthIcon />
              </span>
              <span className={styles.itemLabel}>全宽页面</span>
              <span
                className={styles.switchTrack}
                data-checked={fullWidth ? "true" : "false"}
                aria-hidden="true"
              >
                <span className={styles.switchThumb} />
              </span>
            </button>

            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={locked}
              className={styles.item}
              disabled={!canEdit}
              data-testid="page-toggle-lock"
              onClick={onToggleLocked}
            >
              <span className={styles.itemIcon}>
                <LockIcon />
              </span>
              <span className={styles.itemLabel}>锁定页面</span>
              <span
                className={styles.switchTrack}
                data-checked={locked ? "true" : "false"}
                aria-hidden="true"
              >
                <span className={styles.switchThumb} />
              </span>
            </button>
          </div>
        </>
      ) : submenu === "governance" ? (
        /* 子菜单 2：知识治理与权限 */
        <>
          <button
            type="button"
            className={styles.submenuHeader}
            data-testid="page-submenu-back"
            onClick={() => setSubmenu("root")}
          >
            <ChevronLeftIcon className={styles.submenuBackIcon} />
            <span>知识治理与权限</span>
          </button>

          <div className={styles.section} role="group" aria-label="知识治理">
            <div className={styles.statusRow}>
              <span className={styles.statusLabel}>验证状态</span>
              <span
                className={`${styles.statusBadge} ${
                  reviewState === "verified"
                    ? styles.statusBadgeVerified
                    : reviewState === "stale"
                      ? styles.statusBadgeStale
                      : ""
                }`}
              >
                {reviewState === "verified"
                  ? "已验证"
                  : reviewState === "stale"
                    ? "已过期"
                    : "未验证"}
              </span>
            </div>

            {reviewState !== "verified" && (
              <div className={styles.presetBlock}>
                <span className={styles.presetLabel}>验证有效期</span>
                <div className={styles.presetPills} role="group" aria-label="验证有效期">
                  {VERIFY_DAY_PRESETS.map((days) => {
                    const active = verifyDueDays === days;
                    return (
                      <button
                        key={days}
                        type="button"
                        className={styles.presetPill}
                        data-active={active ? "true" : undefined}
                        aria-pressed={active}
                        disabled={!canEdit || reviewBusy}
                        onClick={() => onChangeVerifyDueDays(days)}
                      >
                        {days}天
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <button
              type="button"
              role="menuitem"
              className={styles.item}
              disabled={!canEdit || reviewBusy}
              data-testid="page-verify-btn"
              title="已验证的页面或数据库受风险分级保护，Agent 修改必须经人工审批"
              onClick={() =>
                runAndClose(reviewState === "verified" ? onClearVerified : onMarkVerified)
              }
            >
              <span className={styles.itemIcon}>
                <VerifiedIcon />
              </span>
              <span className={styles.itemLabel}>
                {reviewState === "verified" ? "取消已验证" : "标记为已验证"}
              </span>
            </button>

            {reviewState !== "stale" && (
              <button
                type="button"
                role="menuitem"
                className={styles.item}
                disabled={!canEdit || reviewBusy}
                data-testid="page-stale-btn"
                title="标记为已过期并送入收件箱「过期知识」分栏等待人工复盘"
                onClick={() => runAndClose(onMarkStale)}
              >
                <span className={styles.itemIcon}>
                  <StaleIcon />
                </span>
                <span className={styles.itemLabel}>标记为已过期</span>
              </button>
            )}
          </div>

          <hr className={styles.divider} role="separator" />

          <div className={styles.section} role="group" aria-label="权限管理">
            <button
              type="button"
              role="menuitem"
              className={styles.item}
              data-testid="page-block-acl-btn"
              title="管理当前节点的成员授权与块级权限例外表"
              onClick={() => runAndClose(onOpenBlockAcl)}
            >
              <span className={styles.itemIcon}>
                <BlockAclIcon />
              </span>
              <span className={styles.itemLabel}>块级权限例外</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className={styles.item}
              data-testid="page-permissions-btn"
              title="查看当前节点的主体与动作权限矩阵及上级继承链"
              onClick={() => runAndClose(onOpenPermissions)}
            >
              <span className={styles.itemIcon}>
                <ShieldIcon />
              </span>
              <span className={styles.itemLabel}>权限与继承链</span>
            </button>
          </div>
        </>
      ) : (
        /* 主视图：紧凑 ≤12 行，零内部滚动条 */
        <>
          {!isCollection && (
            <div className={styles.fontBar} role="group" aria-label="页面字体风格">
              {FONT_OPTIONS.map((opt) => {
                const selected = font === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    className={styles.fontOption}
                    data-active={selected ? "true" : undefined}
                    aria-pressed={selected}
                    disabled={!canEdit}
                    data-testid={`page-font-${opt.id}`}
                    onClick={() => onSetFont(opt.id)}
                  >
                    <span className={`${styles.fontSample} ${opt.sampleClass}`}>
                      {opt.sample}
                    </span>
                    <span className={styles.fontLabel}>{opt.label}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div className={styles.section} role="group" aria-label="页面操作">
            <button
              type="button"
              role="menuitem"
              className={styles.item}
              data-testid="topbar-copy-link"
              onClick={handleCopyLink}
            >
              <span className={styles.itemIcon}>
                {isCopied ? <CheckIcon /> : <LinkIcon />}
              </span>
              <span className={styles.itemLabel}>
                {isCopied ? "已复制链接" : "复制链接"}
              </span>
              <span className={styles.itemMeta}>{copyShortcut}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className={styles.item}
              disabled={duplicating}
              data-testid="page-duplicate-btn"
              title="在同级目录复制当前页面及其全部内容"
              onClick={() => runAndClose(onDuplicate)}
            >
              <span className={styles.itemIcon}>
                <CopyIcon />
              </span>
              <span className={styles.itemLabel}>创建副本</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className={styles.item}
              disabled={!canEdit}
              data-testid="page-move-btn"
              title="移动到其他父页面或空间根目录"
              onClick={() => runAndClose(onMove)}
            >
              <span className={styles.itemIcon}>
                <MoveIcon />
              </span>
              <span className={styles.itemLabel}>移动到…</span>
            </button>
          </div>

          <hr className={styles.divider} role="separator" />

          <div className={styles.section} role="group" aria-label="设置与治理">
            {!isCollection && (
              <button
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                className={styles.item}
                data-testid="page-submenu-appearance"
                onClick={() => setSubmenu("appearance")}
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight") {
                    e.preventDefault();
                    setSubmenu("appearance");
                  }
                }}
              >
                <span className={styles.itemIcon}>
                  <AppearanceIcon />
                </span>
                <span className={styles.itemLabel}>外观与布局</span>
                <ChevronRightIcon className={styles.itemChevron} />
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              className={styles.item}
              data-testid="page-submenu-governance"
              onClick={() => setSubmenu("governance")}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") {
                  e.preventDefault();
                  setSubmenu("governance");
                }
              }}
            >
              <span className={styles.itemIcon}>
                <ShieldIcon />
              </span>
              <span className={styles.itemLabel}>知识治理与权限</span>
              {reviewMetaLabel && (
                <span
                  className={`${styles.itemMeta} ${
                    reviewState === "verified"
                      ? styles.itemMetaOk
                      : reviewState === "stale"
                        ? styles.itemMetaWarn
                        : ""
                  }`}
                >
                  {reviewMetaLabel}
                </span>
              )}
              <ChevronRightIcon className={styles.itemChevron} />
            </button>
          </div>

          <hr className={styles.divider} role="separator" />

          <div className={styles.section} role="group" aria-label="协作、记录与导入导出">
            <button
              type="button"
              role="menuitem"
              className={styles.item}
              data-testid="page-dispatch-agent"
              onClick={() => runAndClose(onDispatchAgent)}
            >
              <span className={styles.itemIcon}><AgentIcon size={16} /></span>
              <span className={styles.itemLabel}>委派 Agent 处理当前页</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className={styles.item}
              aria-pressed={auditActive || undefined}
              data-testid="page-audit-btn"
              title={`页面动态与审计 (${auditShortcut})`}
              onClick={() => runAndClose(onOpenAudit)}
            >
              <span className={styles.itemIcon}>
                <ActivityIcon />
              </span>
              <span className={styles.itemLabel}>页面动态</span>
              <span className={styles.itemMeta}>{auditShortcut}</span>
            </button>

            {!isCollection && (
              <button
                type="button"
                role="menuitem"
                className={styles.item}
                aria-pressed={historyActive || undefined}
                data-testid="page-history-btn"
                title="查看历史版本快照并按需恢复"
                onClick={() => runAndClose(onOpenHistory)}
              >
                <span className={styles.itemIcon}>
                  <HistoryIcon />
                </span>
                <span className={styles.itemLabel}>页面历史</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              className={styles.item}
              disabled={importDisabled}
              data-testid="page-import-btn"
              title="导入单篇 Markdown（新建文档）"
              onClick={() => runAndClose(onImportMarkdown)}
            >
              <span className={styles.itemIcon}>
                <ImportIcon />
              </span>
              <span className={styles.itemLabel}>导入 Markdown</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className={styles.item}
              disabled={exportDisabled}
              data-testid="page-export-btn"
              onClick={() => runAndClose(onOpenExport)}
            >
              <span className={styles.itemIcon}>
                <ExportIcon />
              </span>
              <span className={styles.itemLabel}>导出…</span>
            </button>
          </div>

          <hr className={styles.divider} role="separator" />

          <div className={styles.section} role="group" aria-label="危险操作">
            <button
              type="button"
              role="menuitem"
              className={`${styles.item} ${styles.itemDanger}`}
              disabled={!canEdit}
              data-testid="page-trash-btn"
              onClick={() => runAndClose(onTrash)}
            >
              <span className={styles.itemIcon}>
                <TrashIcon />
              </span>
              <span className={styles.itemLabel}>移至回收站</span>
            </button>
          </div>

          {showFooter && (
            <div className={styles.footer} data-testid="page-menu-footer">
              {showWordCount && (
                <div className={styles.footerRow} data-testid="page-word-count">
                  字数 {wordCount}
                </div>
              )}
              {editedDisplay && (
                <div
                  className={styles.footerRow}
                  data-testid="page-edited-meta"
                  title={editedFull ?? undefined}
                >
                  最后编辑：{editedByName ? `${editedByName} · ` : ""}
                  {editedDisplay}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};

/* === 16px 单色线性图标 === */

interface IconProps {
  className?: string;
}

function SearchIcon({ className }: IconProps) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="7.25" cy="7.25" r="4.75" />
      <path d="M10.75 10.75L14 14" />
    </svg>
  );
}

function CloseSmallIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6.75 9.25a3 3 0 0 0 4.24 0l1.76-1.76a3 3 0 1 0-4.24-4.24L7.5 4.25" />
      <path d="M9.25 6.75a3 3 0 0 0-4.24 0L3.25 8.51a3 3 0 1 0 4.24 4.24l1.01-1" />
    </svg>
  );
}

function CheckIcon({ className }: IconProps) {
  return (
    <svg
      className={className}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.25 8.5L6.5 11.75L12.75 4.75" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="7.75" height="7.75" rx="1.5" />
      <path d="M3.75 10.5H3.5a1.5 1.5 0 0 1-1.5-1.5V3.5A1.5 1.5 0 0 1 3.5 2H9a1.5 1.5 0 0 1 1.5 1.5v.25" />
    </svg>
  );
}

function MoveIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 12V7a2 2 0 0 1 2-2h9" />
      <path d="M10.5 2.5L13.5 5L10.5 7.5" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.75 4.25h10.5" />
      <path d="M6 2.5h4" />
      <path d="M4.25 4.25l.65 8.25a1.25 1.25 0 0 0 1.25 1.15h3.7a1.25 1.25 0 0 0 1.25-1.15l.65-8.25" />
      <path d="M6.75 7v4M9.25 7v4" />
    </svg>
  );
}

function AppearanceIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 4.5h1.75M7.25 4.5h6.25" />
      <circle cx="5.75" cy="4.5" r="1.5" />
      <path d="M2.5 11.5h6.25M11.75 11.5h1.75" />
      <circle cx="10.25" cy="11.5" r="1.5" />
    </svg>
  );
}

function TypographyIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.25 4V3h9.5v1" />
      <path d="M8 3v10" />
      <path d="M5.75 13h4.5" />
    </svg>
  );
}

function SmallTextIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 4.25h6.5M5.75 4.25v8" />
      <path d="M9.5 7.5h4M11.5 7.5v4.75" />
    </svg>
  );
}

function FullWidthIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 8h11" />
      <path d="M5 5.5L2.5 8L5 10.5" />
      <path d="M11 5.5L13.5 8L11 10.5" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3.25" y="7.25" width="9.5" height="6.25" rx="1.5" />
      <path d="M5.5 7.25V5.25a2.5 2.5 0 0 1 5 0v2" />
    </svg>
  );
}

function ShieldIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.25L3.25 4.25v3.6c0 2.9 2 5 4.75 5.9 2.75-.9 4.75-3 4.75-5.9v-3.6L8 2.25z" />
    </svg>
  );
}

function BlockAclIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.75" y="3" width="10.5" height="4" rx="1" />
      <rect x="2.75" y="9" width="6" height="4" rx="1" />
      <path d="M11.25 9.5v3.5M13.25 11.25h-4" />
    </svg>
  );
}

function VerifiedIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.5" />
      <path d="M5.75 8.25L7.25 9.75L10.5 6.25" />
    </svg>
  );
}

function StaleIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5.25V8.25" />
      <circle cx="8" cy="10.75" r="0.5" fill="currentColor" stroke="none" />
    </svg>
  );
}

function ActivityIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.25 8.5h2.5l1.75-4.25 2.75 7.5 1.75-3.25h2.75" />
    </svg>
  );
}

function HistoryIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.25 8a4.75 4.75 0 1 0 1.4-3.36L2.75 6.25" />
      <path d="M2.75 3.5v2.75H5.5" />
      <path d="M8 5.5v2.75l2 1.25" />
    </svg>
  );
}

function ImportIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.5v7" />
      <path d="M5.5 7L8 9.5L10.5 7" />
      <path d="M3 10.5v1.75A1.25 1.25 0 0 0 4.25 13.5h7.5A1.25 1.25 0 0 0 13 12.25V10.5" />
    </svg>
  );
}

function ExportIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 9.5v-7" />
      <path d="M5.5 5L8 2.5L10.5 5" />
      <path d="M3 10.5v1.75A1.25 1.25 0 0 0 4.25 13.5h7.5A1.25 1.25 0 0 0 13 12.25V10.5" />
    </svg>
  );
}

function ChevronRightIcon({ className }: IconProps) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 3.75L10.25 8L6 12.25" />
    </svg>
  );
}

function ChevronLeftIcon({ className }: IconProps) {
  return (
    <svg
      className={className}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M10 3.75L5.75 8L10 12.25" />
    </svg>
  );
}
