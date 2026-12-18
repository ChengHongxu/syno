import pg from "pg";

export type Sql = pg.Pool;

function configureJit(databaseUrl: string): pg.PoolConfig {
  if (["on", "true", "1"].includes(process.env.PG_JIT?.trim().toLowerCase() ?? "")) {
    return { connectionString: databaseUrl };
  }

  const url = URL.parse(databaseUrl);
  const urlOptions = url?.searchParams.getAll("options").at(-1);
  const options = urlOptions || process.env.PGOPTIONS || "";
  // PostgreSQL splits startup options on unescaped whitespace.
  const args = urlOptions?.match(/(?:\\[\s\S]|[^\s\\])+/g)?.map((arg) => arg.replace(/\\(.)/gs, "$1")) ?? [];
  if (args.some((arg, i) => /^(?:-c|--)jit=/i.test(arg) ||
      (args[i - 1] === "-c" && /^jit=/i.test(arg)))) {
    return { connectionString: databaseUrl };
  }

  const startupOptions = options ? `${options} -c jit=off` : "-c jit=off";
  // node-postgres gives URL options precedence over pool config options.
  if (url && urlOptions !== undefined) {
    url.searchParams.set("options", startupOptions);
    return { connectionString: url.href };
  }
  return { connectionString: databaseUrl, options: startupOptions };
}

export function createPool(databaseUrl: string): pg.Pool {
  const rawMax = Number(process.env.PG_POOL_MAX);
  const max = Number.isFinite(rawMax) && rawMax > 0 ? Math.trunc(rawMax) : 25;
  const pool = new pg.Pool({
    ...configureJit(databaseUrl),
    max,
    idleTimeoutMillis: 30_000,
  });
  // node-postgres 要求监听 pool error，防止空闲连接被服务端回收/重启时触发未捕获异常
  pool.on("error", () => {});
  return pool;
}

/** 在当前事务内设置 PostgreSQL RLS 工作空间隔离上下文（SET LOCAL，事务结束自动重置） */
export async function setWorkspaceContext(
  c: pg.PoolClient,
  workspaceId: string,
): Promise<void> {
  await c.query("select set_config('app.workspace_id', $1, true), set_config('app.rls_bypass', 'off', true)", [workspaceId]);
}

export async function withReadClient<T>(
  pool: pg.Pool,
  workspaceId: string,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return tx(pool, async (c) => {
    await setWorkspaceContext(c, workspaceId);
    return fn(c);
  }, "begin isolation level repeatable read read only");
}

export async function withWorkspaceClient<T>(
  pool: pg.Pool,
  workspaceId: string,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return tx(pool, async (c) => {
    await setWorkspaceContext(c, workspaceId);
    return fn(c);
  });
}

/** 仅用于认证或显式跨工作空间操作。 */
export async function withSystemClient<T>(
  pool: pg.Pool,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return systemTransaction(pool, fn, "begin");
}

/** 跨工作空间只读查询。 */
export async function withSystemRead<T>(
  pool: pg.Pool,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return systemTransaction(pool, fn, "begin isolation level repeatable read read only");
}

async function systemTransaction<T>(
  pool: pg.Pool,
  fn: (c: pg.PoolClient) => Promise<T>,
  begin: Parameters<typeof tx>[2],
): Promise<T> {
  return tx(pool, async (c) => {
    await c.query("select set_config('app.rls_bypass', 'on', true)");
    return fn(c);
  }, begin);
}

const commitCallbacks = new WeakMap<pg.PoolClient, Array<() => Promise<void>>>();

export function onTransactionCommit(client: pg.PoolClient, callback: () => Promise<void>): void {
  const callbacks = commitCallbacks.get(client);
  if (!callbacks) throw new Error("A managed transaction is required");
  callbacks.push(callback);
}

/** 事务包装。所有写操作都必须走这里——这是「同一个门」的第一层。 */
export async function tx<T>(
  pool: pg.Pool,
  fn: (c: pg.PoolClient) => Promise<T>,
  begin: "begin" | "begin isolation level repeatable read read only" = "begin",
): Promise<T> {
  const client = await pool.connect();
  const callbacks: Array<() => Promise<void>> = [];
  commitCallbacks.set(client, callbacks);
  let discard = false;
  let out: T;
  try {
    await client.query(begin);
    out = await fn(client);
    await client.query("commit");
  } catch (e) {
    await client.query("rollback").catch(() => { discard = true; });
    throw e;
  } finally {
    commitCallbacks.delete(client);
    client.release(discard);
  }
  for (const callback of callbacks) await callback();
  return out;
}

export type Sensitivity = "public" | "normal" | "confidential" | "restricted";

export type PrincipalRow = {
  id: string;
  workspace_id: string;
  kind: "human" | "agent" | "service";
  handle: string;
  display_name: string;
  email: string | null;
  owner_id: string | null;
  agent_kind: string | null;
  trust_level: number;
  /** 信任阶梯统计窗口起点（最近一次降级时间）；null 表示从未降级 */
  trust_reset_at?: Date | null;
  external_ref?: string | null;
  allow_tags?: string[] | null;
  deny_tags?: string[];
  quota: Record<string, unknown>;
  status: "active" | "suspended" | "revoked";
};

export interface UserDailyPrefsRow {
  principal_id: string;
  workspace_id: string;
  journal_space_id: string | null;
  journal_parent_id: string | null;
  journal_collection_id: string | null;
  journal_collection_bound: boolean;
  journal_date_field_id: string | null;
  journal_template_id: string | null;
  journal_tag: string;
  task_collection_id: string | null;
  task_status_field_id: string | null;
  task_due_date_field_id: string | null;
  calendar_show_lunar: boolean;
  calendar_show_week_numbers: boolean;
  updated_at: Date;
}

