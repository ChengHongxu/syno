import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import { withWorkspaceClient, withReadClient } from "@syno/db";
import type { PoolClient } from "pg";
import { assertDelegatedAccess, assertExpectedRevision, lockWorkspaceSetting } from "./policy.js";
import { loadEffectiveTrustLevel, requiresProposal, resolveTargetSpaceId } from "./trust.js";
import { assessOpRisk, proposalWrite } from "./risk.js";
import { lockRecordAndCollection } from "./journal-records.js";
import { proposalTitle } from "./proposal-title.js";
import { RELATION_RANK, type AnyOp, type OpContext, type OpMiddleware, type Relation, type Target } from "./types.js";

import {
  blockSearch,
  nodeBacklinks,
  nodeCreate,
  nodeDelete,
  nodeDuplicate,
  nodeEdges,
  nodeEmptyTrash,
  nodeGet,
  nodeGetBatch,
  nodeList,
  nodeListTrash,
  nodeMove,
  nodePatchBlocks,
  nodePurge,
  nodeRestore,
  nodeSetBlocks,
  nodeSetReviewState,
  nodeUpdateProps,
  nodeUpdateDocument,
  nodeUpdateTitle,
  type TrashNodeView,
} from "./ops/nodes.js";
import {
  spaceAddGuideline,
  spaceCreate,
  spaceUpdate,
  spaceArchive,
  spaceRestore,
  spaceDelete,
  workspaceGet,
  workspaceUpdate,
  workspaceGetAutomationPolicy,
  workspaceSetAutomationPolicy,
  spaceDeleteGuideline,
  spaceList,
  spaceListGuidelines,
  workspaceGetAgentsFrozen,
  workspaceSetAgentsFrozen,
  type SpaceGuidelineView,
} from "./ops/spaces.js";
import {
  collectionQuery,
  collectionUpdateSchema,
  collectionSaveViews,
  collectionSaveTemplate,
  collectionDeleteTemplate,
  recordCreate,
  recordUpdate,
} from "./ops/collections.js";
import { journalGetConfig, journalGetOrCreate, journalInitJournalDb, journalInitTaskBoard, journalListRange, journalMigrateLegacy, journalUpdateConfig } from "./ops/journal.js";
import { search } from "./ops/search.js";
import { tagList, tagRename, tagSetColor } from "./ops/tags.js";
import { memoryUpsert, memoryList, memoryGet, memoryReview, memoryInvalidate, memoryDelete, memoryPromoteToNode } from "./ops/memories.js";
export { MIN_TRUST_TIERS } from "./epistemic.js";
import { contextPack } from "./epistemic.js";
import {
  changeCreateAnchor,
  changeList,
  changeListAnchors,
  changeUndo,
  changeVerify,
  computeThreeWayUndoDoc,
  mergeUndoThreeWay,
  type AuditAnchorView,
} from "./ops/changes.js";
import { principalInvite, principalList, principalSetStatus, principalWhoami } from "./ops/principals.js";
import { grantCreate, grantExplain, grantList, grantMatrix, grantRevoke } from "./ops/grants.js";
import {
  blockAclRemove,
  blockAclUpsert,
  nodePermissions,
  type BlockExceptionView,
  type DirectNodeGrantItem,
  type InheritedNodeGrantItem,
  type NodePermissionsView,
} from "./ops/block-acl.js";
import {
  proposalAnnotateReview,
  proposalApprove,
  proposalCreate,
  proposalList,
  proposalListReviews,
  proposalReject,
  type ProposalReviewView,
} from "./ops/proposals.js";
import { fileDelete, fileGet, fileUpload } from "./ops/files.js";
import {
  agentCreate,
  agentResetTrust,
  agentTrustStatus,
  agentUpdate,
  enforceAgentQuota,
  type AgentQuota,
} from "./ops/agents.js";
import {
  agentDispatchTask,
  agentListTasks,
  agentUpdateTask,
  MAX_A2A_DELEGATION_DEPTH,
  type AgentTaskStatus,
  type AgentTaskView,
  type DispatchTaskResult,
} from "./ops/tasks.js";
import { sessionCreate, sessionClose, sessionFail, sessionUndo, sessionList } from "./ops/sessions.js";
import {
  inboxSummary,
  inboxList,
  inboxMarkMentionRead,
  inboxAckFailedTask,
  inboxRetryFailedSession,
  inboxReverifyStale,
  sweepExpiredNodes,
  type InboxCounts,
  type MentionInboxItem,
  type StaleNodeInboxItem,
  type FailedTaskInboxItem,
} from "./ops/inbox.js";
import {
  webhookList,
  webhookCreate,
  webhookUpdate,
  webhookDelete,
  webhookDeliveries,
  webhookPreviewFilter,
  webhookTest,
  webhookFlushOutbox,
} from "./ops/webhooks.js";
import {
  shareList,
  shareCreate,
  shareUpdate,
  shareRevoke,
  shareCommentsList,
  shareCommentModerate,
  type ShareLinkRow,
  type ShareLinkView,
  type ShareCommentView,
  type ShareOverviewResult,
} from "./ops/shares.js";
import {
  commentList,
  commentCreate,
  commentResolve,
  commentDelete,
  type CommentView,
} from "./ops/comments.js";
import {
  captureNodeRevision,
  ensureBaselineRevisionBeforeEdit,
  nodeListRevisions,
  nodeGetRevision,
  nodeCreateRevision,
  nodeRestoreRevision,
  type RevisionReason,
  type RevisionSummaryView,
  type RevisionDetailView,
  type CaptureRevisionParams,
} from "./ops/revisions.js";
import { nodeQuery, nodeGraph } from "./ops/query.js";
import {
  automationList,
  automationCreate,
  automationUpdate,
  automationDelete,
  automationRun,
  automationListRuns,
  evaluateAutomationsForOutboxEvent,
  type AutomationTriggerType,
  type AutomationActionType,
  type AutomationRuleView,
  type AutomationRunView,
  type OutboxAutomationEvent,
  type AutomationRegistryExecutor,
} from "./ops/automations.js";
import {
  templateList,
  templateCreate,
  templateUpdate,
  templateDelete,
  templateInstantiate,
  renderTemplateVariables,
  type TemplateVariableDef,
  type WorkspaceTemplateView,
} from "./ops/templates.js";
import {
  promptList,
  promptCreate,
  promptUpdate,
  promptDelete,
  promptRender,
  type CustomPromptArgumentDef,
  type CustomPromptView,
} from "./ops/prompts.js";
import {
  mcpAppList,
  mcpAppRegister,
  mcpAppUpdate,
  mcpAppDelete,
  mcpAppFetchUi,
  mcpAppInvokeOp,
  buildMcpAppCsp,
  type McpAppCspPolicy,
  type McpAppExtensionView,
} from "./ops/mcp-apps.js";
import {
  appearanceGet,
  appearanceUpdate,
  ALLOWED_APPEARANCE_TOKENS,
  validateAppearanceTokens,
  validateAppearanceKeybindings,
} from "./ops/appearance.js";

