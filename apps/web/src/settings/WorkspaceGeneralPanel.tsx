import { useCallback, useEffect, useState } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./WorkspaceGeneralPanel.module.css";

interface SpaceItem {
  id: string;
  name: string;
  createdAt?: string;
}

interface PrincipalSummary {
  id: string;
  kind: "human" | "agent" | "service";
}

export interface WorkspaceGeneralPanelProps {
  token: string;
  spaceId: string | null;
  spaceName: string;
  spaces?: Array<{ id: string; name: string }>;
  onRefreshSpaces?: () => void;
  onOpenTab?: (tab: "export" | "import" | "members" | "permissions") => void;
}

export default function WorkspaceGeneralPanel({
  token,
  spaceId,
  spaceName,
  spaces: initialSpaces,
  onRefreshSpaces,
  onOpenTab,
}: WorkspaceGeneralPanelProps) {
  const [spaceList, setSpaceList] = useState<SpaceItem[]>(() => initialSpaces ?? []);
  const [humanCount, setHumanCount] = useState<number | null>(null);
  const [agentCount, setAgentCount] = useState<number | null>(null);
  const [newSpaceName, setNewSpaceName] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      const [spacesRes, principalsRes] = await Promise.all([
        callOp<{ spaces: SpaceItem[] }>("space.list", {}, token),
        callOp<{ principals: PrincipalSummary[] }>("principal.list", {}, token),
      ]);
      setSpaceList(spacesRes.spaces);
      setHumanCount(principalsRes.principals.filter((p) => p.kind === "human").length);
      setAgentCount(principalsRes.principals.filter((p) => p.kind === "agent").length);
    } catch {
      // 若接口受限，保留外部传入的空间列表
    }
  }, [token]);

  useEffect(() => {
    if (initialSpaces && initialSpaces.length > 0 && spaceList.length === 0) {
      setSpaceList(initialSpaces);
    }
  }, [initialSpaces, spaceList.length]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  async function handleCreateSpace(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = newSpaceName.trim();
    if (!trimmed) return;
    setCreating(true);
    setError(null);
    setStatusMsg(null);
    try {
      const data = await callOp<{ space: SpaceItem }>("space.create", { name: trimmed }, token);
      setSpaceList((prev) => [...prev, data.space]);
      setNewSpaceName("");
      setStatusMsg(`已创建空间「${data.space.name}」`);
      onRefreshSpaces?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建空间失败");
    } finally {
      setCreating(false);
    }
  }

  return (
    <section className={styles.panel} role="region" aria-label="工作区通用">
      <div className={styles.body}>
        <header className={styles.pageIntro}>
          <h2 className={styles.pageTitle}>工作区通用</h2>
          <p className={styles.pageDesc}>管理当前工作区与空间结构，查看成员与协作 Agent 概览。</p>
        </header>

        {/* 工作区概览卡片 */}
        <div className={styles.overviewGrid}>
          <div className={styles.overviewCard}>
            <span className={styles.overviewLabel}>当前所在空间</span>
            <span className={styles.overviewValue} title={spaceName || "未选择"}>
              {spaceName || "未选择"}
            </span>
          </div>
          <div className={styles.overviewCard}>
            <span className={styles.overviewLabel}>空间总数</span>
            <span className={styles.overviewValue}>{spaceList.length}</span>
          </div>
          <div className={styles.overviewCard}>
            <span className={styles.overviewLabel}>成员 / Agent</span>
            <span className={styles.overviewValue}>
              {humanCount == null ? "—" : `${humanCount} 人 · ${agentCount ?? 0} Agent`}
            </span>
          </div>
        </div>

        {/* 空间管理 */}
        <section className={styles.section} aria-labelledby="general-spaces-heading">
          <h3 id="general-spaces-heading" className={styles.sectionTitle}>空间管理</h3>

          <form className={styles.createForm} onSubmit={(e) => void handleCreateSpace(e)}>
            <input
              type="text"
              className={styles.input}
              value={newSpaceName}
              onChange={(e) => setNewSpaceName(e.target.value)}
              placeholder="输入新空间名称，例如「产品研发」或「项目归档」"
              aria-label="新空间名称"
              maxLength={200}
              disabled={creating}
            />
            <button
              type="submit"
              className={styles.primaryBtn}
              disabled={creating || !newSpaceName.trim()}
            >
              {creating ? "创建中…" : "新建空间"}
            </button>
          </form>

          {error && (
            <div className={styles.errorBox} role="alert">{error}</div>
          )}
          {statusMsg && (
            <div className={styles.statusBox} role="status">{statusMsg}</div>
          )}

          {spaceList.length > 0 ? (
            <ul className={styles.spaceList} aria-label="全部空间列表">
              {spaceList.map((s) => {
                const active = s.id === spaceId;
                return (
                  <li key={s.id} className={styles.spaceRow}>
                    <div className={styles.spaceMain}>
                      <span className={styles.spaceName}>{s.name}</span>
                      {active && <span className={styles.currentBadge}>当前空间</span>}
                    </div>
                    {s.createdAt && (
                      <span className={styles.spaceDate}>
                        创建于 {new Date(s.createdAt).toLocaleDateString("zh-CN")}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className={styles.emptyText}>当前工作区暂无可展示的空间。</p>
          )}
        </section>

        {/* 快捷迁移与导出入口 */}
        {onOpenTab && (
          <section className={styles.section} aria-labelledby="general-quick-heading">
            <h3 id="general-quick-heading" className={styles.sectionTitle}>数据与协作</h3>

            <div className={styles.kvRow}>
              <div className={styles.kvInfo}>
                <span className={styles.kvLabel}>工作区全库导出</span>
                <span className={styles.kvHint}>以 Markdown、CSV 与无损 JSON 打包带走全部知识资产</span>
              </div>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => onOpenTab("export")}
              >
                前往导出
              </button>
            </div>

            <div className={styles.kvRow}>
              <div className={styles.kvInfo}>
                <span className={styles.kvLabel}>从外部工具导入</span>
                <span className={styles.kvHint}>支持 Obsidian Vault、Notion 压缩包与 Markdown 文件夹</span>
              </div>
              <button
                type="button"
                className={styles.secondaryBtn}
                onClick={() => onOpenTab("import")}
              >
                前往导入
              </button>
            </div>
          </section>
        )}
      </div>
    </section>
  );
}
