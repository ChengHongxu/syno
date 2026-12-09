import { isBlockTree, type BlockTree } from "@syno/blocks";
import { treeToMarkdown } from "@syno/editor";
import {
  assertAccess,
  renderTemplateVariables,
  subjectOf,
  type OpContext,
  type OperationRegistry,
} from "@syno/operations";
import type { PrincipalRow } from "@syno/db";
import { AppError, ulid } from "@syno/shared";
import type { Pool } from "pg";
import type { McpAuthInfo } from "./mcp.js";

export interface McpPromptArgument {
  name: string;
  description: string;
  required: boolean;
}

export interface McpPromptInfo {
  name: string;
  title: string;
  description: string;
  arguments: McpPromptArgument[];
}

const PROMPTS: readonly McpPromptInfo[] = [
  {
    name: "weekly_todo_triage",
    title: "整理本周待办",
    description:
      "自动汇聚近期更新文档、未读提及与待处理提案，生成结构化待办梳理任务提示词（严格遵循当前 Agent 权限）。",
    arguments: [
      {
        name: "spaceId",
        description: "可选，限定要梳理的空间 ID；省略时汇聚所有可访问空间",
        required: false,
      },
      {
        name: "days",
        description: "可选，回溯天数（默认 7，范围 1–30）",
        required: false,
      },
    ],
  },
  {
    name: "audit_stale_knowledge",
    title: "审计过期知识",
    description:
      "汇总当前工作空间进入 stale 状态的过期文档与被引用影响面，生成复核与修复工作流提示词。",
    arguments: [
      {
        name: "spaceId",
        description: "可选，限定要审计的空间 ID",
        required: false,
      },
    ],
  },
  {
    name: "meeting_notes_distill",
    title: "会议纪要沉淀与双链",
    description:
      "读取指定文档 Markdown 与反向链接，沉淀关键决策、待办清单与相关页面 [[双链]] 关联建议。",
    arguments: [
      {
        name: "nodeId",
        description: "会议纪要文档 ID（必填）",
        required: true,
      },
    ],
  },
  {
    name: "doc_evidence_review",
    title: "核查文档来源依据与可信度",
    description:
      "检查指定文档各块的 author / lastEdit / provenance 溯源完整性，识别缺少来源依据的段落。",
    arguments: [
      {
        name: "nodeId",
        description: "目标文档 ID（必填）",
        required: true,
      },
    ],
  },
] as const;

interface CustomPromptDbRow {
  id: string;
  space_id: string | null;
  slug: string;
  title: string;
  description: string;
  template: string;
  arguments: unknown;
}

function normalizeCustomArguments(raw: unknown): McpPromptArgument[] {
  if (!Array.isArray(raw)) return [];
  const out: McpPromptArgument[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    if (!name) continue;
    out.push({
      name,
      description: typeof obj.description === "string" ? obj.description : "",
      required: Boolean(obj.required),
    });
  }
  return out;
}

/**
 * 列出内置 4 套工作流 Prompt 与当前工作空间的自定义 Prompt（custom_prompts）并集。
 * 传入 principal 时按空间 viewer ACL 过滤空间专属自定义 Prompt。
 */
export async function listMcpPrompts(
  pool?: Pool,
  workspaceId?: string,
  principal?: PrincipalRow,
): Promise<McpPromptInfo[]> {
  const merged: McpPromptInfo[] = [...PROMPTS];
  if (!pool || !workspaceId) return merged;

  const seen = new Set(merged.map((p) => p.name));
  try {
    const res = principal
      ? await pool.query<CustomPromptDbRow>(
          `select p.id, p.space_id, p.slug, p.title, p.description, p.template, p.arguments
             from custom_prompts p
            where p.workspace_id = $1
              and (
                p.space_id is null
                or exists (
                  select 1 from grants g
                   where g.workspace_id = p.workspace_id
                     and g.subject = $2
                     and g.object = any(array['workspace:' || p.workspace_id, 'space:' || p.space_id])
                     and g.relation = any(array['viewer','commenter','approver','editor','publisher','owner'])
                     and (g.expires_at is null or g.expires_at > now())
                )
              )
            order by p.updated_at desc`,
          [workspaceId, subjectOf(principal.id)],
        )
      : await pool.query<CustomPromptDbRow>(
          `select id, space_id, slug, title, description, template, arguments
             from custom_prompts
            where workspace_id = $1
            order by updated_at desc`,
          [workspaceId],
        );

    for (const row of res.rows) {
      if (seen.has(row.slug)) continue;
      seen.add(row.slug);
      merged.push({
        name: row.slug,
        title: row.title,
        description: row.description || row.title,
        arguments: normalizeCustomArguments(row.arguments),
      });
    }
  } catch (err: unknown) {
    // 兼容未应用 0031 迁移前的旧库，静默回退至 4 套内置 Prompt
    const pgCode = (err as { code?: string })?.code;
    if (pgCode !== "42P01") throw err;
  }

  return merged;
}