export * from "./types.js";
export * from "@syno/blocks";
export {
  assertAccess,
  assertTags,
  assertExpectedRevision,
  effectiveNodeTagsSql,
  TagsSchema,
  TagMatchSchema,
  ExternalRefSchema,
  subjectAllowsTagsSql,
  spaceItemAclSql,
  tagsMatchSql,
  normalizeTags,
  SensitivitySchema,
  RevisionSchema,
  assertDelegatedAccess,
  accessSubjects,
  allSubjectsViewNodeSql,
  subjectParams,
  visibleProposalTargetsSql,
  effectiveAccessSatisfies,
  hasWorkspaceRelation,
  resolveNodeAccessSummary,
  syncEffectiveAccessForPrincipal,
  syncEffectiveAccessForWorkspace,
  subjectOf,
  relationImplies,
  expandSatisfiedRelations,
  pickPrimaryRelation,
  resolveTargetChain,
  nodeAclExistsSql,
  nodeViewerAclExistsSql,
  spaceViewerAclExistsSql,
  visibleSpaceSql,
  nodeEditorAclExistsSql,
  ALL_RELATIONS,
  type ChainNodeMeta,
  type NodeAccessSummary,
} from "./policy.js";
export {
  computeInheritanceAccess,
  computeManageableRelations,
  evaluateActionMatrix,
  type GrantTuple,
  type MatrixPrincipal,
  type MatrixResource,
  type MatrixCellSummary,
  type InheritanceStep,
  type ActionCapability,
  type ActionDecision,
} from "./access-matrix.js";
export { recordChange, scrubDeletedResourceArtifacts } from "./audit.js";
export * from "./domain-events.js";
export * from "./deletion-ledger.js";
export {
  MemoryUpsertSchema, MemoryListSchema, MemoryReviewSchema, MemoryInvalidateSchema, MemoryDeleteSchema,
  assertMemoryMutationAccess, canReadDeletedMemory, memoryView, readVisibleMemory, sourceRefsAreLive,
} from "./ops/memories.js";
export { queryBacklinks } from "./links.js";
export { readFileBytes, filesDir } from "./ops/files.js";
export {
  createProposal,
  approveProposal,
  rejectProposal,
  listProposals,
  type ApproveProposalOptions,
  type ApproveProposalResult,
  type RejectProposalOptions,
  type RejectProposalResult,
} from "./proposal.js";
export {
  planProposalExecution,
  narrowPatchBlocksPayload,
  narrowRecordUpdatePayload,
  narrowUpdateSchemaFields,
  type ProposalSelection,
} from "./proposal-partial.js";
export {
  captureProposalBaseSnapshots,
  computeBlockHashes,
  detectPatchBlocksConflicts,
  evaluateProposalChangesStaleness,
  hashCanonicalBlock,
  mergeSetBlocksThreeWay,
  normalizeBaseSnapshots,
  type ProposalStaleConflict,
  type SetBlocksThreeWayResult,
} from "./proposal-stale.js";
export type { InlineBlockSuggestion, ChangeDescription, ChangeEffect, SelectableItem } from "./proposal-describe.js";
export {
  requiresProposal,
  shouldPromote,
  loadEffectiveTrustLevel,
  loadSpaceTrustStats,
  loadTrustStats,
  resolveTargetSpaceId,
  resolveProposalSpaceIds,
  AUTO_EXECUTE_THRESHOLD,
  PROMOTE_MIN_APPROVALS,
  PROMOTE_MAX_REJECTIONS,
  AUTO_DEMOTE_CONSECUTIVE_REJECTIONS,
  CIRCUIT_BREAKER_CONSECUTIVE_REJECTIONS,
  CIRCUIT_BREAKER_FREEZE_MINUTES,
  type EffectiveSpaceTrust,
  type TrustStats,
} from "./trust.js";
export {
  computeRisk,
  assessOpRisk,
  HIGH_BACKLINK_THRESHOLD,
  BLAST_REMOVED_BLOCKS_THRESHOLD,
  BLAST_MUTATED_BLOCKS_THRESHOLD,
  BLAST_TOTAL_BLOCKS_THRESHOLD,
  BLAST_SUBTREE_MOVE_THRESHOLD,
  BLAST_SCHEMA_RECORDS_THRESHOLD,
  type RiskSignals,
  type RiskAssessment,
} from "./risk.js";
export {
  sweepExpiredNodes,
  type InboxCounts,
  type MentionInboxItem,
  type StaleNodeInboxItem,
  type FailedTaskInboxItem,
};
export {
  parseWebhookFilterDsl,
  compileWebhookFilter,
  matchesWebhookFilter,
  describeWebhookFilter,
  type WebhookFilterAst,
  type OutboxEventCandidate,
} from "./webhook-filter.js";
export {
  processOutboxBatch,
  dispatchDelivery,
  signWebhookPayload,
  generateWebhookSecret,
  maskWebhookSecret,
  isPrivateOrReservedIp,
  validateWebhookTargetUrl,
  type ClaimedOutboxEvent,
  type ProcessOutboxOptions,
} from "./webhook-dispatch.js";

