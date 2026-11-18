import { z } from "zod";
import { AppError, ulid } from "@syno/shared";
import { tx } from "@syno/db";
import type { PoolClient } from "pg";
import { assertAccess } from "./policy.js";
import { requiresProposal } from "./trust.js";
import { proposalTitle } from "./proposal-title.js";
import { RELATION_RANK, type AnyOp, type OpContext, type Relation } from "./types.js";

import { nodeBacklinks, nodeCreate, nodeDelete, nodeGet, nodeList, nodeMove, nodePatchBlocks, nodeRestore, nodeSetBlocks, nodeUpdateTitle } from "./ops/nodes.js";
import { spaceCreate, spaceList } from "./ops/spaces.js";
import { collectionQuery, collectionUpdateSchema, recordCreate, recordUpdate } from "./ops/collections.js";
import { search } from "./ops/search.js";
import { changeList, changeVerify } from "./ops/changes.js";
import { principalList, principalWhoami } from "./ops/principals.js";
import { grantCreate, grantList, grantRevoke } from "./ops/grants.js";
import { proposalList, proposalApprove, proposalReject } from "./ops/proposals.js";
import { fileDelete, fileGet, fileUpload } from "./ops/files.js";
import { agentCreate, agentTrustStatus, agentUpdate } from "./ops/agents.js";
import { sessionCreate, sessionClose, sessionUndo, sessionList } from "./ops/sessions.js";

export * from "./types.js";
export * from "@syno/blocks";
export { assertAccess, subjectOf } from "./policy.js";
export { recordChange } from "./audit.js";
export { readFileBytes, filesDir } from "./ops/files.js";
export { createProposal, approveProposal, rejectProposal, listProposals } from "./proposal.js";
export {
  requiresProposal,
  shouldPromote,
  AUTO_EXECUTE_THRESHOLD,
  PROMOTE_MIN_APPROVALS,
  PROMOTE_MAX_REJECTIONS,
} from "./trust.js";

/** 需要审批时展示给审批人的理由字段 */
const RATIONALE = z
  .string()
  .max(2000)
  .optional()
  .describe("为什么做这次操作；需要审批时会原样展示给审批人");

/**
 * Agent 可调用的 L2/L3 操作都可能转成提案。审批人要看到「为什么」，
 * 所以统一补上可选的 rationale——否则 zod 会把 Agent 写的理由当未知字段剥掉。
 * 已自带 rationale 的操作（setBlocks/patchBlocks）保持原样。
 */
function withRationale(op: AnyOp): AnyOp {
  if (op.baseRisk < 2 || op.humanOnly) return op;
  if (!(op.input instanceof z.ZodObject) || "rationale" in op.input.shape) return op;
  return {
    ...op,
    input: op.input.extend({ rationale: RATIONALE }),
    description: `${op.description}可带 rationale 说明理由，需要审批时会展示给审批人。`,
  } as AnyOp;
}

/** 注册表：所有操作的唯一目录。新增操作只能加到这里。 */
const ALL: AnyOp[] = [
  principalWhoami,
  principalList,
  spaceList,
  spaceCreate,
  nodeCreate,
  nodeGet,
  nodeList,
  nodeSetBlocks,
  nodePatchBlocks,
  nodeUpdateTitle,
  nodeMove,
  nodeBacklinks,
  nodeDelete,
  nodeRestore,
  collectionQuery,
  collectionUpdateSchema,
  recordCreate,
  recordUpdate,
  search,
  changeList,
  changeVerify,
  grantList,
  grantCreate,
  grantRevoke,
  proposalList,
  proposalApprove,
  proposalReject,
  fileUpload,
  fileGet,
  fileDelete,
  // M2-A: Agent 主体 + 会话
  agentCreate,
  agentUpdate,
  agentTrustStatus,
  sessionCreate,
  sessionClose,
  sessionUndo,
  sessionList,
];

export class OperationRegistry {
  private readonly byName = new Map<string, AnyOp>();

