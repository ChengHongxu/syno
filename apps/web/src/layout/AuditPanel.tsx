import { useEffect, useState } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./AuditPanel.module.css";

interface PrincipalView {
  id: string;
  kind: "human" | "agent" | "service";
  displayName: string;
}

interface ChangeView {
  id: string;
  op: string;
  principalId: string;
  nodeId: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
}

interface Props {
  token: string;
  nodeId: string | null;
  nodeTitle: string | null;
}

const TABS = [
  { id: "audit", label: "审计" },
  { id: "backlinks", label: "反链" },
  { id: "comments", label: "评论" },
] as const;

type TabId = (typeof TABS)[number]["id"];

/** op 名 → 人能读懂的动词。未知的 op 原样显示，别假装知道它的含义。 */
const OP_LABEL: Record<string, string> = {
  "node.create": "创建",
  "node.setBlocks": "修改正文",
  "node.patchBlocks": "修改正文",
  "node.updateTitle": "改标题",
  "node.setReviewState": "设置审阅状态",
  "node.move": "移动",
  "node.delete": "删除",
  "node.restore": "恢复",
  "record.create": "新建记录",
  "record.update": "改记录",
  "collection.updateSchema": "改字段定义",
  "file.delete": "删除文件",
  "space.create": "创建空间",
  "grant.create": "授权",
  "grant.revoke": "撤销授权",
  "oauth.authorize": "OAuth 安装授权",
  "webhook.create": "创建事件订阅",
  "webhook.update": "更新事件订阅",
  "webhook.delete": "删除事件订阅",
  "proposal.create": "提交提案",
  "session.undo": "撤销会话",
};

/**
 * 右侧面板：审计 / 反链 / 评论。
 *
 * 反链与评论在 M1 没有数据来源，标签照样放出来（mockup 里它们就是空的），
 * 点进去说清楚「还没有」，而不是藏掉。
 */
export default function AuditPanel({ token, nodeId, nodeTitle }: Props) {
  const [tab, setTab] = useState<TabId>("audit");
  const [changes, setChanges] = useState<ChangeView[] | null>(null);
  const [principals, setPrincipals] = useState<Map<string, PrincipalView>>(new Map());
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    callOp<{ principals: PrincipalView[] }>("principal.list", {}, token)
      .then((data) => setPrincipals(new Map(data.principals.map((p) => [p.id, p]))))
      .catch(() => {});
  }, [token]);

  useEffect(() => {
    setChanges(null);
    setFailed(false);
    if (!nodeId) return;
    let cancelled = false;
    callOp<{ changes: ChangeView[] }>("change.list", { nodeId, limit: 50 }, token)
      .then((data) => {
        if (!cancelled) setChanges(data.changes);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [nodeId, token]);

  return (
    <aside className={styles.panel} aria-label="详情面板">
      {/* 手机上的底部抽屉抓握条。桌面隐藏（见 Shell.module.css 窄屏块）。
          单独一个元素而不是 aside::before：只有元素自己能把 touch-action
          设成 none，竖直拖动才不会被浏览器先当成滚动接走 */}
      <div className={styles.grab} data-grab aria-hidden />
      <div className={styles.tabs} role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={tab === t.id}
            className={styles.tab}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className={styles.body} role="tabpanel">
        {tab === "audit" && (
          <AuditList
            changes={changes}
            principals={principals}
            nodeId={nodeId}
            nodeTitle={nodeTitle}
            failed={failed}
          />
        )}
        {tab === "backlinks" && (
          <Empty text={nodeTitle ? `还没有文档链接到「${nodeTitle}」。` : "未选中文档。"} />
        )}
        {tab === "comments" && <Empty text="评论还没有。选中正文里的一段文字即可添加。" />}
      </div>
    </aside>
  );
}

function AuditList({
  changes,
  principals,
  nodeId,
  nodeTitle,
  failed,
}: {
  changes: ChangeView[] | null;
  principals: Map<string, PrincipalView>;
  nodeId: string | null;
  nodeTitle: string | null;
  failed: boolean;
}) {
  if (!nodeId) return <Empty text="未选中文档。" />;
  if (failed) return <Empty text="审计记录加载失败。" />;
  if (changes === null) return <Empty text="加载中…" />;
  if (changes.length === 0) {
    return <Empty text={`「${nodeTitle || "无标题"}」还没有变更记录。`} />;
  }

  return (
    <ul className={styles.list}>
      {changes.map((c) => {
        const who = principals.get(c.principalId);
        const isAgent = who?.kind === "agent";
        const name = who?.displayName ?? "未知";
        return (
          <li key={c.id} className={styles.item}>
            <span className={styles.avatar} data-agent={isAgent || undefined} aria-hidden>
              {isAgent ? "AI" : name.slice(0, 1)}
            </span>
            <div className={styles.meta}>
              <p className={styles.who}>{name}</p>
              <p className={styles.what}>
                {OP_LABEL[c.op] ?? c.op}
                {diffSummary(c.payload) && <span> · {diffSummary(c.payload)}</span>}
              </p>
              <p className={styles.time}>{relativeTime(c.createdAt)}</p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** payload 里的块级 diff → 「+2 ~1 −0」；没有 diff 时返回空 */
function diffSummary(payload: Record<string, unknown>): string {
  const diff = payload["diff"] as
    | { added?: unknown[]; removed?: unknown[]; changed?: unknown[] }
    | undefined;
  if (!diff) return "";
  const n = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  return `+${n(diff.added)} ~${n(diff.changed)} −${n(diff.removed)}`;
}

function relativeTime(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const min = Math.round(diff / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.round(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(iso).toLocaleDateString("zh-CN");
}

function Empty({ text }: { text: string }) {
  return <p className={styles.empty}>{text}</p>;
}