export { tokenizeQuery, type SearchMode, type SearchEngine } from "./ops/search.js";
export {
  RRF_K,
  loadEmbeddingConfig,
  createEmbeddingProvider,
  computeRrfScore,
  formatPgVectorLiteral,
  type EmbeddingProviderKind,
  type EmbeddingConfig,
} from "./embeddings.js";
export {
  hasNodeEmbeddingsTable,
  hasPgVectorColumn,
  buildNodeEmbeddingText,
  computeEmbeddingContentHash,
  syncPendingNodeEmbeddings,
  type SyncEmbeddingsResult,
} from "./embedding-indexer.js";
export {
  FIELD_TYPES,
  SYSTEM_FIELD_TYPES,
  STATUS_GROUPS,
  ROLLUP_FNS,
  FILTER_OPS,
  RELATIVE_DATE_TOKENS,
  VIEW_LAYOUTS,
  DEFAULT_STATUS_OPTIONS,
  OptionItemSchema,
  RelationOptionsSchema,
  FieldSchema,
  FieldInputSchema,
  CollectionSchemaSchema,
  RecordTemplateSchema,
  FilterSchema,
  FilterGroupSchema,
  SavedViewSpecSchema,
  isSystemFieldType,
  isReadOnlyFieldType,
  getOptionLabel,
  getOptionLabels,
  normalizeOptionItem,
  isDateFieldValue,
  extractDateStart,
  formatDateFieldValue,
  normalizeFieldValue,
  normalizeRecordProps,
  resolveRelativeDateRange,
  matchesFilter,
  matchesFilterGroup,
  compareValues,
  populateSystemFields,
  evalFormula,
  evalFormulaWithDiagnostics,
  evaluateFormulaFields,
  computeRollupValue,
  convertFieldValue,
  sameFieldValueShape,
  hasOptionStyleDiff,
  extractRelationIds,
  type FieldType,
  type SystemFieldType,
  type StatusGroup,
  type OptionItem,
  type RelationOptions,
  type NormalizedOptionItem,
  type CollectionField,
  type FieldInput,
  type DateFieldValue,
  type RecordTemplate,
  type Filter,
  type FilterGroup,
  type RelativeDateToken,
  type ViewLayout,
  type SavedViewSpec,
  type FormulaEvalResult,
  type RollupFn,
  type RecordView,
} from "./ops/collections.js";
export {
  normalizeAgentQuota,
  enforceAgentQuota,
  type AgentQuota,
} from "./ops/agents.js";
export type { NodeMetaView } from "./ops/nodes.js";
export type { SpaceView } from "./ops/spaces.js";
export { taskVisibilitySql } from "./ops/tasks.js";
export {
  MAX_A2A_DELEGATION_DEPTH,
  type AgentTaskStatus,
  type AgentTaskView,
  type DispatchTaskResult,
  type SpaceGuidelineView,
  type ProposalReviewView,
  type AuditAnchorView,
  computeThreeWayUndoDoc,
  mergeUndoThreeWay,
};
export {
  loadEffectiveBlockRestrictions,
  loadBulkDenyReadByNode,
  redactBlockTree,
  expandWithDescendants,
  expandedHiddenSet,
  summarizeTreeBlocks,
  type BlockAclEffect,
} from "./block-acl.js";
export type {
  BlockExceptionView,
  DirectNodeGrantItem,
  InheritedNodeGrantItem,
  NodePermissionsView,
};
export {
  mintShareToken,
  hashSharePassword,
  verifySharePassword,
  signShareUnlockToken,
  verifyShareUnlockToken,
} from "./share-crypto.js";
export {
  captureNodeRevision,
  ensureBaselineRevisionBeforeEdit,
  type CommentView,
  type RevisionReason,
  type RevisionSummaryView,
  type RevisionDetailView,
  type CaptureRevisionParams,
};
export type {
  ShareLinkRow,
  ShareLinkView,
  ShareCommentView,
  ShareOverviewResult,
};
export {
  evaluateAutomationsForOutboxEvent,
  renderTemplateVariables,
  buildMcpAppCsp,
  ALLOWED_APPEARANCE_TOKENS,
  validateAppearanceTokens,
  validateAppearanceKeybindings,
};
export type {
  AutomationTriggerType,
  AutomationActionType,
  AutomationRuleView,
  AutomationRunView,
  OutboxAutomationEvent,
  AutomationRegistryExecutor,
  TemplateVariableDef,
  WorkspaceTemplateView,
  CustomPromptArgumentDef,
  CustomPromptView,
  McpAppCspPolicy,
  McpAppExtensionView,
};

