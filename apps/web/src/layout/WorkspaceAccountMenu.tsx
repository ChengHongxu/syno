import { useEffect, useRef, useState } from "react";
import { getPrincipalSelf, type PrincipalSelf } from "../lib/api.ts";
import type { ThemePref } from "../lib/theme.ts";
import { CheckIcon, MonitorIcon, MoonIcon, SettingsIcon, SunIcon } from "../components/icons.tsx";
import styles from "./WorkspaceAccountMenu.module.css";

export interface WorkspaceSpaceOption {
  id: string;
  name: string;
}

export interface WorkspaceAccountMenuProps {
  token: string;
  spaces: WorkspaceSpaceOption[];
  activeSpaceId: string | null;
  themePref: ThemePref;
  triggerRef?: React.RefObject<HTMLElement | null>;
  onSelectSpace: (spaceId: string) => void;
  onCreateSpace?: (name: string) => Promise<void>;
  onChangeTheme: (pref: ThemePref) => void;
  onOpenSettings: () => void;
  onLogout: () => void;
  onClose: () => void;
}

const THEME_OPTIONS: ReadonlyArray<{
  pref: ThemePref;
  label: string;
}> = [
  { pref: "system", label: "跟随系统" },
  { pref: "light", label: "浅色" },
  { pref: "dark", label: "深色" },
];

