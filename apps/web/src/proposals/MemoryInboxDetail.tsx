import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, Input, Modal, Tag, Textarea } from "@syno/ui";
import { TagInput } from "../components/TagInput.tsx";
import { ConfirmDialog } from "../components/ConfirmDialog.tsx";
import { callOp, SynoApiError } from "../lib/api.ts";
import { SPACE_LABEL } from "../lib/domain-labels.ts";
import type { InboxSpaceOption } from "./inbox-space.ts";
import {
  SENSITIVITY_LABELS, MEMORY_ACTION_LABELS, MEMORY_KIND_LABELS, VISIBILITY_LABELS,
  conflictingMemoryIds, formatMemorySource, memoryStatusLabel, type MemoryItem,
} from "./memory-inbox.ts";
import styles from "./MemoryInboxSection.module.css";

const PRODUCER_LABELS = { human: "成员", agent: "助手", service: "服务" };
const formatDateTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export interface MemoryPrincipal {
  id: string;
  displayName: string;
  kind: keyof typeof PRODUCER_LABELS;
  status: string;
}

interface Props {
  item: MemoryItem;
  token: string;
  spaces: InboxSpaceOption[];
  activeSpaceId?: string | null;
  principals: MemoryPrincipal[];
  getNodePath?: (nodeId: string) => string | undefined;
  onNavigateNode?: (nodeId: string) => void;
  onMutated: () => void;
  onReload: () => void;
}

