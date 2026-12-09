/**
 * 统一 `@mention` 的纯数据格式化与分组排序工具（零 DOM/CSS 依赖，便于单元测试）。
 */

export type MentionItemKind = "agent" | "human" | "page";

export interface MentionItem {
  id: string;
  kind: MentionItemKind;
  /** Must be named `label` — Mention node stores attrs.label for display */
  label: string;
  /** 主体 handle（不含前导 @），用于 Agent 与成员展示及回落识别 */
  handle?: string;
}

export interface MentionPrincipalRecord {
  id: string;
  kind: string;
  handle: string;
  displayName: string;
  status?: string;
}

export interface MentionPageRecord {
  id: string;
  title: string;
}

const VALID_HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/i;

/** 构造被后端 `extractPrincipalMentions` 识别的主体提及文本（优先 `@handle`） */
export function formatPrincipalMentionText(item: Pick<MentionItem, "handle" | "label">): string {
  const handle = item.handle?.trim() ?? "";
  if (handle && VALID_HANDLE_RE.test(handle)) {
    return `@${handle}`;
  }
  const label = item.label.trim();
  return `@${label || "成员"}`;
}

/** 构造被后端 `principalRefTarget` / `extractPrincipalMentions` 识别的 `/u/<principalId>` 链接 */
export function principalMentionHref(principalId: string): string {
  return `/u/${principalId.trim()}`;
}

export function principalMentionTitle(item: Pick<MentionItem, "kind" | "label">): string {
  const name = item.label.trim() || (item.kind === "agent" ? "Agent" : "成员");
  return item.kind === "agent" ? `Agent · ${name}` : name;
}

/**
 * 合并并分组排序 Agent、成员与页面候选列表：
 * - Agent 分组置顶（最多 6 项），便于在正文中随时 `@agent` 派发协作任务；
 * - 成员分组其次（最多 6 项）；
 * - 页面分组殿后（最多 8 项），保持既有页面提及体验。
 */
export function mergeUnifiedMentionItems(
  principals: readonly MentionPrincipalRecord[],
  pages: readonly MentionPageRecord[],
  query: string,
): MentionItem[] {
  const q = query.trim().toLowerCase();
  const agents: MentionItem[] = [];
  const humans: MentionItem[] = [];

  for (const p of principals) {
    if (p.status === "revoked") continue;
    if (p.kind !== "agent" && p.kind !== "human") continue;
    const displayName = (p.displayName || p.handle || "").trim();
    const handle = (p.handle || "").trim();
    if (!displayName && !handle) continue;
    if (
      q &&
      !displayName.toLowerCase().includes(q) &&
      !handle.toLowerCase().includes(q)
    ) {
      continue;
    }
    const entry: MentionItem = {
      id: p.id,
      kind: p.kind,
      label: displayName || handle,
      ...(handle ? { handle } : {}),
    };
    if (p.kind === "agent") {
      if (agents.length < 6) agents.push(entry);
    } else if (humans.length < 6) {
      humans.push(entry);
    }
  }

  const pageItems: MentionItem[] = pages.slice(0, 8).map((n) => ({
    id: n.id,
    kind: "page",
    label: n.title || "未命名页面",
  }));

  return [...agents, ...humans, ...pageItems];
}