/** 需要审批时展示给审批人的理由字段 */
const RATIONALE = z
  .string()
  .max(2000)
  .optional()
  .describe("为什么做这次操作；需要审批时会原样展示给审批人");

/**
 * Agent 可调用的写操作（baseRisk >= 1）在命中高敏感度、大影响面或不可逆条件时都可能转成提案。
 * 审批人要看到「为什么」，所以统一补上可选的 rationale——否则 zod 会把 Agent 写的理由当未知字段剥掉。
 * 已自带 rationale 的操作（setBlocks/patchBlocks）保持原样。
 */
function withRationale(op: AnyOp): AnyOp {
  if (op.baseRisk < 1 || op.humanOnly) return op;
  if (!(op.input instanceof z.ZodObject) || "rationale" in op.input.shape) return op;
  return {
    ...op,
    input: op.input.extend({ rationale: RATIONALE }),
    description: `${op.description}可带 rationale 说明理由，需要审批时会展示给审批人。`,
  } as AnyOp;
}

export type { JournalConfigView } from "./ops/journal.js";

/** 注册表：所有操作的唯一目录。新增操作只能加到这里。 */
const ALL: AnyOp[] = [
  journalGetConfig,
  journalUpdateConfig,
  journalInitJournalDb,
  journalInitTaskBoard,
  journalGetOrCreate,
  journalListRange,
  journalMigrateLegacy,
  principalWhoami,
  principalList,
  principalInvite,
  principalSetStatus,
  spaceList,
  spaceCreate,
  spaceUpdate,
  spaceArchive,
  spaceRestore,
  spaceDelete,
  workspaceGet,
  workspaceUpdate,
  workspaceGetAutomationPolicy,
  workspaceSetAutomationPolicy,
  workspaceSetAgentsFrozen,
  workspaceGetAgentsFrozen,
  spaceAddGuideline,
  spaceListGuidelines,
  spaceDeleteGuideline,
  nodeCreate,
  nodeGet,
  nodeGetBatch,
  nodeList,
  nodeSetBlocks,
  nodePatchBlocks,
  nodeUpdateTitle,
  nodeUpdateProps,
  nodeUpdateDocument,
  nodeDuplicate,
  nodeMove,
  nodeBacklinks,
  nodeEdges,
  blockSearch,
  nodeDelete,
  nodeListTrash,
  nodeRestore,
  nodePurge,
  nodeEmptyTrash,
  nodeSetReviewState,
  collectionQuery,
  collectionUpdateSchema,
  collectionSaveViews,
  collectionSaveTemplate,
  collectionDeleteTemplate,
  recordCreate,
  recordUpdate,
  search,
  memoryUpsert,
  memoryList,
  memoryGet,
  memoryReview,
  memoryInvalidate,
  memoryDelete,
  memoryPromoteToNode,
  tagList,
  tagRename,
  tagSetColor,
  contextPack,
  changeList,
  changeVerify,
  changeUndo,
  changeCreateAnchor,
  changeListAnchors,
  grantList,
  grantMatrix,
  grantExplain,
  grantCreate,
  grantRevoke,
  nodePermissions,
  blockAclUpsert,
  blockAclRemove,
  proposalCreate,
  proposalList,
  proposalApprove,
  proposalReject,
  proposalAnnotateReview,
  proposalListReviews,
  fileUpload,
  fileGet,
  fileDelete,
  // M2-A & Phase 2: Agent 主体 + 受限 A2A 任务 + 会话
  agentCreate,
  agentUpdate,
  agentResetTrust,
  agentTrustStatus,
  agentDispatchTask,
  agentListTasks,
  agentUpdateTask,
  sessionCreate,
  sessionClose,
  sessionFail,
  sessionUndo,
  sessionList,
  // M3: 收件箱四类（待批提案、提及、过期知识、失败任务）
  inboxSummary,
  inboxList,
  inboxMarkMentionRead,
  inboxAckFailedTask,
  inboxRetryFailedSession,
  inboxReverifyStale,
  // M3: 事件订阅（outbox → webhook + 过滤 DSL）
  webhookList,
  webhookCreate,
  webhookUpdate,
  webhookDelete,
  webhookDeliveries,
  webhookPreviewFilter,
  webhookTest,
  webhookFlushOutbox,
  // M5: 公开分享链接与访客评论
  shareList,
  shareCreate,
  shareUpdate,
  shareRevoke,
  shareCommentsList,
  shareCommentModerate,
  // N6-A: 评论线程 + 页面历史版本
  commentList,
  commentCreate,
  commentResolve,
  commentDelete,
  nodeListRevisions,
  nodeGetRevision,
  nodeCreateRevision,
  nodeRestoreRevision,
  // Phase 3: 跨空间结构化查询 & 图谱、声明式自动化、页面模板、Prompt 库、MCP Apps SEP-1865、外观偏好
  nodeQuery,
  nodeGraph,
  automationList,
  automationCreate,
  automationUpdate,
  automationDelete,
  automationRun,
  automationListRuns,
  templateList,
  templateCreate,
  templateUpdate,
  templateDelete,
  templateInstantiate,
  promptList,
  promptCreate,
  promptUpdate,
  promptDelete,
  promptRender,
  mcpAppList,
  mcpAppRegister,
  mcpAppUpdate,
  mcpAppDelete,
  mcpAppFetchUi,
  mcpAppInvokeOp,
  appearanceGet,
  appearanceUpdate,
];

