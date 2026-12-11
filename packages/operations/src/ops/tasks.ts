/**
 * D13 受限 A2A 任务委托与任务生命周期管理（agent_tasks）：
 * - 支持人类（depth = 0）与 Agent（depth = parentDepth + 1，硬上限 <= 2）派发任务；
 * - 强制禁止自派发、禁止环路、禁止越权提权（scope ⊆ parent_scope 且派发者与受托者均具目标权限，绝不授予 owner/approver/publisher）；
 * - 支持有或无 nodeId 的任务持久化，同时保留有 nodeId 时的 task:* 收件箱提及与 agent.dispatchTask Outbox 事件。
 */
import type { PoolClient } from "pg";
import { AppError, ulid } from "@syno/shared";
import { z } from "zod";
import type { AgentTaskRow, PrincipalRow } from "@syno/db";
import { defineOp, type Relation, type Target } from "../types.js";
import { recordChange } from "../audit.js";
import {
  assertAccess,
  assertDelegatedAccess,
  nodeViewerAclExistsSql,
  relationImplies,
  resolveTargetChain,
  subjectOf,
} from "../policy.js";
import {
  matchesWebhookFilter,
  parseWebhookFilterDsl,
  type WebhookFilterAst,
} from "../webhook-filter.js";

export const MAX_A2A_DELEGATION_DEPTH = 2;

const TASK_STATUSES = [
  "queued",
  "running",
  "input_required",
  "completed",
  "failed",
  "cancelled",
] as const;

export type AgentTaskStatus = (typeof TASK_STATUSES)[number];

