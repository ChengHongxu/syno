import { useEffect, useState } from "react";
import { ExternalLinkIcon } from "../../components/icons.tsx";
import styles from "./UrlOpen.module.css";

function safeHref(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return null;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** 链接字段旁的打开按钮：新窗口打开，图标用网站自己的 favicon，加载失败时换成箭头 */
export function UrlOpen({ value }: { value: unknown }) {
  const href = safeHref(value);
  const [iconFailed, setIconFailed] = useState(false);
  useEffect(() => setIconFailed(false), [href]);
  if (!href) return null;
  const { hostname, origin } = new URL(href);
  return (
    <a
      className={styles.urlOpen}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={`在新窗口打开 ${hostname}`}
      aria-label={`在新窗口打开 ${hostname}`}
      onClick={(e) => e.stopPropagation()}
    >
      {iconFailed ? (
        <ExternalLinkIcon size={16} />
      ) : (
        <img
          src={`${origin}/favicon.ico`}
          alt=""
          width={14}
          height={14}
          onError={() => setIconFailed(true)}
        />
      )}
    </a>
  );
}