// Serialize owner suspensions with workspace grant changes before either checks remaining owners.
async function lockWorkspaceOwnerChanges(c: PoolClient, opName: string, target: Target, workspaceId: string) {
  if (target.type === "workspace" && target.id === workspaceId &&
      (opName === "principal.setStatus" || opName === "grant.create" || opName === "grant.revoke")) {
    await lockWorkspaceSetting(c, workspaceId, "workspace_owner_changes", true);
  }
}

async function assertWorkspaceAcceptsAgentWrites(c: PoolClient, ctx: OpContext): Promise<void> {
  if (ctx.principal.kind !== "agent") return;
  await lockWorkspaceSetting(c, ctx.principal.workspace_id, "agents_frozen");
  const res = await c.query<{ agents_frozen: boolean }>(
    "select agents_frozen from workspaces where id = $1",
    [ctx.principal.workspace_id],
  );
  if (res.rows[0]?.agents_frozen) {
    throw new AppError("forbidden", "工作区已启用 Agent 全局急停冻结，暂不允许写入");
  }
}

/** baseRisk === 0 但会执行写库或状态变更的操作，必须走完整 tx() 事务 */
const MUTATING_ZERO_RISK_OPS = new Set([
  "inbox.markMentionRead",
  "inbox.ackFailedTask",
  "session.create",
  "session.close",
  "session.fail",
  "webhook.flushOutbox",
]);

const READ_ONLY_OPS = new Set(ALL.filter((op) => op.baseRisk === 0 && !MUTATING_ZERO_RISK_OPS.has(op.name)));

/** The transaction wrapper must resolve only after commit for write operations. */
export type OperationTransaction = (run: (client: PoolClient) => Promise<unknown>) => Promise<unknown>;

export class OperationRegistry {
  private readonly byName = new Map<string, AnyOp>();
  private readonly middlewares: OpMiddleware[] = [];
  private cachedMcpNameMap: Map<string, string> | null = null;
  private cachedMcpTools: unknown[] | null = null;

  constructor(ops: AnyOp[] = ALL) {
    for (const raw of ops) {
      const op = withRationale({ ...raw, readOnly: raw.baseRisk === 0 && (raw.readOnly ?? READ_ONLY_OPS.has(raw)) });
      const name = (op as { name: string }).name;
      if (this.byName.has(name)) throw new Error(`重复的操作名: ${name}`);
      this.byName.set(name, op);
    }
  }

  /** 运行期动态注册（或替换）一个操作，并失效 MCP 工具映射缓存 */
  register(raw: AnyOp): void {
    const op = withRationale(raw);
    const name = (op as { name: string }).name;
    if (!name || !name.trim()) {
      throw new Error("操作名不能为空");
    }
    this.byName.set(name, op);
    this.cachedMcpNameMap = null;
    this.cachedMcpTools = null;
  }

  /** 运行期注销已注册的操作，并失效 MCP 工具映射缓存 */
  unregister(name: string): boolean {
    const removed = this.byName.delete(name);
    if (removed) {
      this.cachedMcpNameMap = null;
      this.cachedMcpTools = null;
    }
    return removed;
  }