export type NodeRow = {
  id: string;
  workspace_id: string;
  space_id: string;
  parent_id: string | null;
  type: string;
  title: string;
  props: Record<string, unknown>;
  doc: unknown;
  plain_text?: string | null;
  revision: string;
  tags: string[];
  sensitivity: Sensitivity | null;
  sort_key: string;
  created_by: string;
  updated_by: string;
  review_state: string;
  verified_by?: string | null;
  verified_at?: Date | null;
  review_due_at?: Date | null;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

/** 不含大字段 doc / plain_text 的轻量节点元信息行（供 node.list / node.listTrash 等列表查询复用） */
export type NodeMetaRow = Omit<NodeRow, "doc" | "plain_text">;

export type ChangeRow = {
  seq: string;
  id: string;
  workspace_id: string;
  principal_id: string;
  credential_id: string | null;
  session_id: string | null;
  node_id: string | null;
  memory_id: string | null;
  payload_hash: string | null;
  inverse_hash: string | null;
  content_scrubbed_at: Date | null;
  proposal_id: string | null;
  op: string;
  risk_class: number;
  payload: Record<string, unknown>;
  inverse: Record<string, unknown> | null;
  status: string;
  prev_hash: string | null;
  hash: string;
  act_by?: string | null;
  delegation_chain?: Array<{ principalId: string; taskId?: string; depth: number }> | null;
  ip_addr?: string | null;
  user_agent?: string | null;
  created_at: Date;
};

export type PrincipalEffectiveAccessRow = {
  workspace_id: string;
  principal_id: string;
  object_type: "workspace" | "space" | "node";
  object_id: string;
  relation_rank: number;
  has_commenter: boolean;
  has_approver: boolean;
  updated_at: Date;
};

export type AgentSpaceTrustRow = {
  workspace_id: string;
  principal_id: string;
  space_id: string;
  trust_level: number;
  consecutive_rejections: number;
  frozen_until: Date | null;
  freeze_reason: string | null;
  trust_reset_at: Date | null;
  updated_at: Date;
};

export type AuditAnchorRow = {
  id: string;
  workspace_id: string;
  anchor_seq: string;
  head_hash: string;
  change_count: number;
  external_ref: string | null;
  created_by: string | null;
  created_at: Date;
};

export type AgentTaskRow = {
  id: string;
  workspace_id: string;
  assignee_agent_id: string;
  delegated_by_principal_id: string;
  invoker_human_id: string | null;
  delegation_depth: number;
  parent_task_id: string | null;
  node_id: string | null;
  space_id: string | null;
  title: string;
  instructions: string;
  scope_grant: Record<string, unknown> | null;
  status: "queued" | "running" | "input_required" | "completed" | "failed" | "cancelled";
  progress_percent: number | null;
  progress_message: string | null;
  session_id: string | null;
  result_summary: string | null;
  created_at: Date;
  updated_at: Date;
};

export type ProposalReviewRow = {
  id: string;
  workspace_id: string;
  proposal_id: string;
  reviewer_principal_id: string;
  reviewer_kind: "human" | "agent" | "service";
  verdict: "pass" | "warn" | "block_recommended";
  risk_summary: string;
  findings: Array<{ severity: string; category: string; blockId?: string; message: string }>;
  created_at: Date;
};

export type SpaceGuidelineRow = {
  id: string;
  workspace_id: string;
  space_id: string;
  title: string;
  rule_text: string;
  source_proposal_id: string | null;
  created_by: string;
  enabled: boolean;
  created_at: Date;
};

export type ProposalResolution = {
  acceptedCount: number;
  skippedCount: number;
  acceptedItems: string[];
  skippedItems: string[];
};

export type ProposalBaseSnapshot = {
  nodeId: string;
  updatedAt: string;
  title?: string;
  propsHash?: string;
  root?: string[];
  blockHashes: Record<string, string>;
};

export type ProposalRow = {
  id: string;
  workspace_id: string;
  session_id: string | null;
  author_id: string;
  title: string;
  rationale: string | null;
  risk_class: number;
  /** 操作声明的基础风险等级（migration 0012） */
  base_risk: number;
  /** 触发抬升或高风险的中文原因列表（migration 0012） */
  risk_reasons: string[];
  status: "open" | "approved" | "rejected" | "partial" | "applied";
  reviewed_by: string | null;
  reviewed_at: Date | null;
  /** 驳回理由或部分接受说明（migration 0011），与 Agent 写的 rationale 分开存 */
  reject_reason: string | null;
  /** 部分接受时的条目执行明细（migration 0013） */
  resolution: ProposalResolution | null;
  /** 提案创建时的目标节点基线快照（migration 0029），用于审批时冲突检测与 3-way merge */
  base_snapshots?: Record<string, ProposalBaseSnapshot> | ProposalBaseSnapshot[] | null;
  created_at: Date;
};

export type NodeCommentRow = {
  id: string;
  workspace_id: string;
  node_id: string;
  parent_id: string | null;
  block_id: string | null;
  quote: string | null;
  author_id: string;
  body: string;
  status: "open" | "resolved";
  resolved_by: string | null;
  resolved_at: Date | null;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

export type NodeRevisionRow = {
  id: string;
  workspace_id: string;
  node_id: string;
  title: string;
  doc: unknown;
  props: Record<string, unknown>;
  author_id: string | null;
  reason: string;
  created_at: Date;
};

export * from "./migrate.js";
