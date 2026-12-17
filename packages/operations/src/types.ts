import type { z } from "zod";
import type { Pool, PoolClient } from "pg";
import type { PrincipalRow } from "@syno/db";

/**
 * Re-execute an op inside an already-open PoolClient, bypassing the outer tx()
 * wrapper and the needsApproval gate. Used by approveProposal to apply stored payloads.
 */
export type RawOpRunner = (
  name: string,
  input: unknown,
  ctx: OpContext,
  c: PoolClient,
) => Promise<unknown>;

/** 风险等级：0 只读，1 可逆低风险，2 需审阅，3 不可逆/高影响 */
export type RiskClass = 0 | 1 | 2 | 3;

/** Zanzibar 关系，数字越大权限越强 */
export const RELATION_RANK = {
  viewer: 1,
  commenter: 2,
  approver: 2,
  editor: 3,
  publisher: 4,
  owner: 5,
} as const;

export type Relation = keyof typeof RELATION_RANK;

export type TargetType = "workspace" | "space" | "node";

export interface Target {
  type: TargetType;
  id: string;
  /** 目标节点允许已软删除（仅供恢复类操作使用） */
  includeDeleted?: boolean;
  /**
   * 允许工作空间内持有任意对象（workspace / space / node）有效授权的主体进入；
   * 仅用于操作内部已逐行执行 ACL 过滤或仅读写主体自身数据的跨空间操作（如收件箱）。
   */
  anyScope?: boolean;
  useResultingTags?: boolean;
}

/**
 * 审计标记。写操作如果不产生 change 记录，注册表会直接报错——
 * 这是把「所有变更可追踪」变成编译期/运行期约束，而不是团队约定。
 */
export interface AuditTracker {
  audited: boolean;
}

export interface ExternalDocUpdateMeta {
  editorKind?: "human" | "agent" | "service";
  editorName?: string;
  changeId?: string;
  sessionId?: string | null;
  touchedBlocks?: number;
  rationale?: string | null;
}

