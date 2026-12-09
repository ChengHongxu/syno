import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { callOp } from "../lib/api.ts";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import styles from "./WorkspaceGeneralPanel.module.css";

const SpaceGuidelinesModal = lazy(() => import("../editor/SpaceGuidelinesModal.tsx"));

interface AgentsFrozenState {
  workspaceId: string;
  agentsFrozen: boolean;
  frozenAt: string | null;
  frozenBy: string | null;
}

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
  const [freezeState, setFreezeState] = useState<AgentsFrozenState | null>(null);
  const [freezeBusy, setFreezeBusy] = useState(false);
  const [freezeConfirmOpen, setFreezeConfirmOpen] = useState(false);
  const [freezeError, setFreezeError] = useState<string | null>(null);
  const [guidelinesSpace, setGuidelinesSpace] = useState<{ id: string; name: string } | null>(null);

  const loadOverview = useCallback(async () => {
    try {
      const [spacesRes, principalsRes, frozenRes] = await Promise.all([
        callOp<{ spaces: SpaceItem[] }>("space.list", {}, token),
        callOp<{ principals: PrincipalSummary[] }>("principal.list", {}, token),
        callOp<AgentsFrozenState>("workspace.getAgentsFrozen", {}, token).catch(() => null),
      ]);
      setSpaceList(spacesRes.spaces);
      setHumanCount(principalsRes.principals.filter((p) => p.kind === "human").length);
      setAgentCount(principalsRes.principals.filter((p) => p.kind === "agent").length);
      if (frozenRes) setFreezeState(frozenRes);
    } catch {
      // 若接口受限，保留外部传入的空间列表
    }
  }, [token]);

  async function applyAgentsFrozen(frozen: boolean, reason?: string) {
    if (freezeBusy) return;
    setFreezeBusy(true);
    setFreezeError(null);
    try {
      const next = await callOp<AgentsFrozenState>(
        "workspace.setAgentsFrozen",
        { frozen, ...(reason?.trim() ? { reason: reason.trim() } : {}) },
        token,
      );
      setFreezeState(next);
      setStatusMsg(
        next.agentsFrozen
          ? "已开启全局 Agent 急停冻结：当前工作区所有 Agent 的写入操作均已被拦截。"
          : "已解除全局 Agent 急停冻结，Agent 可恢复正常协作。",
      );
    } catch (err) {
      setFreezeError(err instanceof Error ? err.message : "切换 Agent 急停状态失败");
    } finally {
      setFreezeBusy(false);
    }
  }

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

        {/* Agent 全局安全急停（Kill Switch） */}
        <section className={styles.section} aria-labelledby="general-freeze-heading">
          <div className={styles.sectionHeadRow}>
            <h3 id="general-freeze-heading" className={styles.sectionTitleBare}>Agent 全局急停开关</h3>
            <span
              className={styles.freezeBadge}
              data-frozen={freezeState?.agentsFrozen ? "true" : "false"}
              data-testid="general-freeze-status"
            >
              {freezeState?.agentsFrozen ? "已冻结所有 Agent 写入" : "正常运行中"}
            </span>
          </div>

          <div
            className={styles.freezeCard}
            data-frozen={freezeState?.agentsFrozen ? "true" : "false"}
          >
            <div className={styles.kvInfo}>
              <span className={styles.kvLabel}>
                {freezeState?.agentsFrozen
                  ? "工作区 Agent 写入已全面急停"
                  : "紧急止损开关（Kill Switch）"}
              </span>
              <span className={styles.kvHint}>
                {freezeState?.agentsFrozen
                  ? `当前工作区内全部 Agent 的写操作（含提案提交）均被立即拦截，人类成员不受影响。${
                      freezeState.frozenAt
                        ? `冻结于 ${new Date(freezeState.frozenAt).toLocaleString("zh-CN")}。`
                        : ""
                    }`
                  : "出现异常批量写入或失控行为时，可一键全局冻结所有 Agent 写操作；人类成员不受影响。"}
              </span>
            </div>
            <button
              type="button"
              className={freezeState?.agentsFrozen ? styles.unfreezeBtn : styles.freezeBtn}
              disabled={freezeBusy}
              data-testid="general-freeze-toggle-btn"
              onClick={() => {
                if (freezeState?.agentsFrozen) {
                  void applyAgentsFrozen(false);
                } else {
                  setFreezeConfirmOpen(true);
                }
              }}
            >
              {freezeBusy
                ? "处理中…"
                : freezeState?.agentsFrozen
                  ? "已冻结所有 Agent 写入 · 点击解除"
                  : "全局急停冻结所有 Agent"}
            </button>
          </div>
          {freezeError && (
            <div className={styles.errorBox} role="alert">{freezeError}</div>
          )}
        </section>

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
                    <div className={styles.spaceMetaActions}>
                      {s.createdAt && (
                        <span className={styles.spaceDate}>
                          创建于 {new Date(s.createdAt).toLocaleDateString("zh-CN")}
                        </span>
                      )}
                      <button
                        type="button"
                        className={styles.guidelineBtn}
                        data-testid={`general-space-guidelines-${s.id}`}
                        onClick={() => setGuidelinesSpace({ id: s.id, name: s.name })}
                      >
                        协作准则
                      </button>
                    </div>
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

      <ConfirmDialog
        open={freezeConfirmOpen}
        title="确认全局急停冻结所有 Agent"
        message={"开启后，当前工作区内所有 Agent 的一切写操作（含提交提案）将被立即拦截拒绝。\n人类成员的编辑与审批不受影响，可随时点击解除。"}
        confirmLabel="立即全局冻结"
        danger
        prompt={{
          label: "急停原因（可选，记入审计日志）",
          placeholder: "例如：检测到异常批量写入，紧急止损…",
        }}
        onCancel={() => setFreezeConfirmOpen(false)}
        onConfirm={(reason) => {
          setFreezeConfirmOpen(false);
          void applyAgentsFrozen(true, reason);
        }}
      />

      {guidelinesSpace && (
        <Suspense fallback={null}>
          <SpaceGuidelinesModal
            open
            token={token}
            spaceId={guidelinesSpace.id}
            spaceName={guidelinesSpace.name}
            onClose={() => setGuidelinesSpace(null)}
          />
        </Suspense>
      )}
    </section>
  );
}