  /** 注册运行期拦截中间件，返回用于移除该中间件的清理函数 */
  use(middleware: OpMiddleware): () => void {
    this.middlewares.push(middleware);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const idx = this.middlewares.indexOf(middleware);
      if (idx >= 0) this.middlewares.splice(idx, 1);
    };
  }

  list(): AnyOp[] {
    return [...this.byName.values()];
  }

  get(name: string): AnyOp {
    const op = this.byName.get(name);
    if (!op) throw new AppError("not_found", `未知操作: ${name}`);
    return op;
  }

  /**
   * 执行一次操作。这是所有入口（REST / MCP / 未来的 UI、自动化）的唯一通道：
   * 校验输入 → 中间件链 → 解析目标 → 判定权限 → 风险分级 → 事务内执行 → 校验是否留痕。
   *
   * Agent 的 L3 一律、L2 在 trust_level 未达阈值时：生成提案而不执行（见 trust.ts）
   */
  async execute(name: string, rawInput: unknown, ctx: OpContext, transaction?: OperationTransaction): Promise<unknown> {
    if (ctx.signal?.aborted) {
      throw new AppError("cancelled", "操作已取消");
    }
    const op = this.get(name);
    const parsed = op.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new AppError("bad_request", "输入校验失败", parsed.error.issues);
    }
    const input = parsed.data as never;

    const runCore = async (): Promise<unknown> => {
    const target = op.target(input, ctx);

    // 注入 rawOp runner：供 approveProposal 在已开启的事务内重放存储的 payload，
    // 绕过外层 tx() 包装和 needsApproval 分流，直接调用 op.execute。
    const registry = this;
    ctx.resolveOp = (nameOrMcp) => {
      const direct = registry.byName.get(nameOrMcp);
      if (direct) return direct;
      const mapped = registry.mcpNameMap().get(nameOrMcp);
      return mapped ? registry.byName.get(mapped) : undefined;
    };
    ctx.runOp = async (opName, rawOpInput, opCtx, c) => {
      const innerOp = registry.get(opName);
      if (innerOp.humanOnly && opCtx.principal.kind !== "human") {
        throw new AppError("forbidden", `${innerOp.title}只能由人类操作`);
      }
      const innerParsed = innerOp.input.safeParse(rawOpInput ?? {});
      if (!innerParsed.success) {
        throw new AppError("bad_request", `重放操作 ${opName} 输入校验失败`, innerParsed.error.issues);
      }
      const innerInput = innerParsed.data as never;
      const innerTarget = innerOp.target(innerInput, opCtx);
      await lockWorkspaceOwnerChanges(c, opName, innerTarget, opCtx.principal.workspace_id);
      // 按重放身份（提案作者 + 可选触发者 act_by）重新判定权限交集：Agent 或触发者在提案期间可能被暂停或收回授权
      await assertDelegatedAccess(
        c,
        opCtx.principal,
        opCtx.actByPrincipal,
        innerOp.relation,
        innerTarget,
        opCtx.pool,
      );
      if (innerOp.baseRisk !== 0 || !innerOp.readOnly) await assertWorkspaceAcceptsAgentWrites(c, opCtx);
      const innerAssessment = await assessOpRisk(c, innerOp, innerInput, opCtx);
      opCtx.effectiveRisk = innerAssessment.risk;
      opCtx.audit.audited = false;
      try {
        const out = await innerOp.execute(innerInput, opCtx, c);
        if (innerOp.baseRisk >= 1 && !opCtx.audit.audited && (innerOp.requiresAudit?.(out) ?? true)) {
          throw new AppError("internal", `重放操作 ${opName} 未写入审计记录`);
        }
        return out;
      } finally {
        opCtx.effectiveRisk = undefined;
      }
    };

    if (op.humanOnly && ctx.principal.kind !== "human") {
      throw new AppError("forbidden", `${op.title}只能由人类操作`);
    }

    ctx.externalDocUpdates = [];
    ctx.externalMetaUpdates = [];
    ctx.externalProposalUpdates = [];
    let turnedIntoProposal = false;

    const isPureReadOp = op.baseRisk === 0 && op.readOnly === true;
    const readTransaction = transaction ?? ((run) => withReadClient(ctx.pool, ctx.principal.workspace_id, run));
    const writeTransaction = transaction ?? ((run) => withWorkspaceClient(ctx.pool, ctx.principal.workspace_id, run));
    let result = isPureReadOp
      ? await readTransaction(async (c) => {
          try {
            await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, op.relation, target, ctx.pool);
            ctx.effectiveRisk = 0;
            ctx.audit.audited = false;
            const out = await op.execute(input, ctx, c);
            if (ctx.signal?.aborted) {
              throw new AppError("cancelled", "操作已取消");
            }
            if (op.afterCommit) {
              return out;
            }
            const verified = op.output.safeParse(out);
            if (!verified.success) {
              throw new AppError("internal", `操作 ${name} 输出不符合契约`, verified.error.issues);
            }
            return verified.data;
          } finally {
            ctx.effectiveRisk = undefined;
          }
        })
      : await writeTransaction(async (c) => {
      try {
        await lockWorkspaceOwnerChanges(c, name, target, ctx.principal.workspace_id);
        await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, op.relation, target, ctx.pool);
        await assertWorkspaceAcceptsAgentWrites(c, ctx);

        if (
          ctx.principal.kind === "agent" &&
          op.baseRisk >= 1 &&
          op.name !== "session.close" &&
          op.name !== "session.fail"
        ) {
          await enforceAgentQuota(c, ctx.principal);
        }

        const { expectedRevision } = input as { expectedRevision?: number };
        if (target.type === "node" && expectedRevision !== undefined && op.name !== "record.update") {
          const result = await c.query<{ revision: string }>(
            `select revision from nodes where id = $1 ${target.includeDeleted ? "" : "and deleted_at is null"} for update`, [target.id]);
          if (!result.rows[0]) throw new AppError("not_found", "Node does not exist");
          assertExpectedRevision(result.rows[0], expectedRevision);
        }
        const assessment = await assessOpRisk(c, op, input, ctx);
        ctx.effectiveRisk = assessment.risk;

        // Phase 2 空间级信任阶梯 + 异常熔断器检查
        let principalForTrust = ctx.principal;
        if (ctx.principal.kind !== "human" && op.baseRisk >= 1) {
          const targetSpaceId = await resolveTargetSpaceId(
            c,
            ctx.principal.workspace_id,
            target,
            input,
          );
          const effectiveTrust = await loadEffectiveTrustLevel(
            c,
            ctx.principal,
            targetSpaceId,
            { enforceCircuitBreaker: true },
          );
          principalForTrust = {
            ...ctx.principal,
            trust_level: effectiveTrust.trustLevel,
          };
        }

        const needsApproval = requiresProposal(principalForTrust, assessment.risk);

        if (needsApproval) {
          ctx.audit.audited = false;
          const existing = await op.readBeforeProposal?.(input, ctx, c);
          if (existing !== undefined) {
            if (ctx.signal?.aborted) throw new AppError("cancelled", "操作已取消");
            const verified = op.output.safeParse(existing);
            if (!verified.success) throw new AppError("internal", `操作 ${name} 输出不符合契约`, verified.error.issues);
            return verified.data;
          }
          if (op.name === "record.update" && target.type === "node" && expectedRevision !== undefined) {
            await lockRecordAndCollection(c, ctx.principal.workspace_id, target.id);
            const result = await c.query<{ revision: string }>(
              "select revision from nodes where id = $1 and deleted_at is null", [target.id]);
            if (!result.rows[0]) throw new AppError("not_found", "Node does not exist");
            assertExpectedRevision(result.rows[0], expectedRevision);
          }
          turnedIntoProposal = true;
          const { createProposal } = await import("./proposal.js");
          const { recordChange } = await import("./audit.js");

          const { payload: proposalInput, nodeId: targetNodeId } = proposalWrite(input as Record<string, unknown>, target, assessment);

          const change = await recordChange(c, ctx, {
            op: op.name,
            nodeId: targetNodeId,
            riskClass: assessment.risk,
            payload: proposalInput,
            inverse: null,
            status: "pending_approval",
          });

          const proposalId = await createProposal(
            c,
            ctx,
            [{ id: change.id, op: op.name, payload: proposalInput, nodeId: change.node_id }],
            await proposalTitle(op, proposalInput, c),
            (input as { rationale?: string }).rationale ?? null,
            assessment.risk,
            assessment.baseRisk,
            assessment.reasons,
          );

          ctx.audit.audited = true;
          if (targetNodeId) {
            (ctx.externalProposalUpdates ??= []).push(targetNodeId);
          }

          return {
            proposal: {
              id: proposalId,
              status: "pending_approval",
              riskClass: assessment.risk,
              baseRisk: assessment.baseRisk,
              riskReasons: assessment.reasons,
              message:
                "操作需要人工审批，尚未执行。可调用 proposal.list（mine: true）查看审批结果；" +
                "若被驳回，rejectReason 字段给出理由，可据此修改后重新提交。",
            },
          };
        }

        ctx.audit.audited = false;
        const out = await op.execute(input, ctx, c);

        if (op.baseRisk >= 1 && !ctx.audit.audited && (op.requiresAudit?.(out) ?? true)) {
          throw new AppError("internal", `操作 ${name} 未写入审计记录`);
        }
        if (ctx.signal?.aborted) {
          throw new AppError("cancelled", "操作已取消");
        }
        if (op.afterCommit) {
          return out;
        }
        const verified = op.output.safeParse(out);
        if (!verified.success) {
          throw new AppError("internal", `操作 ${name} 输出不符合契约`, verified.error.issues);
        }
        return verified.data;
      } finally {
        ctx.effectiveRisk = undefined;
      }
    });

    const pendingDocSync = ctx.externalDocUpdates ?? [];
    ctx.externalDocUpdates = undefined;
    if (ctx.onExternalDocChange && pendingDocSync.length > 0) {
      for (const item of pendingDocSync) {
        try {
          await ctx.onExternalDocChange(item.workspaceId, item.nodeId, item.doc, item.editorId, {
            editorKind: item.editorKind,
            editorName: item.editorName,
            changeId: item.changeId,
            sessionId: item.sessionId,
            touchedBlocks: item.touchedBlocks,
            rationale: item.rationale,
          });
        } catch (err) {
          console.error("[ops] onExternalDocChange failed:", err);
        }
      }
    }

    const pendingMetaSync = ctx.externalMetaUpdates ?? [];
    ctx.externalMetaUpdates = undefined;
    if (ctx.onExternalMetaChange && pendingMetaSync.length > 0) {
      for (const item of pendingMetaSync) {
        try {
          await ctx.onExternalMetaChange(item.nodeId, item.editorId);
        } catch (err) {
          console.error("[ops] onExternalMetaChange failed:", err);
        }
      }
    }

    const pendingProposalSync = ctx.externalProposalUpdates ?? [];
    ctx.externalProposalUpdates = undefined;
    if (ctx.onExternalProposalChange && pendingProposalSync.length > 0) {
      for (const nodeId of new Set(pendingProposalSync)) {
        try {
          await ctx.onExternalProposalChange(nodeId);
        } catch (err) {
          console.error("[ops] onExternalProposalChange failed:", err);
        }
      }
    }

    if (!turnedIntoProposal && op.afterCommit) {
      const postOut = await op.afterCommit(input, result as never, ctx);
      const verified = op.output.safeParse(postOut);
      if (!verified.success) {
        throw new AppError("internal", `操作 ${name} 事务后输出不符合契约`, verified.error.issues);
      }
      result = verified.data;
    }

    return result;
    };

    if (this.middlewares.length === 0) {
      return runCore();
    }

    const chain = [...this.middlewares];
    let lastIndex = -1;
    const invokeAt = async (index: number): Promise<unknown> => {
      if (index <= lastIndex) {
        throw new AppError("internal", "操作中间件重复调用 next()");
      }
      lastIndex = index;
      if (index < chain.length) {
        const mw = chain[index]!;
        return mw(op, input, ctx, () => invokeAt(index + 1));
      }
      return runCore();
    };
    return invokeAt(0);
  }

  /* ---------------- 契约导出：MCP 与 OpenAPI 共用 ---------------- */

  /** MCP 工具名 → 操作名。仅包含 mcp: true 的操作，避免 humanOnly 操作被经由 /mcp 绕过调用。 */
  mcpNameMap(): Map<string, string> {
    if (!this.cachedMcpNameMap) {
      this.cachedMcpNameMap = new Map(
        this.list()
          .filter((op) => (op as { mcp: boolean }).mcp)
          .map((op) => [mcpToolName(op.name), op.name]),
      );
    }
    return new Map(this.cachedMcpNameMap);
  }

  toMcpTools(): unknown[] {
    if (!this.cachedMcpTools) {
      this.cachedMcpTools = this.list()
        .filter((op) => (op as { mcp: boolean }).mcp)
        .map((op) => ({
          name: mcpToolName(op.name),
          title: op.title,
          description: op.description,
          inputSchema: z.toJSONSchema(op.input, { io: "input", target: "draft-7" }),
          annotations: {
            readOnlyHint: op.baseRisk === 0,
            destructiveHint: op.baseRisk >= 2,
            idempotentHint: false,
            openWorldHint: false,
          },
        }));
    }
    return [...this.cachedMcpTools];
  }

  toOpenApi(baseUrl: string): Record<string, unknown> {
    const paths: Record<string, unknown> = {};
    for (const op of this.list()) {
      paths[`/api/ops/${op.name}`] = {
        post: {
          operationId: op.name,
          summary: op.title,
          description: op.description,
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": { schema: z.toJSONSchema(op.input, { io: "input", target: "draft-7" }) },
            },
          },
          responses: {
            "200": {
              description: "ok",
              content: {
                "application/json": {
                  schema: z.toJSONSchema(op.output, { target: "draft-7", unrepresentable: "any" }),
                },
              },
            },
            "400": { description: "输入校验失败" },
            "403": { description: "权限不足" },
          },
        },
      };
    }
    return {
      openapi: "3.1.0",
      info: {
        title: "同知 Syno API",
        version: "0.1.0",
        description: "人机协作知识平台。所有写操作都经过同一个操作层并写入审计。",
      },
      servers: [{ url: baseUrl }],
      components: {
        securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } },
      },
      paths,
    };
  }
}

/** MCP 工具名只允许 [A-Za-z0-9_-]，点号换成下划线 */
export function mcpToolName(opName: string): string {
  return opName.replace(/\./g, "_");
}

/** 供 bootstrap 等脚本使用：直接建一个 owner 级主体上下文 */
export function ownerContext(
  pool: OpContext["pool"],
  principal: OpContext["principal"],
  client: PoolClient | null = null,
): OpContext {
  void client;
  return {
    principal,
    credentialId: null,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
}

export { RELATION_RANK };
export type { Relation, TrashNodeView };
export { verifyAuditChain, type AuditChainVerification } from "./audit.js";