  constructor(ops: AnyOp[] = ALL) {
    for (const raw of ops) {
      const op = withRationale(raw);
      const name = (op as { name: string }).name;
      if (this.byName.has(name)) throw new Error(`重复的操作名: ${name}`);
      this.byName.set(name, op);
    }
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
   * 校验输入 → 解析目标 → 判定权限 → 风险分级 → 事务内执行 → 校验是否留痕。
   *
   * Agent 的 L3 一律、L2 在 trust_level 未达阈值时：生成提案而不执行（见 trust.ts）
   */
  async execute(name: string, rawInput: unknown, ctx: OpContext): Promise<unknown> {
    const op = this.get(name);
    const parsed = op.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      throw new AppError("bad_request", "输入校验失败", parsed.error.issues);
    }
    const input = parsed.data as never;
    const target = op.target(input, ctx);

    // 注入 rawOp runner：供 approveProposal 在已开启的事务内重放存储的 payload，
    // 绕过外层 tx() 包装和 needsApproval 分流，直接调用 op.execute。
    const registry = this;
    ctx.runOp = async (opName, rawOpInput, opCtx, c) => {
      const innerOp = registry.get(opName);
      const innerParsed = innerOp.input.safeParse(rawOpInput ?? {});
      if (!innerParsed.success) {
        throw new AppError("bad_request", `重放操作 ${opName} 输入校验失败`, innerParsed.error.issues);
      }
      const innerInput = innerParsed.data as never;
      // 按重放身份（提案作者）重新判定权限：Agent 在提案期间可能被暂停或收回授权
      await assertAccess(c, opCtx.principal, innerOp.relation, innerOp.target(innerInput, opCtx));
      opCtx.audit.audited = false;
      const out = await innerOp.execute(innerInput, opCtx, c);
      if (innerOp.baseRisk >= 1 && !opCtx.audit.audited) {
        throw new AppError("internal", `重放操作 ${opName} 未写入审计记录`);
      }
      return out;
    };

    if (op.humanOnly && ctx.principal.kind === "agent") {
      throw new AppError("forbidden", `${op.title}只能由人类操作`);
    }

    return tx(ctx.pool, async (c) => {
      await assertAccess(c, ctx.principal, op.relation, target);

      const needsApproval = requiresProposal(ctx.principal, op.baseRisk);

      if (needsApproval) {
        const { createProposal } = await import("./proposal.js");
        const { recordChange } = await import("./audit.js");

        const change = await recordChange(c, ctx, {
          op: op.name,
          nodeId: (input as { nodeId?: string }).nodeId ?? null,
          riskClass: op.baseRisk,
          payload: input as Record<string, unknown>,
          inverse: null,
          status: "pending_approval",
        });

        const proposalId = await createProposal(
          c,
          ctx,
          [{ id: change.id, op: op.name, payload: input as Record<string, unknown>, nodeId: change.node_id }],
          await proposalTitle(op, input, c),
          (input as { rationale?: string }).rationale ?? null,
          op.baseRisk,
        );

        ctx.audit.audited = true;

        return {
          proposal: {
            id: proposalId,
            status: "pending_approval",
            message:
              "操作需要人工审批，尚未执行。可调用 proposal.list（mine: true）查看审批结果；" +
              "若被驳回，rejectReason 字段给出理由，可据此修改后重新提交。",
          },
        };
      }

      ctx.audit.audited = false;
      const out = await op.execute(input, ctx, c);

      if (op.baseRisk >= 1 && !ctx.audit.audited) {
        throw new AppError("internal", `操作 ${name} 未写入审计记录`);
      }
      const verified = op.output.safeParse(out);
      if (!verified.success) {
        throw new AppError("internal", `操作 ${name} 输出不符合契约`, verified.error.issues);
      }
      return verified.data;
    });
  }

  /* ---------------- 契约导出：MCP 与 OpenAPI 共用 ---------------- */

  /** MCP 工具名 → 操作名。由注册表生成，避免出现下划线/点号的歧义映射。 */
  mcpNameMap(): Map<string, string> {
    return new Map(this.list().map((op) => [mcpToolName(op.name), op.name]));
  }

  toMcpTools(): unknown[] {
    return this.list()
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
                  schema: z.toJSONSchema(op.output, { target: "draft-7" }),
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
export type { Relation };
