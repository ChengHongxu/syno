import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { TagInput } from "../components/TagInput.tsx";
import { normalizeTag } from "../lib/tags.ts";
import { useWorkspaceTags } from "../lib/useWorkspaceTags.ts";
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
  spaces?: SpaceItem[];
  onRefreshSpaces?: () => void;
  onTagsChanged?: () => void;
  onOpenTab?: (tab: "export" | "import" | "members" | "permissions") => void;
}

export default function WorkspaceGeneralPanel({
  token,
  spaceId,
  spaceName,
  spaces: initialSpaces,
  onRefreshSpaces,
  onTagsChanged,
  onOpenTab,
}: WorkspaceGeneralPanelProps) {
  const [spaceList, setSpaceList] = useState<SpaceItem[]>(() => initialSpaces ?? []);
  const [humanCount, setHumanCount] = useState<number | null>(null);
  const [agentCount, setAgentCount] = useState<number | null>(null);
  const [newSpaceName, setNewSpaceName] = useState("");
  const [newSpaceTags, setNewSpaceTags] = useState<string[]>([]);
  const [tagSearch, setTagSearch] = useState("");
  const [tagVersion, setTagVersion] = useState(0);
  const tagNeedle = tagSearch.trim().replace(/^#+\s*/, "");
  const { tags: countedTags, error: tagListError } = useWorkspaceTags(token, 200, tagVersion, tagNeedle);
  const tags = useMemo(() => {
    const visible = new Map(countedTags.map((summary) => [summary.tag, summary]));
    const needle = tagNeedle.toLocaleLowerCase();
    for (const space of spaceList) {
      for (const tag of space.defaultTags ?? []) {
        if (!visible.has(tag) && tag.toLocaleLowerCase().includes(needle)) {
          visible.set(tag, { tag, nodeCount: 0, memoryCount: 0, totalCount: 0 });
        }
      }
    }
    return [...visible.values()];
  }, [countedTags, spaceList, tagNeedle]);
  const [tagEdit, setTagEdit] = useState<{ from: string; to: string } | null>(null);
  const [tagRemoval, setTagRemoval] = useState<string | null>(null);
  const [tagBusy, setTagBusy] = useState(false);
  const [tagFeedback, setTagFeedback] = useState<{ message: string; error?: boolean } | null>(null);
  const [updatingSpaceId, setUpdatingSpaceId] = useState<string | null>(null);
  const [readOnlySpaces, setReadOnlySpaces] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [freezeState, setFreezeState] = useState<AgentsFrozenState | null>(null);
  const [freezeBusy, setFreezeBusy] = useState(false);
  const [freezeConfirmOpen, setFreezeConfirmOpen] = useState(false);
  const [freezeError, setFreezeError] = useState<string | null>(null);
  const [automationPolicy, setAutomationPolicy] = useState<{ scheduledDispatchEnabled: boolean; canManage: boolean } | null>(null);
  const [automationPolicyBusy, setAutomationPolicyBusy] = useState(false);
  const [automationPolicyError, setAutomationPolicyError] = useState<string | null>(null);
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

    setAutomationPolicy(null);
    setAutomationPolicyError(null);
    void callOp<{ scheduledDispatchEnabled: boolean; canManage: boolean }>("workspace.getAutomationPolicy", {}, token)
      .then((state) => {
        if (current && generation.automationPolicy === mutationGeneration.current.automationPolicy) setAutomationPolicy(state);
      })
      .catch((err: unknown) => {
        if (current && generation.automationPolicy === mutationGeneration.current.automationPolicy) {
          setAutomationPolicyError(err instanceof SynoApiError && err.code === "forbidden"
            ? "当前权限无法查看定时派单状态。" : "无法读取定时派单状态。");
        }
      });
    return () => { current = false; };
  }, [token]);

  async function toggleAutomationPolicy() {
    if (!automationPolicy?.canManage || automationPolicyBusy) return;
    setAutomationPolicyBusy(true);
    setAutomationPolicyError(null);
    try {
      const next = await callOp<{ scheduledDispatchEnabled: boolean }>("workspace.setAutomationPolicy", { scheduledDispatchEnabled: !automationPolicy.scheduledDispatchEnabled }, token);
      mutationGeneration.current.automationPolicy += 1;
      setAutomationPolicy({ ...automationPolicy, scheduledDispatchEnabled: next.scheduledDispatchEnabled });
    } catch (err) {
      if (err instanceof SynoApiError && err.code === "forbidden") {
        mutationGeneration.current.automationPolicy += 1;
        setAutomationPolicy({ ...automationPolicy, canManage: false });
      } else {
        setAutomationPolicyError("无法更新派发状态，请重试。");
      }
    } finally {
      setAutomationPolicyBusy(false);
    }
  }

  async function handleCreateSpace(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = newSpaceName.trim();
    if (!trimmed || creating || tagBusy) return;
    setCreating(true);
    setError(null);
    setStatusMsg(null);
    try {
      const data = await callOp<{ space: SpaceItem }>("space.create", { name: trimmed, defaultTags: newSpaceTags }, token);
      mutationGeneration.current.spaces += 1;
      setSpaceList((prev) => [...prev, data.space]);
      setNewSpaceName("");
      setNewSpaceTags([]);
      setTagVersion((version) => version + 1);
      setStatusMsg(`已创建空间「${data.space.name}」`);
      onRefreshSpaces?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建空间失败");
    } finally {
      setCreating(false);
    }
  }

  async function updateSpaceTags(space: SpaceItem, defaultTags: string[]) {
    if (updatingSpaceId || tagBusy) return;
    setUpdatingSpaceId(space.id);
    setError(null);
    setStatusMsg(null);
    try {
      const data = await callOp<{ space: SpaceItem }>("space.update", { spaceId: space.id, defaultTags }, token);
      mutationGeneration.current.spaces += 1;
      setSpaceList((list) => list.map((item) => item.id === space.id ? data.space : item));
      setTagVersion((version) => version + 1);
      setStatusMsg("已更新「" + space.name + "」的默认标签");
      onRefreshSpaces?.();
    } catch (err) {
      if (err instanceof SynoApiError && err.code === "forbidden") {
        setReadOnlySpaces((ids) => [...ids, space.id]);
        setError("当前权限无法修改此空间的默认标签。");
      } else {
        setError("更新空间的默认标签失败，请重试。");
      }
    } finally {
      setUpdatingSpaceId(null);
    }
  }

  async function renameTag(fromTag: string, toTag: string | null) {
    if (tagBusy || creating || updatingSpaceId) return;
    setTagBusy(true);
    setTagFeedback(null);
    try {
      const result = await callOp<{ updatedSpaces: number; updatedNodes: number; updatedMemories: number }>(
        "tag.rename", { fromTag, toTag }, token,
      );
      const generation = ++mutationGeneration.current.spaces;
      setTagEdit(null);
      setTagVersion((version) => version + 1);
      onRefreshSpaces?.();
      onTagsChanged?.();
      void callOp<{ spaces: SpaceItem[] }>("space.list", {}, token).then((response) => {
        if (generation === mutationGeneration.current.spaces) setSpaceList(response.spaces);
      }).catch(() => {});
      setTagFeedback({ message: `已更新 ${result.updatedSpaces} 个空间、${result.updatedNodes} 篇文档、${result.updatedMemories} 条记忆。` });
    } catch (err) {
      setTagFeedback({ message: err instanceof Error ? err.message : "无法更新标签，请重试。", error: true });
    } finally {
      setTagBusy(false);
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
          <h3 id="general-automationPolicy-heading" className={styles.sectionTitle}>内置定时 Agent 派单</h3>
          <div className={styles.freezeCard}>
            <div className={styles.kvInfo}>
              {automationPolicy && <span className={styles.kvLabel}>{automationPolicy.scheduledDispatchEnabled ? "派发已开启" : "派发已关闭"}</span>}
              <span className={styles.kvHint}>开启后工作空间按计划自动触发定时 Agent 任务；暂停后仅响应手动或外部 API 触发。</span>
              {automationPolicy && !automationPolicy.canManage && <span className={styles.kvHint}>仅工作区所有者可修改。</span>}
            </div>
            {automationPolicy?.canManage && (
              <Button type="button" variant="secondary" size="sm" role="switch" aria-label="内置定时 Agent 派单"
                aria-checked={automationPolicy.scheduledDispatchEnabled} disabled={automationPolicyBusy} onClick={() => void toggleAutomationPolicy()}>
                {automationPolicyBusy ? "更新中…" : automationPolicy.scheduledDispatchEnabled ? "暂停派单" : "开启派单"}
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
            <div className={styles.scopeField}>
              <span>空间默认继承标签</span>
              <TagInput token={token} value={newSpaceTags} disabled={creating || tagBusy} label="新空间的默认标签"
                onChange={setNewSpaceTags} />
            </div>
            <button
              type="submit"
              className={styles.primaryBtn}
              disabled={creating || tagBusy || !newSpaceName.trim()}
            >
              {creating ? "创建中…" : "新建空间"}
            </button>
          </form>

          <p className={styles.kvHint}>放入该空间的文档自动继承这些标签（可留空）</p>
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
                      <div className={styles.scopeField}>
                        <span>默认继承标签</span>
                        <TagInput token={token} value={s.defaultTags ?? []} label={s.name + "的默认标签"}
                          disabled={updatingSpaceId !== null || tagBusy} readOnly={readOnlySpaces.includes(s.id)}
                          onChange={(next) => void updateSpaceTags(s, next)} />
                      </div>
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

        <section className={styles.section} aria-labelledby="general-tags-heading">
          <h3 id="general-tags-heading" className={styles.sectionTitle}>工作区标签管理</h3>
          <input type="search" className={styles.input} value={tagSearch} maxLength={200}
            onChange={(event) => setTagSearch(event.target.value)} placeholder="查找标签…" aria-label="查找工作区标签" />
          {tagListError && <p className={styles.errorBox} role="alert">无法加载标签，请稍后重试。</p>}
          {tagFeedback && <p className={tagFeedback.error ? styles.errorBox : styles.statusBox}
            role={tagFeedback.error ? "alert" : "status"}>{tagFeedback.message}</p>}
          {tags.length ? (
            <ul className={styles.spaceList} aria-label="工作区标签">
              {tags.map(({ tag, nodeCount, memoryCount }) => (
                <li className={styles.spaceRow} key={tag}>
                  <span className={styles.tagCount}>#{tag} · {nodeCount} 篇文档 / {memoryCount} 条记忆</span>
                  {tagEdit?.from === tag ? (
                    <form className={styles.spaceMetaActions} onSubmit={(event) => {
                      event.preventDefault();
                      const to = normalizeTag(tagEdit.to);
                      if (to && to !== tag) void renameTag(tag, to);
                    }}>
                      <input className={styles.input} value={tagEdit.to} aria-label={"#" + tag + " 的新名称"} autoFocus
                        disabled={tagBusy} onChange={(event) => setTagEdit({ from: tag, to: event.target.value })} />
                      <Button type="submit" size="sm" variant="secondary" disabled={tagBusy || creating || Boolean(updatingSpaceId) || !normalizeTag(tagEdit.to) || normalizeTag(tagEdit.to) === tag}>保存</Button>
                      <Button type="button" size="sm" disabled={tagBusy} onClick={() => setTagEdit(null)}>取消</Button>
                    </form>
                  ) : (
                    <div className={styles.spaceMetaActions}>
                      <Button type="button" size="sm" variant="secondary" disabled={tagBusy}
                        onClick={() => { setTagFeedback(null); setTagEdit({ from: tag, to: tag }); }}>重命名/合并</Button>
                      <Button type="button" size="sm" variant="ghost" disabled={tagBusy || creating || Boolean(updatingSpaceId)}
                        onClick={() => setTagRemoval(tag)}>移除标签</Button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          ) : !tagListError && <p className={styles.emptyText}>{tagSearch ? "没有匹配的标签。" : "暂无标签。"}</p>}
        </section>
        {tagRemoval !== null && (
          <ConfirmDialog open danger title="移除标签" confirmLabel="移除标签"
            message={`从你可以编辑的文档、记忆和空间默认标签中移除 #${tagRemoval}。`}
            onCancel={() => setTagRemoval(null)} onConfirm={() => {
              const tag = tagRemoval;
              setTagRemoval(null);
              void renameTag(tag, null);
            }} />
        )}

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
