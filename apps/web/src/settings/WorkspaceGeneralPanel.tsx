import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Button } from "@syno/ui";
import { callOp, SynoApiError } from "../lib/api.ts";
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
  defaultTags?: string[];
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
  const [newSpaceScope, setNewSpaceScope] = useState("");
  const [updatingSpaceId, setUpdatingSpaceId] = useState<string | null>(null);
  const [readOnlySpaces, setReadOnlySpaces] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [freezeState, setFreezeState] = useState<AgentsFrozenState | null>(null);
  const [freezeBusy, setFreezeBusy] = useState(false);
  const [freezeConfirmOpen, setFreezeConfirmOpen] = useState(false);
  const [freezeError, setFreezeError] = useState<string | null>(null);
  const [automationPolicy, setV1] = useState<{ scheduledDispatchEnabled: boolean; canManage: boolean } | null>(null);
  const [automationPolicyBusy, setV1Busy] = useState(false);
  const [automationPolicyError, setV1Error] = useState<string | null>(null);
  const [guidelinesSpace, setGuidelinesSpace] = useState<{ id: string; name: string } | null>(null);
  const mutationGeneration = useRef({ spaces: 0, automationPolicy: 0 });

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
    let current = true;
    const generation = { ...mutationGeneration.current };
    void Promise.all([
      callOp<{ spaces: SpaceItem[] }>("space.list", {}, token),
      callOp<{ principals: PrincipalSummary[] }>("principal.list", {}, token),
      callOp<AgentsFrozenState>("workspace.getAgentsFrozen", {}, token).catch(() => null),
    ]).then(([spacesRes, principalsRes, frozenRes]) => {
      if (!current) return;
      if (generation.spaces === mutationGeneration.current.spaces) setSpaceList(spacesRes.spaces);
      setHumanCount(principalsRes.principals.filter((p) => p.kind === "human").length);
      setAgentCount(principalsRes.principals.filter((p) => p.kind === "agent").length);
      if (frozenRes) setFreezeState(frozenRes);
    }).catch(() => {
      // 若接口受限，保留外部传入的空间列表
    });

    setV1(null);
    setV1Error(null);
    void callOp<{ scheduledDispatchEnabled: boolean; canManage: boolean }>("workspace.getAutomationPolicy", {}, token)
      .then((state) => {
        if (current && generation.automationPolicy === mutationGeneration.current.automationPolicy) setV1(state);
      })
      .catch((err: unknown) => {
        if (current && generation.automationPolicy === mutationGeneration.current.automationPolicy) {
          setV1Error(err instanceof SynoApiError && err.code === "forbidden"
            ? "当前权限无法查看托管状态。" : "无法读取托管状态。");
        }
      });
    return () => { current = false; };
  }, [token]);

  async function toggleV1() {
    if (!automationPolicy?.canManage || automationPolicyBusy) return;
    setV1Busy(true);
    setV1Error(null);
    try {
      const next = await callOp<{ scheduledDispatchEnabled: boolean }>("workspace.setAutomationPolicy", { scheduledDispatchEnabled: !automationPolicy.scheduledDispatchEnabled }, token);
      mutationGeneration.current.automationPolicy += 1;
      setV1({ ...automationPolicy, scheduledDispatchEnabled: next.scheduledDispatchEnabled });
    } catch (err) {
      if (err instanceof SynoApiError && err.code === "forbidden") {
        mutationGeneration.current.automationPolicy += 1;
        setV1({ ...automationPolicy, canManage: false });
      } else {
        setV1Error("无法更新派发状态，请重试。");
      }
    } finally {
      setV1Busy(false);
    }
  }

  async function handleCreateSpace(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = newSpaceName.trim();
    if (!trimmed) return;
    setCreating(true);
    setError(null);
    setStatusMsg(null);
    try {
      const data = await callOp<{ space: SpaceItem }>("space.create", { name: trimmed, defaultTags: newSpaceScope.split(",") }, token);
      mutationGeneration.current.spaces += 1;
      setSpaceList((prev) => [...prev, data.space]);
      setNewSpaceName("");
      setNewSpaceScope("");
      setStatusMsg(`已创建空间「${data.space.name}」`);
      onRefreshSpaces?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建空间失败");
    } finally {
      setCreating(false);
    }
  }

  async function updateSpaceScope(space: SpaceItem, defaultTags: string[]) {
    if (updatingSpaceId || space.defaultTags?.join(",") === defaultTags.join(",")) return;
    setUpdatingSpaceId(space.id);
    setError(null);
    setStatusMsg(null);
    try {
      const data = await callOp<{ space: SpaceItem }>("space.update", { spaceId: space.id, defaultTags }, token);
      mutationGeneration.current.spaces += 1;
      setSpaceList((list) => list.map((item) => item.id === space.id ? data.space : item));
      setStatusMsg("已更新「" + space.name + "」的默认归属");
      onRefreshSpaces?.();
    } catch (err) {
      if (err instanceof SynoApiError && err.code === "forbidden") {
        setReadOnlySpaces((ids) => [...ids, space.id]);
        setError("当前权限无法修改此空间的默认归属。");
      } else {
        setError("更新空间的默认归属失败，请重试。");
      }
    } finally {
      setUpdatingSpaceId(null);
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
                  : "紧急暂停 Agent 写入"}
              </span>
              <span className={styles.kvHint}>
                {freezeState?.agentsFrozen
                  ? `当前工作区内全部 Agent 的写操作（含提案提交）均被立即拦截，人类成员不受影响。${
                      freezeState.frozenAt
                        ? `冻结于 ${new Date(freezeState.frozenAt).toLocaleString("zh-CN")}。`
                        : ""
                    }`
                  : "遇到异常批量更新时，可暂停此工作区所有 Agent 的写入。成员仍可编辑。"}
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
                  : "暂停 Agent 写入"}
            </button>
          </div>
          {freezeError && (
            <div className={styles.errorBox} role="alert">{freezeError}</div>
          )}
        </section>

        <section className={styles.section} aria-labelledby="general-automationPolicy-heading">
          <h3 id="general-automationPolicy-heading" className={styles.sectionTitle}>定时派发</h3>
          <div className={styles.freezeCard}>
            <div className={styles.kvInfo}>
              {automationPolicy && <span className={styles.kvLabel}>{automationPolicy.scheduledDispatchEnabled ? "派发已开启" : "派发已关闭"}</span>}
              <span className={styles.kvHint}>控制本工作区是否运行定时智能体派发任务。</span>
              {automationPolicy && !automationPolicy.canManage && <span className={styles.kvHint}>仅工作区所有者可修改。</span>}
            </div>
            {automationPolicy?.canManage && (
              <Button type="button" variant="secondary" size="sm" disabled={automationPolicyBusy} onClick={() => void toggleV1()}>
                {automationPolicyBusy ? "更新中…" : automationPolicy.scheduledDispatchEnabled ? "关闭派发" : "开启派发"}
              </Button>
            )}
          </div>
          {automationPolicyError && <p className={styles.errorBox} role="alert">{automationPolicyError}</p>}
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
            <label className={styles.scopeField}>默认标签（逗号分隔）
              <input className={styles.input} value={newSpaceScope} disabled={creating}
                onChange={(event) => setNewSpaceScope(event.target.value)} />
            </label>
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
                      {s.defaultTags && (
                        <label className={styles.scopeField}>默认标签（逗号分隔）
                          <input key={s.defaultTags.join(",")} className={styles.input} aria-label={s.name + "的默认标签"}
                            defaultValue={s.defaultTags.join(",")} disabled={updatingSpaceId !== null || readOnlySpaces.includes(s.id)}
                            onBlur={(event) => void updateSpaceScope(s, event.target.value.split(","))} />
                        </label>
                      )}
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