export interface AgentTaskView {
  id: string;
  assigneeAgentId: string;
  assigneeName: string;
  assigneeHandle: string;
  delegatedByPrincipalId: string;
  delegatedByName: string;
  invokerHumanId: string | null;
  delegationDepth: number;
  parentTaskId: string | null;
  nodeId: string | null;
  spaceId: string | null;
  title: string;
  instructions: string;
  scopeGrant: Record<string, unknown> | null;
  status: AgentTaskStatus;
  progressPercent: number | null;
  progressMessage: string | null;
  sessionId: string | null;
  resultSummary: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DispatchTaskResult {
  taskId: string;
  changeId: string;
  agentId: string;
  agentName: string;
  agentHandle: string;
  nodeId: string | null;
  spaceId: string | null;
  delegationDepth: number;
  status: AgentTaskStatus;
  matchedWebhooks: number;
}

interface TaskQueryRow extends AgentTaskRow {
  assignee_name: string | null;
  assignee_handle: string | null;
  delegated_by_name: string | null;
}

function toTaskView(r: TaskQueryRow): AgentTaskView {
  return {
    id: r.id,
    assigneeAgentId: r.assignee_agent_id,
    assigneeName: r.assignee_name ?? "未知 Agent",
    assigneeHandle: r.assignee_handle ?? "",
    delegatedByPrincipalId: r.delegated_by_principal_id,
    delegatedByName: r.delegated_by_name ?? "未知成员",
    invokerHumanId: r.invoker_human_id,
    delegationDepth: r.delegation_depth,
    parentTaskId: r.parent_task_id,
    nodeId: r.node_id,
    spaceId: r.space_id,
    title: r.title,
    instructions: r.instructions,
    scopeGrant: r.scope_grant ?? null,
    status: r.status,
    progressPercent: r.progress_percent,
    progressMessage: r.progress_message,
    sessionId: r.session_id,
    resultSummary: r.result_summary,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

async function isNodeSameOrDescendant(
  c: PoolClient,
  workspaceId: string,
  candidateNodeId: string,
  ancestorNodeId: string,
): Promise<boolean> {
  if (candidateNodeId === ancestorNodeId) return true;
  const chain = await resolveTargetChain(c, workspaceId, {
    type: "node",
    id: candidateNodeId,
  });
  return chain.some((m) => m.type === "node" && m.id === ancestorNodeId);
}

/** 人类或 Agent 派发可审计任务（受限 A2A 子委托：最大深度 <= 2，作用域严格子集收敛） */
export const agentDispatchTask = defineOp({
  name: "agent.dispatchTask",
  title: "向 Agent 派发任务",
  description:
    "向工作空间内已启用的 Agent 派发一条结构化、可审计的任务（支持可选 nodeId / spaceId，无 nodeId 时同样持久化到 agent_tasks）。" +
    "人类派发深度为 0；Agent 可向下游 Agent 发起受限 A2A 子委托（depth = parentDepth + 1，硬上限 <= 2），" +
    "禁止自派发与环路，并强制校验 scope ⊆ parent_scope 且派发者与受托者均具备目标权限。",
  input: z.object({
    agentId: z.string().min(1).describe("目标受托 Agent ID"),
    title: z.string().trim().min(1).max(200).optional().describe("可选任务标题，省略时从指令截取"),
    instruction: z.string().trim().min(1).max(4000).describe("任务执行指令"),
    nodeId: z.string().min(1).optional(),
    spaceId: z.string().min(1).optional(),
    parentTaskId: z.string().min(1).optional().describe("A2A 子委托时关联的父任务 ID"),
    scopeRelation: z
      .enum(["viewer", "commenter", "approver", "editor", "publisher", "owner"])
      .optional()
      .describe("可选：声明该任务所需作用域权限（仅允许 viewer/commenter/editor，严禁越权或治理角色）"),
  }),
  output: z.custom<DispatchTaskResult>(),
  relation: "viewer",
  target: (input, ctx) =>
    input.nodeId
      ? { type: "node", id: input.nodeId }
      : input.spaceId
        ? { type: "space", id: input.spaceId }
        : { type: "workspace", id: ctx.principal.workspace_id, anyScope: true },
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const agentRes = await c.query<PrincipalRow>(
      "select * from principals where id = $1 and workspace_id = $2 and kind = 'agent'",
      [input.agentId, wsId],
    );
    const agent = agentRes.rows[0];
    if (!agent) {
      throw new AppError("not_found", "目标 Agent 不存在");
    }
    if (agent.status !== "active") {
      throw new AppError("bad_request", "只能向已启用的 Agent 派发任务");
    }

    if (ctx.principal.kind !== "human" && agent.id === ctx.principal.id) {
      throw new AppError("forbidden", "禁止 Agent 向自身派发任务");
    }

    if (
      input.scopeRelation &&
      (input.scopeRelation === "owner" ||
        input.scopeRelation === "approver" ||
        input.scopeRelation === "publisher")
    ) {
      throw new AppError("forbidden", "任务作用域禁止授予 owner、approver 或 publisher 角色");
    }

    let node: { id: string; space_id: string; type: string; title: string } | null = null;
    if (input.nodeId) {
      const nodeRes = await c.query<{ id: string; space_id: string; type: string; title: string }>(
        `select id, space_id, type, title
           from nodes
          where id = $1 and workspace_id = $2 and deleted_at is null`,
        [input.nodeId, wsId],
      );
      node = nodeRes.rows[0] ?? null;
      if (!node) {
        throw new AppError("not_found", "目标页面不存在或已删除");
      }
    }

    if (input.spaceId) {
      const spRes = await c.query<{ id: string }>(
        "select id from spaces where id = $1 and workspace_id = $2",
        [input.spaceId, wsId],
      );
      if (!spRes.rows[0]) {
        throw new AppError("not_found", "目标空间不存在");
      }
      if (node && node.space_id !== input.spaceId) {
        throw new AppError("bad_request", "目标页面不属于指定的空间");
      }
    }

    const resolvedSpaceId = node?.space_id ?? input.spaceId ?? null;
    const requestedRel: Relation = (input.scopeRelation as Relation | undefined) ?? "viewer";

    let parentTask: AgentTaskRow | null = null;
    if (input.parentTaskId) {
      const ptRes = await c.query<AgentTaskRow>(
        "select * from agent_tasks where id = $1 and workspace_id = $2",
        [input.parentTaskId, wsId],
      );
      parentTask = ptRes.rows[0] ?? null;
      if (!parentTask) {
        throw new AppError("not_found", "父任务不存在");
      }
      if (ctx.principal.kind !== "human" && parentTask.assignee_agent_id !== ctx.principal.id) {
        throw new AppError("forbidden", "只能基于分配给自己的父任务发起 A2A 子委托");
      }
    }

    let delegationDepth = 0;
    let invokerHumanId: string | null = null;
    const chainEntries: Array<{ principalId: string; taskId?: string; depth: number }> = [];

    if (ctx.principal.kind === "human") {
      delegationDepth = 0;
      invokerHumanId = ctx.principal.id;
      chainEntries.push({ principalId: ctx.principal.id, depth: 0 });
    } else {
      // 沿父任务回溯防环路并构造完整委托链
      const visitedPrincipals = new Set<string>([ctx.principal.id]);
      const ancestors: AgentTaskRow[] = [];
      let cursor: AgentTaskRow | null = parentTask;
      let guard = 0;
      while (cursor && guard < 6) {
        ancestors.unshift(cursor);
        visitedPrincipals.add(cursor.delegated_by_principal_id);
        visitedPrincipals.add(cursor.assignee_agent_id);
        if (!cursor.parent_task_id) break;
        const pNext = await c.query<AgentTaskRow>(
          "select * from agent_tasks where id = $1 and workspace_id = $2",
          [cursor.parent_task_id, wsId],
        );
        cursor = pNext.rows[0] ?? null;
        guard++;
      }

      if (visitedPrincipals.has(agent.id)) {
        throw new AppError("forbidden", "检测到 A2A 委托环路，禁止回派给链上已有主体");
      }

      const parentDepth = parentTask
        ? parentTask.delegation_depth
        : ctx.delegationChain && ctx.delegationChain.length > 0
          ? Math.max(...ctx.delegationChain.map((e) => e.depth))
          : 0;
      delegationDepth = parentDepth + 1;
      if (delegationDepth > MAX_A2A_DELEGATION_DEPTH) {
        throw new AppError(
          "forbidden",
          `超过 A2A 最大委托深度上限（当前 depth=${delegationDepth}，最大允许 ${MAX_A2A_DELEGATION_DEPTH}）`,
          { delegationDepth, maxDepth: MAX_A2A_DELEGATION_DEPTH },
        );
      }

      invokerHumanId =
        parentTask?.invoker_human_id ??
        (ctx.actByPrincipal?.kind === "human" ? ctx.actByPrincipal.id : null);

      for (const anc of ancestors) {
        chainEntries.push({
          principalId: anc.delegated_by_principal_id,
          taskId: anc.id,
          depth: anc.delegation_depth,
        });
      }
      if (ancestors.length === 0 && ctx.delegationChain && ctx.delegationChain.length > 0) {
        chainEntries.push(...ctx.delegationChain);
      }
      chainEntries.push({ principalId: ctx.principal.id, depth: delegationDepth });

      // 校验 A2A 作用域严格子集约束（scope ⊆ parent_scope）
      if (parentTask) {
        const parentRel =
          parentTask.scope_grant &&
          typeof parentTask.scope_grant["relation"] === "string"
            ? (parentTask.scope_grant["relation"] as Relation)
            : null;
        if (parentRel && !relationImplies(parentRel, requestedRel)) {
          throw new AppError(
            "forbidden",
            `A2A 子委托作用域越界：子任务要求 ${requestedRel}，超出父任务范围 ${parentRel}`,
          );
        }
        if (parentTask.node_id) {
          if (!node) {
            throw new AppError(
              "forbidden",
              "A2A 子委托作用域越界：父任务限定于特定节点，子任务不得扩大至无节点或跨节点范围",
            );
          }
          const inside = await isNodeSameOrDescendant(c, wsId, node.id, parentTask.node_id);
          if (!inside) {
            throw new AppError(
              "forbidden",
              "A2A 子委托作用域越界：子任务目标节点不在父任务节点范围内",
            );
          }
        } else if (parentTask.space_id) {
          if (!resolvedSpaceId || resolvedSpaceId !== parentTask.space_id) {
            throw new AppError(
              "forbidden",
              "A2A 子委托作用域越界：子任务必须收敛在父任务所属空间内",
            );
          }
        }
      }
    }

    // 校验派发者与受托 Agent 均具备所声明的目标权限
    const scopeTarget: Target = node
      ? { type: "node", id: node.id }
      : resolvedSpaceId
        ? { type: "space", id: resolvedSpaceId }
        : { type: "workspace", id: wsId, anyScope: !input.scopeRelation };

    await assertDelegatedAccess(c, ctx.principal, ctx.actByPrincipal, requestedRel, scopeTarget);

    if (ctx.principal.kind !== "human" || node || resolvedSpaceId || input.scopeRelation) {
      try {
        await assertAccess(c, agent, requestedRel, scopeTarget);
      } catch (err) {
        if (err instanceof AppError && err.code === "forbidden") {
          throw new AppError(
            "forbidden",
            `受托 Agent（@${agent.handle}）缺少目标资源的 ${requestedRel} 权限，禁止越权派发`,
          );
        }
        throw err;
      }
    }

    const taskId = ulid();
    const title = (input.title?.trim() || input.instruction.replace(/\s+/g, " ").trim().slice(0, 80)) || "Agent 任务";
    const scopeGrant = {
      relation: requestedRel,
      ...(node ? { nodeId: node.id } : {}),
      ...(resolvedSpaceId ? { spaceId: resolvedSpaceId } : {}),
    };

    const fullDelegationChain = [
      ...chainEntries,
      { principalId: agent.id, taskId, depth: delegationDepth },
    ];

    await c.query(
      `insert into agent_tasks
         (id, workspace_id, assignee_agent_id, delegated_by_principal_id, invoker_human_id,
          delegation_depth, parent_task_id, node_id, space_id, title, instructions,
          scope_grant, status)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,'queued')`,
      [
        taskId,
        wsId,
        agent.id,
        ctx.principal.id,
        invokerHumanId,
        delegationDepth,
        parentTask?.id ?? null,
        node?.id ?? null,
        resolvedSpaceId,
        title,
        input.instruction,
        JSON.stringify(scopeGrant),
      ],
    );

    const prevChain = ctx.delegationChain;
    ctx.delegationChain = fullDelegationChain;
    let change;
    try {
      change = await recordChange(c, ctx, {
        op: "agent.dispatchTask",
        riskClass: 1,
        nodeId: node?.id ?? null,
        payload: {
          taskId,
          agentId: agent.id,
          agentHandle: agent.handle,
          agentName: agent.display_name,
          title,
          instruction: input.instruction,
          nodeId: node?.id ?? null,
          nodeTitle: node?.title ?? null,
          spaceId: resolvedSpaceId,
          parentTaskId: parentTask?.id ?? null,
          delegationDepth,
          invokerHumanId,
          scopeGrant,
          delegationChain: fullDelegationChain,
        },
        inverse: { kind: "agent.cancelTask", taskId },
      });
    } finally {
      ctx.delegationChain = prevChain;
    }

    if (node) {
      await c.query(
        `insert into node_mentions
           (id, workspace_id, source_node_id, block_id, target_principal_id, author_principal_id, snippet, source)
         values ($1, $2, $3, $4, $5, $6, $7, 'task')
         on conflict (source_node_id, block_id, target_principal_id, source) do update
           set snippet = excluded.snippet,
               read_at = null,
               updated_at = now()`,
        [
          ulid(),
          wsId,
          node.id,
          `task:${change.id}`,
          agent.id,
          ctx.principal.id,
          input.instruction.slice(0, 240),
        ],
      );
    }

    const subs = await c.query<{ filter_dsl: string; filter_ast: WebhookFilterAst | null }>(
      `select filter_dsl, filter_ast
         from webhook_subscriptions
        where workspace_id = $1 and enabled = true`,
      [wsId],
    );
    const candidate = {
      op: "agent.dispatchTask",
      changeStatus: "applied",
      riskClass: 1,
      actorId: ctx.principal.id,
      actorKind: ctx.principal.kind,
      spaceId: resolvedSpaceId,
      nodeId: node?.id ?? null,
      nodeType: node?.type ?? null,
    };
    let matchedWebhooks = 0;
    for (const sub of subs.rows) {
      const ast =
        sub.filter_ast && Object.keys(sub.filter_ast).length > 0
          ? sub.filter_ast
          : parseWebhookFilterDsl(sub.filter_dsl || "");
      if (matchesWebhookFilter(ast, candidate)) {
        matchedWebhooks += 1;
      }
    }

    return {
      taskId,
      changeId: change.id,
      agentId: agent.id,
      agentName: agent.display_name,
      agentHandle: agent.handle,
      nodeId: node?.id ?? null,
      spaceId: resolvedSpaceId,
      delegationDepth,
      status: "queued" as const,
      matchedWebhooks,
    };
  },
});

export const agentListTasks = defineOp({
  name: "agent.listTasks",
  title: "查询 Agent 任务列表",
  description:
    "列出当前主体有权查看的 Agent 任务（含无 nodeId 的跨文档/研究类任务与 A2A 子委托任务）。" +
    "Agent 可传 mine: true 拉取分配给自己的待办任务队列。只读操作。",
  input: z.object({
    assigneeAgentId: z.string().optional(),
    mine: z.boolean().optional().describe("只查看分配给当前主体的任务"),
    status: z.enum(TASK_STATUSES).optional(),
    nodeId: z.string().optional(),
    spaceId: z.string().optional(),
    parentTaskId: z.string().optional(),
    limit: z.number().int().min(1).max(100).default(50),
  }),
  output: z.object({
    tasks: z.array(z.custom<AgentTaskView>()),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 0,
  reversible: false,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const viewerSubject = subjectOf(ctx.principal.id);
    const effectiveAssignee = input.mine ? ctx.principal.id : (input.assigneeAgentId ?? null);

    const wsViewerRes = await c.query<{ ok: number }>(
      `select 1 as ok from grants
        where workspace_id = $1 and subject = $2 and object = $3
          and (expires_at is null or expires_at > now())
        limit 1`,
      [wsId, viewerSubject, `workspace:${wsId}`],
    );
    const hasWorkspaceAccess = Boolean(wsViewerRes.rows[0]);

    const res = await c.query<TaskQueryRow>(
      `select t.*,
              ap.display_name as assignee_name,
              ap.handle as assignee_handle,
              dp.display_name as delegated_by_name
         from agent_tasks t
         left join principals ap on ap.id = t.assignee_agent_id
         left join principals dp on dp.id = t.delegated_by_principal_id
         left join nodes n on n.id = t.node_id and n.deleted_at is null
        where t.workspace_id = $1
          and ($2::text is null or t.assignee_agent_id = $2)
          and ($3::text is null or t.status = $3)
          and ($4::text is null or t.node_id = $4)
          and ($5::text is null or t.space_id = $5)
          and ($6::text is null or t.parent_task_id = $6)
          and (
            $7::boolean = true
            or t.assignee_agent_id = $8
            or t.delegated_by_principal_id = $8
            or t.invoker_human_id = $8
            or (n.id is not null and ${nodeViewerAclExistsSql("$9", "n")})
            or (t.space_id is not null and exists (
              select 1 from grants sg
               where sg.workspace_id = t.workspace_id
                 and sg.subject = $9
                 and sg.object = ('space:' || t.space_id)
                 and (sg.expires_at is null or sg.expires_at > now())
            ))
          )
        order by t.created_at desc, t.id desc
        limit $10`,
      [
        wsId,
        effectiveAssignee,
        input.status ?? null,
        input.nodeId ?? null,
        input.spaceId ?? null,
        input.parentTaskId ?? null,
        hasWorkspaceAccess,
        ctx.principal.id,
        viewerSubject,
        input.limit,
      ],
    );

    return {
      tasks: res.rows.map(toTaskView),
    };
  },
});

export const agentUpdateTask = defineOp({
  name: "agent.updateTask",
  title: "更新 Agent 任务进度与状态",
  description:
    "更新任务状态（queued/running/input_required/completed/failed/cancelled）、进度百分比、进度说明、关联会话或结果摘要。" +
    "仅受托 Agent 本人、任务派发者或人类工作空间所有者可调用。",
  input: z.object({
    taskId: z.string().min(1),
    status: z.enum(TASK_STATUSES).optional(),
    progressPercent: z.number().int().min(0).max(100).nullable().optional(),
    progressMessage: z.string().max(1000).nullable().optional(),
    sessionId: z.string().min(1).nullable().optional(),
    resultSummary: z.string().max(4000).nullable().optional(),
  }),
  output: z.object({
    task: z.custom<AgentTaskView>(),
  }),
  relation: "viewer",
  target: (_input, ctx) => ({ type: "workspace", id: ctx.principal.workspace_id, anyScope: true }),
  baseRisk: 1,
  reversible: true,
  mcp: true,
  async execute(input, ctx, c) {
    const wsId = ctx.principal.workspace_id;
    const curRes = await c.query<AgentTaskRow>(
      "select * from agent_tasks where id = $1 and workspace_id = $2 for update",
      [input.taskId, wsId],
    );
    const task = curRes.rows[0];
    if (!task) {
      throw new AppError("not_found", "任务不存在");
    }

    const actors = ctx.actByPrincipal && ctx.actByPrincipal.id !== ctx.principal.id
      ? [ctx.principal, ctx.actByPrincipal] : [ctx.principal];
    for (const actor of actors) {
      if (task.assignee_agent_id === actor.id || task.delegated_by_principal_id === actor.id) continue;
      if (actor.kind !== "human") {
        throw new AppError("forbidden", "只有受托 Agent、派发者或人类工作空间所有者可以更新任务");
      }
      await assertAccess(c, actor, "owner", { type: "workspace", id: wsId });
    }

    if (task.status === "cancelled" && input.status !== "cancelled") {
      throw new AppError("conflict", "任务已被取消，无法继续更新状态");
    }

    if (input.sessionId) {
      const sRes = await c.query<{ principal_id: string }>(
        "select principal_id from agent_sessions where id = $1 and workspace_id = $2",
        [input.sessionId, wsId],
      );
      const session = sRes.rows[0];
      if (!session) throw new AppError("not_found", "关联会话不存在");
      if (session.principal_id !== task.assignee_agent_id && session.principal_id !== ctx.principal.id) {
        throw new AppError("forbidden", "sessionId 不属于该任务的执行 Agent");
      }
    }

    const nextStatus = input.status ?? task.status;
    const nextProgress =
      input.progressPercent !== undefined ? input.progressPercent : task.progress_percent;
    const nextProgressMsg =
      input.progressMessage !== undefined ? input.progressMessage
        : task.progress_message ?? (nextStatus === "cancelled" ? "任务已取消" : null);
    const nextSessionId = input.sessionId !== undefined ? input.sessionId : task.session_id;
    const nextSummary =
      input.resultSummary !== undefined ? input.resultSummary : task.result_summary;

    await c.query(
      `update agent_tasks
          set status = $2,
              progress_percent = $3,
              progress_message = $4,
              session_id = $5,
              result_summary = $6,
              updated_at = now()
        where id = $1`,
      [task.id, nextStatus, nextProgress, nextProgressMsg, nextSessionId, nextSummary],
    );

    const viewRes = await c.query<TaskQueryRow>(
      `select t.*,
              ap.display_name as assignee_name,
              ap.handle as assignee_handle,
              dp.display_name as delegated_by_name
         from agent_tasks t
         left join principals ap on ap.id = t.assignee_agent_id
         left join principals dp on dp.id = t.delegated_by_principal_id
        where t.id = $1`,
      [task.id],
    );

    await recordChange(c, ctx, {
      op: "agent.updateTask",
      riskClass: 1,
      nodeId: task.node_id,
      payload: {
        taskId: task.id,
        beforeStatus: task.status,
        afterStatus: nextStatus,
        progressPercent: nextProgress,
        progressMessage: nextProgressMsg,
        sessionId: nextSessionId,
        resultSummary: nextSummary,
      },
      inverse: {
        kind: "agent.updateTask",
        taskId: task.id,
        status: task.status,
        progressPercent: task.progress_percent,
        progressMessage: task.progress_message,
        sessionId: task.session_id,
        resultSummary: task.result_summary,
      },
    });

    return { task: toTaskView(viewRes.rows[0]!) };
  },
});