function localExpiry(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function memoryDraft(item: MemoryItem) {
  return {
    content: item.content, tags: item.tags, visibility: item.visibility, sensitivity: item.sensitivity,
    semanticKey: item.semanticKey ?? "", validTo: localExpiry(item.validTo),
    botPrincipalId: item.botPrincipalId ?? "", spaceId: item.spaceId ?? "",
  };
}

export function MemoryInboxDetail({ item, token, spaces, activeSpaceId, principals, getNodePath, onNavigateNode, onMutated, onReload }: Props) {
  const [edits, setEdits] = useState<Partial<ReturnType<typeof memoryDraft>>>({});
  const [correcting, setCorrecting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedRevision, setSavedRevision] = useState(item.revision);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [dialog, setDialog] = useState<"reject" | "invalidate" | "delete" | null>(null);
  const [reason, setReason] = useState("");
  const [promotionSpace, setPromotionSpace] = useState<string | null>(null);
  const targetSpace = promotionSpace ?? item.spaceId ?? activeSpaceId ?? spaces[0]?.id;
  const candidate = item.status === "candidate";
  const active = item.status === "active";
  const editing = candidate || (active && correcting);
  const waitingForRevision = item.revision < savedRevision;
  const busy = saving || waitingForRevision;
  const draft = { ...memoryDraft(item), ...edits };
  const agents = principals.filter((principal) => principal.kind === "agent" && principal.status === "active");
  const producer = principals.find((principal) => principal.id === item.producerPrincipalId);
  const canSave = Boolean(draft.content.trim() && (draft.visibility !== "bot" || draft.botPrincipalId)
    && (draft.visibility !== "project" || draft.spaceId));

  useEffect(() => {
    setStale(false);
    setConflicts([]);
    setError(null);
  }, [item.revision]);

  function change<K extends keyof typeof draft>(key: K, value: (typeof draft)[K]) {
    setEdits((current) => ({ ...current, [key]: value }));
    setConflicts([]);
    setError(null);
  }

  async function mutate(op: string, fields: Record<string, unknown>, canReplace = false) {
    if (busy || stale) return;
    setSaving(true);
    setError(null);
    setConflicts([]);
    try {
      const { revision } = await callOp<{ revision: number }>(op, {
        memoryId: item.memoryId, expectedRevision: item.revision, ...fields,
      }, token);
      setSavedRevision(revision);
      setEdits({});
      setCorrecting(false);
      onMutated();
    } catch (err) {
      const ids = canReplace ? conflictingMemoryIds(err) : [];
      if (ids.length > 0) {
        setConflicts(ids);
      } else if (err instanceof SynoApiError && (err.code === "conflict" || err.code === "not_found")) {
        setError("这条记忆已变更，请刷新列表后再试。");
        setStale(true);
      } else if (err instanceof SynoApiError && err.code === "forbidden") {
        setError("权限不足，或这条记忆的来源已无法访问。");
      } else if (err instanceof SynoApiError && err.message === "Memory validity ends before it starts") {
        setError("失效时间须晚于生效时间。");
      } else {
        setError("操作失败，请检查输入后重试。");
      }
    } finally {
      setSaving(false);
    }
  }

  function confirm(supersedeConflicts = false) {
    if (!canSave) return;
    void mutate("memory.review", {
      decision: "confirm",
      ...(correcting ? { correctActive: true } : {}),
      ...(supersedeConflicts ? { supersedeConflicts: true } : {}),
      ...draft,

      content: draft.content === item.content ? item.content : draft.content.trim(),
      semanticKey: draft.semanticKey === item.semanticKey ? item.semanticKey : (draft.semanticKey.trim() || null),
      botPrincipalId: draft.visibility === "bot" ? draft.botPrincipalId : null,
      spaceId: draft.spaceId || null,
      validTo: draft.validTo === localExpiry(item.validTo) ? item.validTo : draft.validTo ? new Date(draft.validTo).toISOString() : null,
    }, true);
  }

  async function promote() {
    if (!targetSpace || busy) return;
    setSaving(true);
    setError(null);
    try {
      const { node } = await callOp<{ node: { id: string } }>("memory.promoteToNode", {
        memoryId: item.memoryId, spaceId: targetSpace,
      }, token);
      onMutated();
      onNavigateNode?.(node.id);
    } catch (err) {
      setError(err instanceof SynoApiError && err.code === "forbidden"
        ? `无法在目标${SPACE_LABEL}创建笔记，或这条记忆的来源已无法访问。`
        : "转为笔记失败，请重试。");
    } finally {
      setSaving(false);
    }
  }

  function submitReason(event: FormEvent) {
    event.preventDefault();
    const cleaned = reason.trim();
    if (dialog === "invalidate" && !cleaned) return;
    setDialog(null);
    if (dialog === "invalidate") void mutate("memory.invalidate", { reason: cleaned });
    else void mutate("memory.review", { decision: "reject", ...(cleaned ? { reason: cleaned } : {}) });
  }

  function openDialog(action: NonNullable<typeof dialog>) {
    setReason("");
    setDialog(action);
  }

  return (
    <article className={styles.detail} aria-label="记忆详情">
      <div className={styles.tags}>
        {item.tags.map((tag) => <Tag key={tag} size="sm" color="teal">#{tag}</Tag>)}
        <Tag size="sm">{MEMORY_KIND_LABELS[item.kind]}</Tag>
        <Badge>{memoryStatusLabel(item)}</Badge>
      </div>

      {editing ? (
        <form className={styles.form} onSubmit={(event) => { event.preventDefault(); confirm(); }}>
          <label className={styles.field}>记忆内容
            <Textarea value={draft.content} onChange={(event) => change("content", event.target.value)} rows={4}
              maxLength={8000} disabled={busy} required />
          </label>
          <div className={styles.field}>内容标签
            <TagInput token={token} value={draft.tags} disabled={busy} label="内容标签"
              onChange={(tags) => change("tags", tags)} />
          </div>
          <div className={styles.fields}>
            <label className={styles.field}>可见范围
              <select value={draft.visibility} onChange={(event) => change("visibility", event.target.value as MemoryItem["visibility"])} disabled={busy}>
                {Object.entries(VISIBILITY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label className={styles.field}>信息级别
              <select value={draft.sensitivity} onChange={(event) => change("sensitivity", event.target.value as MemoryItem["sensitivity"])} disabled={busy}>
                {Object.entries(SENSITIVITY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            {draft.visibility === "bot" && (
              <label className={styles.field}>指定助手
                <select value={draft.botPrincipalId} onChange={(event) => change("botPrincipalId", event.target.value)} disabled={busy} required>
                  <option value="">选择助手</option>
                  {draft.botPrincipalId && !agents.some((agent) => agent.id === draft.botPrincipalId) && (
                    <option value={draft.botPrincipalId}>{principals.find((p) => p.id === draft.botPrincipalId)?.displayName ?? "当前助手"}</option>
                  )}
                  {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.displayName}</option>)}
                </select>
              </label>
            )}
            <label className={styles.field}>{draft.visibility === "project" ? `共享${SPACE_LABEL}` : `所属${SPACE_LABEL}`}
              <select value={draft.spaceId} onChange={(event) => change("spaceId", event.target.value)} disabled={busy}
                required={draft.visibility === "project"}>
                <option value="">{draft.visibility === "project" ? `选择${SPACE_LABEL}` : "无"}</option>
                {draft.spaceId && !spaces.some((space) => space.id === draft.spaceId) && <option value={draft.spaceId}>当前{SPACE_LABEL}</option>}
                {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
              </select>
            </label>
            <Input label="主题标识（可选）" value={draft.semanticKey} maxLength={500} disabled={busy}
              onChange={(event) => change("semanticKey", event.target.value)} />
            <Input label="失效时间（可选）" type="datetime-local" value={draft.validTo} disabled={busy}
              onChange={(event) => change("validTo", event.target.value)} />
          </div>

          {conflicts.length > 0 && (
            <div className={styles.conflict} role="alert">
              <p>同一主题已有 {conflicts.length} 条生效记忆。替代后，旧记录将移入历史记录。</p>
              <Button type="button" variant="primary" size="sm" disabled={busy || !canSave} onClick={() => confirm(true)}>替代旧记录并确认</Button>
            </div>
          )}
          <div className={styles.actions}>
            {candidate ? (
              <Button type="button" disabled={busy || stale} onClick={() => openDialog("reject")}>{MEMORY_ACTION_LABELS.reject}</Button>
            ) : (
              <Button type="button" disabled={busy} onClick={() => {
                setCorrecting(false);
                setEdits({});
                setConflicts([]);
                setError(null);
              }}>取消修改</Button>
            )}
            <Button type="submit" variant="primary" disabled={busy || stale || !canSave || conflicts.length > 0}>
              {busy ? "处理中…" : candidate ? "确认生效" : "保存修改"}
            </Button>
          </div>
        </form>
      ) : <p className={styles.content}>{item.content}</p>}

      {error && <p className={styles.error} role="alert">{error}</p>}
      {(stale || waitingForRevision) && (
        <Button type="button" variant="secondary" size="sm" onClick={() => {
          setError(null);
          setStale(false);
          onReload();
        }}>{MEMORY_ACTION_LABELS.refresh}</Button>
      )}

      <dl className={styles.metadata}>
        <dt>记录者</dt><dd>{producer?.displayName ?? item.producerPrincipalId} · {PRODUCER_LABELS[item.producerKind]}</dd>
        <dt>依据</dt><dd>{item.evidenceKind === "observation" ? "直接观察" : "AI 推断"}
          {item.confidence !== null && " · 置信度 " + Math.round(item.confidence * 100) + "%"}
        </dd>
        <dt>有效期</dt><dd>{formatDateTime.format(new Date(item.validFrom))} 至 {item.validTo ? formatDateTime.format(new Date(item.validTo)) : "长期"}</dd>
        {!editing && <><dt>可见范围</dt><dd>{VISIBILITY_LABELS[item.visibility]}</dd>
          <dt>信息级别</dt><dd>{SENSITIVITY_LABELS[item.sensitivity]}</dd></>}
        {item.invalidationReason && <><dt>失效原因</dt><dd>{item.invalidationReason}</dd></>}
        {item.reviewReason && <><dt>审核说明</dt><dd>{item.reviewReason}</dd></>}
      </dl>

      <section className={styles.sources} aria-label="来源出处">
        <h3>来源出处</h3>
        {item.sourceRefs.length > 0 ? (
          <ul className={styles.tags}>
            {item.sourceRefs.map((ref) => {
              const { label, nodeId } = formatMemorySource(ref, getNodePath);
              return (
                <li key={ref} title={ref}>
                  {nodeId && onNavigateNode ? (
                    <Button type="button" variant="secondary" size="sm" onClick={() => onNavigateNode(nodeId)}>{label}</Button>
                  ) : <Tag size="sm">{label}</Tag>}
                </li>
              );
            })}
          </ul>
        ) : <p>暂无出处</p>}
      </section>

      {!correcting && targetSpace && onNavigateNode && (
        <div className={styles.actions}>
          {spaces.length > 1 && (
            <label className={styles.field}>笔记保存到
              <select value={targetSpace} disabled={busy} onChange={(event) => setPromotionSpace(event.target.value)}>
                {!spaces.some((space) => space.id === targetSpace) && <option value={targetSpace}>记忆所属{SPACE_LABEL}</option>}
                {spaces.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
              </select>
            </label>
          )}
          <Button type="button" variant="secondary" disabled={busy || stale} onClick={() => void promote()}>转为笔记</Button>
        </div>
      )}

      {active && !correcting && (
        <div className={styles.actions}>
          <Button type="button" variant="secondary" disabled={busy || stale} onClick={() => setCorrecting(true)}>修改 / 纠正</Button>
          <Button type="button" disabled={busy || stale} onClick={() => openDialog("invalidate")}>{MEMORY_ACTION_LABELS.invalidate}</Button>
          <Button type="button" variant="danger" disabled={busy || stale} onClick={() => openDialog("delete")}>{MEMORY_ACTION_LABELS.delete}</Button>
        </div>
      )}

      {(dialog === "reject" || dialog === "invalidate") && (
        <Modal open size="sm" title={dialog === "reject" ? "驳回记忆" : "标记记忆失效"} onClose={() => setDialog(null)}>
          <form className={styles.form} onSubmit={submitReason}>
            <p>{dialog === "reject" ? "驳回后可在历史记录中查看。" : "失效后，助手将停止使用这条记忆，你仍可在历史记录中查看。"}</p>
            <Input label={dialog === "reject" ? "驳回原因（可选）" : "失效原因"} value={reason}
              onChange={(event) => setReason(event.target.value)} maxLength={2000} required={dialog === "invalidate"} autoFocus />
            <div className={styles.actions}>
              <Button type="button" onClick={() => setDialog(null)}>取消</Button>
              <Button type="submit" variant="primary" disabled={dialog === "invalidate" && !reason.trim()}>
                {MEMORY_ACTION_LABELS[dialog]}
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {dialog === "delete" && (
        <ConfirmDialog open danger title="彻底删除记忆" message="这会永久清除这条记忆的内容、来源和所有历史版本，删除后无法恢复。"
          confirmLabel={MEMORY_ACTION_LABELS.delete} onCancel={() => setDialog(null)} onConfirm={() => {
            setDialog(null);
            void mutate("memory.delete", {});
          }} />
      )}
    </article>
  );
}