export interface EmbeddingProviderLike {
  readonly model: string;
  embed(texts: string[], opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<number[][]>;
}

export interface OpContext {
  correlationId?: string;
  requestId?: string;
  deferDocumentEvents?: boolean;
  principal: PrincipalRow;
  credentialId: string | null;
  sessionId: string | null;
  pool: Pool;
  traceId: string;
  audit: AuditTracker;
  /** 可选向量生成提供器（Phase C 混合语义检索） */
  embeddingProvider?: EmbeddingProviderLike | null;
  /** 可选请求取消信号（用于 MCP notifications/cancelled 或客户端断连中断） */
  signal?: AbortSignal;
  /** Document-only scoped pagination for the V1 HTTP contract. */
  documentSearch?: { limit: number; offset: number };
  /** 可选长任务进度回调（用于 MCP notifications/progress 与 Agent 在线步骤流） */
  reportProgress?: (progress: number, total?: number, message?: string) => void;
  /**
   * 在已开启的事务 PoolClient 内直接执行一个 op（不再套 tx/needsApproval）。
   * 由 OperationRegistry.execute 在进入 tx 前注入，供 approveProposal 重放变更使用。
   */
  runOp?: RawOpRunner;
  /**
   * 按标准操作名（如 node.patchBlocks）或 MCP 工具名（如 node_patchBlocks）解析已注册操作。
   * 由 OperationRegistry.execute 注入，供 proposal.create 校验打包的子操作使用。
   */
  resolveOp?: (nameOrMcpName: string) => AnyOp | undefined;
  /**
   * 当前执行归属的提案。approveProposal 重放时设置，
   * recordChange 据此把产生的变更记录关联到提案（changes.proposal_id）。
   */
  proposalId?: string | null;
  /**
   * 经风险分级引擎动态计算出的本次有效风险等级（max(baseRisk, sensitivity, blastRadius, reversibility)）。
   * recordChange 用 max(input.riskClass, ctx.effectiveRisk) 写入审计链，确保抬升后的等级落入审计。
   */
  effectiveRisk?: RiskClass;
  /** 标记来自 Yjs 协作落库管线的写入，避免反向覆盖在线 Y.Doc */
  fromCollab?: boolean;
  /** 事务内收集的非协作渠道正文变更，在事务提交后同步至协作层 */
  externalDocUpdates?: Array<{
    workspaceId: string;
    nodeId: string;
    doc: unknown;
    editorId: string;
    editorKind?: "human" | "agent" | "service";
    editorName?: string;
    changeId?: string;
    sessionId?: string | null;
    touchedBlocks?: number;
    rationale?: string | null;
  }>;
  /** 由服务端注入：在事务提交后将外部正文变更合并回在线协作房间与 node_collab */
  onExternalDocChange?: (
    workspaceId: string,
    nodeId: string,
    doc: unknown,
    editorId: string,
    meta?: ExternalDocUpdateMeta,
  ) => void | Promise<void>;
  /** 事务内收集的非协作渠道元信息变更（标题/属性），在事务提交后通知在线协作客户端刷新 */
  externalMetaUpdates?: Array<{
    nodeId: string;
    editorId: string;
  }>;
  /** 由服务端注入：在事务提交后向在线协作房间广播标题/属性更新通知 */
  onExternalMetaChange?: (nodeId: string, editorId: string) => void | Promise<void>;
  /** 事务内收集的提案变更（新建/批准/驳回），提交后通知相关协作房间刷新行内建议 */
  externalProposalUpdates?: string[];
  /** 由服务端注入：在事务提交后向在线协作房间广播提案状态变化 */
  onExternalProposalChange?: (nodeId: string) => void | Promise<void>;
  /**
   * Phase 2 D11：双主体委托（RFC 8693 act_by）。
   * 当人类触发共享 Agent 时填入触发人主体，权限判定强制取 Invoker ∩ Agent 交集，审计链记录 act_by。
   */
  actByPrincipal?: PrincipalRow | null;
  /** Phase 2 D13：受限 A2A 子委托链路（如 [{ principalId, taskId, depth }]） */
  delegationChain?: Array<{ principalId: string; taskId?: string; depth: number }>;
  /** 请求来源客户端元信息（用于审计链与凭据最近使用记录） */
  clientMeta?: { ip?: string | null; userAgent?: string | null };
  /** Phase 3 自动化递归深度标记（用于阻止事件触发自动化形成无限循环） */
  automationDepth?: number;
}

/**
 * OperationRegistry 运行期中间件签名：可在操作执行前后拦截、计时、埋点或注入扩展行为。
 */
export type OpMiddleware = (
  op: AnyOp,
  input: unknown,
  ctx: OpContext,
  next: () => Promise<unknown>,
) => Promise<unknown>;

/**
 * 一个操作的完整契约。**这是唯一的契约来源**：
 * REST 的请求体、MCP 的 tool inputSchema、OpenAPI 文档全部从这里生成。
 * 不允许在别处手写第二套参数定义。
 */
export interface OpDef<
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> {
  /** 稳定标识，REST 路径与 MCP 工具名都用它 */
  name: string;
  title: string;
  /** 会原样成为 MCP tool description —— 写给 Agent 看，要说明何时用、何时不用 */
  description: string;
  input: I;
  output: O;
  /** 执行所需的最低关系 */
  relation: Relation;
  /** 从输入解析出本次操作的资源目标，用于授权（可以是 ctx 决定的工作空间） */
  target: (input: z.output<I>, ctx: OpContext) => Target;
  baseRisk: RiskClass;
  reversible: boolean;
  /** 运行时注册的只读操作可显式使用只读事务。 */
  readOnly?: boolean;
  /** 默认所有写操作都须审计。允许根据结果跳过没有写入的分支。 */
  requiresAudit?: (result: z.output<O>) => boolean;
  /** 风险与信任检查通过后，在生成提案前尝试返回已有结果。此回调不得写库。 */
  readBeforeProposal?: (input: z.output<I>, ctx: OpContext, c: PoolClient) => Promise<z.output<O> | undefined>;
  /** 是否暴露为 MCP 工具 */
  mcp: boolean;
  /**
   * 只允许人类/服务主体调用。在提案闸门之前检查——否则 Agent 的调用会先被转成提案，
   * 等人类批准时才失败。用于审批、改 Agent 信任等级这类治理动作。
   */
  humanOnly?: boolean;
  execute: (
    input: z.output<I>,
    ctx: OpContext,
    c: PoolClient,
  ) => Promise<z.output<O>>;
  /**
   * 可选：事务提交后执行的非事务阶段（例如对外 HTTP 投递），
   * 避免在持有数据库事务与审计 advisory lock 期间阻塞网络 I/O。
   */
  afterCommit?: (
    input: z.output<I>,
    txResult: z.output<O>,
    ctx: OpContext,
  ) => Promise<z.output<O>>;
}

export type AnyOp = OpDef<z.ZodType, z.ZodType>;

export function defineOp<I extends z.ZodType, O extends z.ZodType>(
  def: OpDef<I, O>,
): OpDef<I, O> {
  return def;
}
