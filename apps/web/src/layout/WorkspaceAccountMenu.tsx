import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { getCachedPrincipalSelf, getPrincipalSelf } from "../lib/api.ts";
import type { ThemePref } from "../lib/theme.ts";
import { MonitorIcon, MoonIcon, SettingsIcon, SunIcon } from "../components/icons.tsx";
import { AppLink } from "../router/AppLink.tsx";
import styles from "./WorkspaceAccountMenu.module.css";

interface WorkspaceAccountMenuProps {
  token: string;
  themePref: ThemePref;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onChangeTheme: (pref: ThemePref) => void;
  onOpenSettings: (event: MouseEvent<HTMLAnchorElement>) => void;
  onLogout: () => void;
  onClose: () => void;
}

const THEME_OPTIONS = [
  { pref: "system", label: "跟随系统", Icon: MonitorIcon },
  { pref: "light", label: "浅色", Icon: SunIcon },
  { pref: "dark", label: "深色", Icon: MoonIcon },
] as const;

export default function WorkspaceAccountMenu({
  token, themePref, triggerRef, onChangeTheme, onOpenSettings, onLogout, onClose,
}: WorkspaceAccountMenuProps) {
  const [self, setSelf] = useState(() => getCachedPrincipalSelf(token));
  const menuRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    let live = true;
    void getPrincipalSelf(token).then((principal) => { if (live) setSelf(principal); }).catch(() => {});
    return () => { live = false; };
  }, [token]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!menu || !trigger) return;
    const reposition = () => {
      const rect = trigger.getBoundingClientRect();
      const padding = Number.parseFloat(getComputedStyle(menu).getPropertyValue("--space-sm"));
      menu.style.left = `${Math.max(padding, Math.min(window.innerWidth - menu.offsetWidth - padding, rect.right - menu.offsetWidth))}px`;
      menu.style.bottom = `${window.innerHeight - rect.top + padding}px`;
    };
    const onOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menu.contains(target) && !trigger.contains(target)) onCloseRef.current();
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      onCloseRef.current();
      trigger.focus();
    };
    reposition();
    menu.focus({ preventScroll: true });
    window.addEventListener("resize", reposition);
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("resize", reposition);
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("keydown", onEscape);
    };
  }, [triggerRef]);

  const displayName = self?.displayName?.trim() || self?.handle || "个人账号";
  const subtitle = self?.email?.trim() || self?.handle?.trim() || "";
  const avatarInitial = Array.from(displayName)[0]?.toUpperCase();

  return createPortal(
    <div ref={menuRef} className={styles.menu} role="dialog" tabIndex={-1} aria-label="个人账号"
      data-testid="workspace-account-menu">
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

      <div className={styles.themeSection} role="group" aria-label="外观主题">
        <div className={styles.themeLabel}>外观主题</div>
        <div className={styles.themeSegment}>
          {THEME_OPTIONS.map(({ pref, label, Icon }) => (
            <button key={pref} type="button" className={styles.themeOption} aria-pressed={themePref === pref}
              data-testid={`workspace-theme-${pref}`} onClick={() => onChangeTheme(pref)}>
              <Icon size={16} /><span>{label}</span>
            </button>
          ))}
        </div>
      </div>
      <hr className={styles.divider} />
      <div className={styles.section}>
        <AppLink to={{ kind: "settings", section: "preferences" }} className={styles.menuItem}
          data-testid="workspace-menu-settings" onClick={onOpenSettings}>
          <SettingsIcon className={styles.itemIcon} />个人设置
        </AppLink>
        <button type="button" className={`${styles.menuItem} ${styles.menuItemDanger}`}
          data-testid="workspace-menu-logout" onClick={onLogout}>
          <LogoutMenuIcon />退出登录
        </button>
      </div>
    </div>, document.body,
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