export default function WorkspaceAccountMenu({
  token,
  spaces,
  activeSpaceId,
  themePref,
  triggerRef,
  onSelectSpace,
  onCreateSpace,
  onChangeTheme,
  onOpenSettings,
  onLogout,
  onClose,
}: WorkspaceAccountMenuProps) {
  const [self, setSelf] = useState<PrincipalSelf | null>(null);
  const [creatingSpace, setCreatingSpace] = useState(false);
  const [newSpaceName, setNewSpaceName] = useState("");
  const [submittingSpace, setSubmittingSpace] = useState(false);
  const [createSpaceError, setCreateSpaceError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const spaceInputRef = useRef<HTMLInputElement>(null);
  const creatingSpaceRef = useRef(creatingSpace);
  creatingSpaceRef.current = creatingSpace;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (creatingSpace) {
      spaceInputRef.current?.focus();
    }
  }, [creatingSpace]);

  useEffect(() => {
    let cancelled = false;
    getPrincipalSelf(token)
      .then((principal) => {
        if (!cancelled) setSelf(principal);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [token]);

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef?.current?.contains(target)) return;
      onCloseRef.current();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (creatingSpaceRef.current) {
          setCreatingSpace(false);
          setNewSpaceName("");
          setCreateSpaceError(null);
          return;
        }
        onCloseRef.current();
        triggerRef?.current?.focus();
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [triggerRef]);

  async function handleSubmitCreateSpace() {
    if (!onCreateSpace || submittingSpace) return;
    const trimmed = newSpaceName.trim();
    if (!trimmed) {
      setCreateSpaceError("请输入空间名称");
      return;
    }
    setSubmittingSpace(true);
    setCreateSpaceError(null);
    try {
      await onCreateSpace(trimmed);
      setNewSpaceName("");
      setCreatingSpace(false);
    } catch (err) {
      setCreateSpaceError(err instanceof Error ? err.message : "创建空间失败");
    } finally {
      setSubmittingSpace(false);
    }
  }

  const displayName = self?.displayName?.trim() || "当前账号";
  const subtitle = self?.email?.trim() || self?.handle?.trim() || "";
  const avatarInitial = (displayName[0] || "U").toUpperCase();
  const effectiveSpaceId = activeSpaceId ?? spaces[0]?.id ?? null;

  return (
    <div
      ref={menuRef}
      className={styles.menu}
      role="menu"
      aria-label="工作区与账号菜单"
      data-testid="workspace-account-menu"
    >
      <div className={styles.accountHeader}>
        <span className={styles.avatar} aria-hidden="true">
          {avatarInitial}
        </span>
        <div className={styles.accountMeta}>
          <span className={styles.displayName} title={displayName}>
            {displayName}
          </span>
          {subtitle && (
            <span className={styles.subtitle} title={subtitle}>
              {subtitle}
            </span>
          )}
        </div>
      </div>

      {(spaces.length > 0 || onCreateSpace) && (
        <>
          <div className={styles.section}>
            <div className={styles.sectionLabel}>空间切换</div>
            {spaces.length > 0 && (
              <div className={styles.spaceList}>
                {spaces.map((space) => {
                  const isActive = space.id === effectiveSpaceId;
                  const badgeChar = (space.name.trim()[0] || "S").toUpperCase();
                  return (
                    <button
                      key={space.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isActive}
                      data-active={isActive ? "true" : undefined}
                      data-testid={`workspace-space-${space.id}`}
                      className={styles.menuItem}
                      onClick={() => {
                        onSelectSpace(space.id);
                        onClose();
                      }}
                    >
                      <span className={styles.spaceBadge} aria-hidden="true">
                        {badgeChar}
                      </span>
                      <span className={styles.itemText} title={space.name}>
                        {space.name}
                      </span>
                      {isActive && <CheckIcon size={16} className={styles.checkIcon} />}
                    </button>
                  );
                })}
              </div>
            )}
            {onCreateSpace && (
              creatingSpace ? (
                <form
                  className={styles.spaceCreateForm}
                  data-testid="workspace-create-space-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSubmitCreateSpace();
                  }}
                >
                  <input
                    ref={spaceInputRef}
                    id="new-space-name-input"
                    name="newSpaceName"
                    type="text"
                    className={styles.spaceCreateInput}
                    value={newSpaceName}
                    onChange={(e) => {
                      setNewSpaceName(e.target.value);
                      if (createSpaceError) setCreateSpaceError(null);
                    }}
                    placeholder="输入新空间名称"
                    aria-label="新空间名称"
                    maxLength={200}
                    disabled={submittingSpace}
                  />
                  {createSpaceError && (
                    <div className={styles.spaceCreateError} role="alert">
                      {createSpaceError}
                    </div>
                  )}
                  <div className={styles.spaceCreateActions}>
                    <button
                      type="submit"
                      className={styles.spaceCreateSubmit}
                      data-testid="workspace-create-space-submit"
                      disabled={submittingSpace || !newSpaceName.trim()}
                    >
                      {submittingSpace ? "创建中…" : "创建"}
                    </button>
                    <button
                      type="button"
                      className={styles.spaceCreateCancel}
                      data-testid="workspace-create-space-cancel"
                      disabled={submittingSpace}
                      onClick={() => {
                        setCreatingSpace(false);
                        setNewSpaceName("");
                        setCreateSpaceError(null);
                      }}
                    >
                      取消
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className={`${styles.menuItem} ${styles.createSpaceBtn}`}
                  data-testid="workspace-create-space-trigger"
                  onClick={() => {
                    setCreatingSpace(true);
                    setCreateSpaceError(null);
                  }}
                >
                  <span className={styles.createSpaceIcon} aria-hidden="true">+</span>
                  <span className={styles.itemText}>新建空间</span>
                </button>
              )
            )}
          </div>
          <div className={styles.divider} role="separator" />
        </>
      )}

      <div className={styles.themeSection}>
        <div className={styles.themeLabel}>外观主题</div>
        <div className={styles.themeSegment} role="radiogroup" aria-label="外观主题">
          {THEME_OPTIONS.map((opt) => {
            const active = themePref === opt.pref;
            return (
              <button
                key={opt.pref}
                type="button"
                role="radio"
                aria-checked={active}
                aria-label={opt.label}
                data-active={active ? "true" : undefined}
                data-theme-pref={opt.pref}
                data-testid={`workspace-theme-${opt.pref}`}
                className={styles.themeOption}
                onClick={() => onChangeTheme(opt.pref)}
              >
                {opt.pref === "system" ? (
                  <MonitorIcon size={16} />
                ) : opt.pref === "light" ? (
                  <SunIcon size={16} />
                ) : (
                  <MoonIcon size={16} />
                )}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className={styles.divider} role="separator" />

      <div className={styles.section}>
        <button
          type="button"
          role="menuitem"
          className={styles.menuItem}
          data-testid="workspace-menu-settings"
          onClick={() => {
            onClose();
            onOpenSettings();
          }}
        >
          <SettingsIcon size={16} className={styles.itemIcon} />
          <span className={styles.itemText}>工作区设置</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className={`${styles.menuItem} ${styles.menuItemDanger}`}
          data-testid="workspace-menu-logout"
          onClick={() => {
            onClose();
            onLogout();
          }}
        >
          <LogoutMenuIcon />
          <span className={styles.itemText}>退出登录</span>
        </button>
      </div>
    </div>
  );
}

function LogoutMenuIcon() {
  return (
    <svg
      className={styles.itemIcon}
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
      <polyline points="16 17 21 12 16 7" />
      <line x1="21" y1="12" x2="9" y2="12" />
    </svg>
  );
}
