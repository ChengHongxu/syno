/**
 * 同步嵌入块（Transclusion）的结构化富文本预览渲染器（按需懒加载，不占 openDocJs 预算）。
 */
import React from "react";
import type { PreviewBlock, PreviewBlockTree, PreviewInlineNode } from "./EmbedBlockView.tsx";
import styles from "./LinkGraph.module.css";

interface EmbedBlockContentProps {
  doc: PreviewBlockTree;
  blockId: string;
  onJump: (nodeId: string, blockId: string) => void;
}

const MAX_RENDER_DEPTH = 8;

function isSafeHref(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (/^(?:https?:\/\/|mailto:)/i.test(s)) return true;
  if (s.startsWith("/p/") || s.startsWith("/u/")) return true;
  return false;
}

function isSafeMediaSrc(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (/^https?:\/\//i.test(s)) return true;
  if (s.startsWith("/") && !s.startsWith("//")) return true;
  return false;
}

function markName(m: string | { type: string; attrs?: Record<string, unknown> }): string {
  return typeof m === "string" ? m : m.type;
}

function markAttr(
  m: string | { type: string; attrs?: Record<string, unknown> },
  key: string,
): string {
  if (typeof m === "string") return "";
  const val = m.attrs?.[key];
  return typeof val === "string" ? val : "";
}

function renderInlineNodes(
  nodes: readonly PreviewInlineNode[] | undefined,
  onJump: (nodeId: string, blockId: string) => void,
): React.ReactNode {
  if (!nodes || nodes.length === 0) return null;
  return nodes.map((n, idx) => {
    const key = `in-${idx}`;
    if (n.type === "hardBreak") return <br key={key} />;
    if (n.type === "inlineMath") {
      return (
        <code key={key} className={styles.embedInlineCode}>
          ${n.latex ?? ""}$
        </code>
      );
    }
    if (n.type === "mention") {
      const label = (n.label ?? "").trim() || "未命名页面";
      return (
        <span key={key} className={styles.embedMention}>
          @{label}
        </span>
      );
    }
    if (n.type !== "text") return null;

    let el: React.ReactNode = n.text ?? "";
    const marks = n.marks ?? [];
    for (const m of marks) {
      const type = markName(m);
      if (type === "code") {
        el = <code className={styles.embedInlineCode}>{el}</code>;
      } else if (type === "bold") {
        el = <strong>{el}</strong>;
      } else if (type === "italic") {
        el = <em>{el}</em>;
      } else if (type === "strike") {
        el = <s>{el}</s>;
      } else if (type === "underline") {
        el = <u>{el}</u>;
      } else if (type === "subscript") {
        el = <sub>{el}</sub>;
      } else if (type === "superscript") {
        el = <sup>{el}</sup>;
      } else if (type === "highlight") {
        el = <mark className={styles.embedMark}>{el}</mark>;
      } else if (type === "link") {
        const href = markAttr(m, "href");
        if (href && isSafeHref(href)) {
          if (href.startsWith("/p/")) {
            const stripped = href.slice(3);
            const [targetNodeId, targetBlockId] = stripped.split("#");
            el = (
              <a
                href={href}
                className={styles.embedLink}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (targetNodeId) onJump(targetNodeId, targetBlockId ?? "");
                }}
              >
                {el}
              </a>
            );
          } else if (href.startsWith("/u/")) {
            el = <span className={styles.embedMention}>{el}</span>;
          } else {
            el = (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.embedLink}
                onClick={(e) => e.stopPropagation()}
              >
                {el}
              </a>
            );
          }
        }
      }
    }
    return <React.Fragment key={key}>{el}</React.Fragment>;
  });
}