function makeReadCtx(auth: McpAuthInfo, pool: Pool): OpContext {
  return {
    principal: auth.principal,
    credentialId: auth.credentialId,
    sessionId: null,
    pool,
    traceId: ulid(),
    audit: { audited: false },
  };
}

export async function getMcpPrompt(
  name: string,
  rawArgs: Record<string, unknown> | undefined,
  auth: McpAuthInfo,
  deps: { registry: OperationRegistry; pool: Pool },
): Promise<{
  description: string;
  messages: Array<{ role: "user"; content: { type: "text"; text: string } }>;
}> {
  const def = PROMPTS.find((p) => p.name === name);
  const args = rawArgs ?? {};

  if (!def) {
    // 动态查找工作空间用户自定义 Prompt（custom_prompts）
    const customRes = await deps.pool.query<CustomPromptDbRow>(
      `select id, space_id, slug, title, description, template, arguments
         from custom_prompts
        where workspace_id = $1 and slug = $2
        limit 1`,
      [auth.principal.workspace_id, name],
    );
    const custom = customRes.rows[0];
    if (!custom) {
      throw new AppError("not_found", `未知 Prompt 模板: ${name}`);
    }
    if (custom.space_id) {
      const client = await deps.pool.connect();
      try {
        await assertAccess(client, auth.principal, "viewer", {
          type: "space",
          id: custom.space_id,
        });
      } finally {
        client.release();
      }
    }

    const argDefs = normalizeCustomArguments(custom.arguments);
    const stringArgs: Record<string, string> = {
      author: auth.principal.display_name,
    };
    for (const [k, v] of Object.entries(args)) {
      if (v !== undefined && v !== null) {
        stringArgs[k] = String(v);
      }
    }
    for (const aDef of argDefs) {
      if (aDef.required && (!stringArgs[aDef.name] || !stringArgs[aDef.name]!.trim())) {
        throw new AppError("bad_request", `Prompt「${custom.slug}」缺少必填参数 ${aDef.name}`);
      }
    }

    const renderedText = renderTemplateVariables(custom.template, stringArgs);
    return {
      description: custom.description || custom.title,
      messages: [{ role: "user", content: { type: "text", text: renderedText } }],
    };
  }

  const ctx = makeReadCtx(auth, deps.pool);

  if (name === "weekly_todo_triage") {
    const spaceId = typeof args.spaceId === "string" && args.spaceId.trim() ? args.spaceId.trim() : undefined;
    const rawDays = Number(args.days ?? 7);
    const days = Number.isFinite(rawDays) && rawDays >= 1 ? Math.min(Math.floor(rawDays), 30) : 7;
    const cutoff = Date.now() - days * 86_400_000;

    const spacesRes = (await deps.registry.execute("space.list", {}, ctx)) as {
      spaces: Array<{ id: string; name: string }>;
    };
    const targetSpaces = spaceId
      ? spacesRes.spaces.filter((s) => s.id === spaceId)
      : spacesRes.spaces;

    const recentDocs: Array<{ id: string; title: string; spaceName: string; updatedAt: string; excerpt?: string | null }> = [];
    for (const sp of targetSpaces.slice(0, 8)) {
      const nodesRes = (await deps.registry.execute(
        "node.list",
        { spaceId: sp.id, limit: 60, includeExcerpt: true },
        ctx,
      )) as {
        nodes: Array<{ id: string; type: string; title: string; updatedAt: string; excerpt?: string | null }>;
      };
      for (const n of nodesRes.nodes) {
        if (n.type !== "doc") continue;
        if (new Date(n.updatedAt).getTime() >= cutoff) {
          recentDocs.push({
            id: n.id,
            title: n.title || "无标题",
            spaceName: sp.name,
            updatedAt: n.updatedAt,
            excerpt: n.excerpt,
          });
        }
      }
    }
    recentDocs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const inboxRes = (await deps.registry.execute(
      "inbox.list",
      { includeReadMentions: false, includeAckedTasks: false, limit: 20 },
      ctx,
    )) as {
      mentions: Array<{ sourceNodeId: string; sourceTitle: string; snippet: string; spaceName: string }>;
      counts: { proposals: number; mentions: number; stale: number; failedTasks: number };
    };

    const docLines =
      recentDocs.slice(0, 20).map((d) =>
        `- [${d.spaceName}] 《${d.title}》(nodeId=${d.id}, 更新=${d.updatedAt})${d.excerpt ? `\n  摘要：${d.excerpt.slice(0, 100)}` : ""}`,
      ).join("\n") || "（近周期内暂无已更新文档）";

    const mentionLines =
      inboxRes.mentions.slice(0, 12).map((m) =>
        `- [${m.spaceName}] 《${m.sourceTitle}》(nodeId=${m.sourceNodeId})：${m.snippet}`,
      ).join("\n") || "（当前无未读 @提及）";

    const text = [
      `请作为工作空间（${auth.principal.display_name}）的协作 Agent，协助梳理近 ${days} 天的待办事项：`,
      "",
      `## 收件箱概览`,
      `- 未读提及：${inboxRes.counts.mentions} 条 · 待批提案：${inboxRes.counts.proposals} 份 · 过期知识：${inboxRes.counts.stale} 篇`,
      "",
      `## 未读 @提及`,
      mentionLines,
      "",
      `## 近 ${days} 天内更新的文档（按最近修改排序）`,
      docLines,
      "",
      `## 执行步骤要求`,
      `1. 请调用 \`node_get\` 精读相关文档，提取未勾选的任务项（taskItem）、遗留承诺与阻碍问题；`,
      `2. 如需写入整理汇总或补充待办，务必先开启 \`session_create\`，并通过 \`node_patchBlocks\` 修改，附上 \`rationale\` 与块级 \`provenance\`；`,
      `3. 最终汇报按优先级分组输出清单，标明对应文档标题与 nodeId。`,
    ].join("\n");

    return {
      description: def.description,
      messages: [{ role: "user", content: { type: "text", text } }],
    };
  }

  if (name === "audit_stale_knowledge") {
    const spaceId = typeof args.spaceId === "string" && args.spaceId.trim() ? args.spaceId.trim() : undefined;
    const inboxRes = (await deps.registry.execute("inbox.list", { limit: 40 }, ctx)) as {
      staleNodes: Array<{
        nodeId: string;
        title: string;
        spaceId: string;
        spaceName: string;
        backlinkCount: number;
        reason: string;
        verifiedAt: string | null;
      }>;
    };
    const items = spaceId
      ? inboxRes.staleNodes.filter((s) => s.spaceId === spaceId)
      : inboxRes.staleNodes;

    const listText =
      items.slice(0, 25).map((s) =>
        `- [${s.spaceName}] 《${s.title}》(nodeId=${s.nodeId}, 被引用=${s.backlinkCount} 处) — ${s.reason}`,
      ).join("\n") || "（当前可访问范围内暂无过期知识页面）";

    const text = [
      `请审计工作空间内的过期知识（stale），优先处理被其他文档频繁引用的关键页面：`,
      "",
      `## 过期文档清单（共 ${items.length} 篇）`,
      listText,
      "",
      `## 执行要求`,
      `1. 使用 \`node_get\` 和 \`search\` 对照代码/最新文档核对以上页面是否存在过时表述；`,
      `2. 若需要修订正文，请在会话内调用 \`node_patchBlocks\`（附上 \`rationale\` 与核实依据 \`provenance\`）；高引用页面会自动转为人工审批提案；`,
      `3. 对核对后仍准确的文档，可在汇报中建议人类负责人执行 \`inbox_reverifyStale\` 延展复盘期。`,
    ].join("\n");

    return {
      description: def.description,
      messages: [{ role: "user", content: { type: "text", text } }],
    };
  }

  const nodeId = typeof args.nodeId === "string" ? args.nodeId.trim() : "";
  if (!nodeId) {
    throw new AppError("bad_request", `Prompt「${name}」缺少必填参数 nodeId`);
  }

  const docRes = (await deps.registry.execute(
    "node.get",
    { nodeId, includeDoc: true },
    ctx,
  )) as {
    node: { id: string; title: string; spaceId: string; reviewState?: string };
    doc: unknown;
  };
  const tree: BlockTree | null = isBlockTree(docRes.doc) ? docRes.doc : null;
  const markdown = tree ? treeToMarkdown(tree) : "";

  if (name === "meeting_notes_distill") {
    const backlinksRes = (await deps.registry.execute("node.backlinks", { nodeId }, ctx)) as {
      backlinks: Array<{ sourceNodeId: string; title: string; snippet: string }>;
    };
    const backlinkText =
      backlinksRes.backlinks.slice(0, 12).map((b) => `- 《${b.title}》(nodeId=${b.sourceNodeId})：${b.snippet}`).join("\n") ||
      "（暂无反向链接）";

    const text = [
      `请将下列会议纪要沉淀为结构化「关键结论 / 行动项（负责人 + 截止日） / 待确认问题」，并主动关联知识库中的相关页面：`,
      "",
      `## 目标文档：${docRes.node.title || "无标题"} (nodeId=${nodeId})`,
      "```markdown",
      markdown || "（空文档）",
      "```",
      "",
      `## 已有反向引用`,
      backlinkText,
      "",
      `## 操作指南`,
      `1. 使用 \`search\` 查找文中提到的项目、决策规范与相关背景文档，生成 \`[[页面标题]]\` 或内部双链；`,
      `2. 通过 \`node_patchBlocks\` 将沉淀结果按块结构化回写到本页（每条改写附带明确 \`rationale\` 与 \`provenance\`）。`,
    ].join("\n");

    return {
      description: def.description,
      messages: [{ role: "user", content: { type: "text", text } }],
    };
  }

  // doc_evidence_review
  const blocks = tree ? Object.values(tree.blocks) : [];
  const summaryStats = {
    total: blocks.length,
    withProvenance: 0,
    missingProvenanceIds: [] as string[],
  };
  for (const blk of blocks) {
    const prov = blk.provenance;
    const hasProv = Boolean(prov && (prov.source || prov.tool || prov.rationale));
    if (hasProv) summaryStats.withProvenance += 1;
    else summaryStats.missingProvenanceIds.push(blk.id);
  }

  const text = [
    `请核查文档《${docRes.node.title || "无标题"}》(nodeId=${nodeId}) 的块级来源依据（provenance）与可信度：`,
    "",
    `## 溯源覆盖率统计`,
    `- 可见总块数：${summaryStats.total}`,
    `- 已带 provenance 依据块数：${summaryStats.withProvenance}`,
    `- 缺少 provenance 的 blockId（前 20 个）：${summaryStats.missingProvenanceIds.slice(0, 20).join(", ") || "无"}`,
    "",
    `## 当前可见正文（Markdown）`,
    "```markdown",
    markdown || "（空文档）",
    "```",
    "",
    `## 审查要求`,
    `1. 对包含核心数据、架构选型或对外承诺但缺少来源依据的块，结合 \`search\` / \`node_edges\` 查找原始出处；`,
    `2. 对需要修正或补充 \`provenance\` 的块，通过 \`node_patchBlocks\` 给出修改理由（\`rationale\`）与准确出处（\`source\`）。`,
  ].join("\n");

  return {
    description: def.description,
    messages: [{ role: "user", content: { type: "text", text } }],
  };
}