function renderBlockNode(
  doc: PreviewBlockTree,
  blockId: string,
  depth: number,
  visited: ReadonlySet<string>,
  onJump: (nodeId: string, blockId: string) => void,
): React.ReactNode {
  if (depth > MAX_RENDER_DEPTH || visited.has(blockId)) return null;
  const block: PreviewBlock | undefined = doc.blocks[blockId];
  if (!block) return null;

  const nextVisited = new Set(visited);
  nextVisited.add(blockId);

  const props = block.props ?? {};
  const inline = renderInlineNodes(block.content, onJump);
  const children = (block.children ?? [])
    .map((cid) => renderBlockNode(doc, cid, depth + 1, nextVisited, onJump))
    .filter(Boolean);

  switch (block.type) {
    case "heading": {
      const level = Number(props["level"] ?? 2);
      if (level === 1) return <h1 key={block.id} className={styles.embedH1}>{inline}</h1>;
      if (level === 3) return <h3 key={block.id} className={styles.embedH3}>{inline}</h3>;
      return <h2 key={block.id} className={styles.embedH2}>{inline}</h2>;
    }
    case "paragraph":
      return (
        <p key={block.id} className={styles.embedP}>
          {inline ?? "\u00A0"}
          {children}
        </p>
      );
    case "blockquote":
      return (
        <blockquote key={block.id} className={styles.embedQuote}>
          {inline}
          {children}
        </blockquote>
      );
    case "callout": {
      const tone = typeof props["tone"] === "string" ? props["tone"] : "info";
      const icon = typeof props["icon"] === "string" && props["icon"] ? props["icon"] : "💡";
      return (
        <div key={block.id} className={styles.embedCallout} data-tone={tone}>
          <span className={styles.embedCalloutIcon} aria-hidden="true">{icon}</span>
          <div className={styles.embedCalloutBody}>
            {inline && <p className={styles.embedP}>{inline}</p>}
            {children}
          </div>
        </div>
      );
    }
    case "codeBlock": {
      const lang = typeof props["language"] === "string" ? props["language"].trim() : "";
      const codeText = (block.content ?? []).map((n) => n.text ?? "").join("");
      return (
        <div key={block.id} className={styles.embedCodeWrap}>
          {lang && <div className={styles.embedCodeLang}>{lang}</div>}
          <pre className={styles.embedCode}>
            <code>{codeText}</code>
          </pre>
        </div>
      );
    }
    case "bulletList":
      return <ul key={block.id} className={styles.embedList}>{children}</ul>;
    case "orderedList":
      return <ol key={block.id} className={styles.embedOrderedList}>{children}</ol>;
    case "listItem":
      return (
        <li key={block.id} className={styles.embedListItem}>
          {inline}
          {children}
        </li>
      );
    case "taskList":
      return <ul key={block.id} className={styles.embedTaskList}>{children}</ul>;
    case "taskItem": {
      const checked = Boolean(props["checked"]);
      return (
        <li key={block.id} className={styles.embedTaskItem} data-checked={checked ? "true" : undefined}>
          <span className={styles.embedTaskBox} aria-hidden="true">
            {checked ? "✓" : ""}
          </span>
          <div className={styles.embedTaskBody}>
            {inline}
            {children}
          </div>
        </li>
      );
    }
    case "toggle": {
      const summaryContent = Array.isArray(props["summaryContent"])
        ? (props["summaryContent"] as PreviewInlineNode[])
        : undefined;
      const summaryText = typeof props["summary"] === "string" ? props["summary"] : "折叠块";
      return (
        <div key={block.id} className={styles.embedToggle}>
          <div className={styles.embedToggleTitle}>
            <span className={styles.embedToggleMarker} aria-hidden="true">▸</span>
            <span>{summaryContent ? renderInlineNodes(summaryContent, onJump) : summaryText}</span>
          </div>
          {children.length > 0 && <div className={styles.embedToggleBody}>{children}</div>}
        </div>
      );
    }
    case "horizontalRule":
      return <hr key={block.id} className={styles.embedHr} />;
    case "image": {
      const src = typeof props["src"] === "string" ? props["src"] : "";
      const alt = typeof props["alt"] === "string" ? props["alt"] : "";
      const caption = typeof props["caption"] === "string" ? props["caption"] : "";
      if (!src || !isSafeMediaSrc(src)) {
        return <div key={block.id} className={styles.embedMuted}>[图片：{alt || "未命名"}]</div>;
      }
      return (
        <figure key={block.id} className={styles.embedFigure}>
          <img src={src} alt={alt} loading="lazy" className={styles.embedImg} />
          {caption && <figcaption className={styles.embedCaption}>{caption}</figcaption>}
        </figure>
      );
    }
    case "table":
      return (
        <div key={block.id} className={styles.embedTableWrap}>
          <table className={styles.embedTable}>
            <tbody>{children}</tbody>
          </table>
        </div>
      );
    case "tableRow":
      return <tr key={block.id}>{children}</tr>;
    case "tableHeader":
      return (
        <th key={block.id} className={styles.embedTh}>
          {inline}
          {children}
        </th>
      );
    case "tableCell":
      return (
        <td key={block.id} className={styles.embedTd}>
          {inline}
          {children}
        </td>
      );
    case "columnList":
      return <div key={block.id} className={styles.embedColumns}>{children}</div>;
    case "column":
      return <div key={block.id} className={styles.embedColumn}>{children}</div>;
    case "mathBlock": {
      const latex = typeof props["latex"] === "string" ? props["latex"] : "";
      return (
        <pre key={block.id} className={styles.embedCode}>
          <code>{latex || "LaTeX 公式"}</code>
        </pre>
      );
    }
    case "bookmark": {
      const url = typeof props["url"] === "string" ? props["url"] : "";
      const title = typeof props["title"] === "string" ? props["title"] : url;
      return (
        <div key={block.id} className={styles.embedChip}>
          <span>书签 · {title || "网页链接"}</span>
        </div>
      );
    }
    case "fileBlock": {
      const name = typeof props["name"] === "string" ? props["name"] : "附件";
      return (
        <div key={block.id} className={styles.embedChip}>
          <span>附件 · {name}</span>
        </div>
      );
    }
    case "subpage": {
      const title = typeof props["title"] === "string" ? props["title"] : "子页面";
      return (
        <div key={block.id} className={styles.embedChip}>
          <span>子页面 · {title}</span>
        </div>
      );
    }
    default:
      if (!inline && children.length === 0) return null;
      return (
        <div key={block.id} className={styles.embedP}>
          {inline}
          {children}
        </div>
      );
  }
}

export function EmbedBlockContent({ doc, blockId, onJump }: EmbedBlockContentProps) {
  const rendered = renderBlockNode(doc, blockId, 0, new Set(), onJump);
  if (!rendered) {
    return <div className={styles.embedMuted}>（空白块）</div>;
  }
  return <div className={styles.embedRichBody}>{rendered}</div>;
}

export default EmbedBlockContent;
