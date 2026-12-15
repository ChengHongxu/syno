/**
 * 事件订阅过滤 DSL（docs/agent-integration.md §5）。
 *
 * 目标：让外部 Agent Runtime 只在关心的领域变化时被唤醒，不被全库噪声刷屏。
 *
 * 语法（空白分隔多个条件，子句之间为 AND，单子句内逗号分隔为 OR，`!` 前缀表示排除）：
 *   space:01H...                  空间 ID 匹配
 *   node:01H...                   节点 ID 匹配
 *   type:doc,collection,record    节点类型匹配（支持 !record 排除）
 *   op:node.*,!node.delete        操作名通配匹配（支持末尾 `*` 前缀通配与 `!` 排除）
 *   risk>=2 | risk<=1 | risk=3    风险等级比较（0..3），也支持 risk:2,3
 *   actor:agent | actor:human     触发主体类别，或 actor:01H... 指定主体 ID
 *   status:applied,pending_approval 变更状态（默认仅匹配 applied；显式写 status:* 或 status:pending_approval 可订阅待审提案）
 */
import { AppError } from "@syno/shared";

export interface WebhookFilterAst {
  spaces?: string[];
  excludeSpaces?: string[];
  nodes?: string[];
  excludeNodes?: string[];
  nodeTypes?: string[];
  excludeNodeTypes?: string[];
  ops?: string[];
  excludeOps?: string[];
  minRisk?: number;
  maxRisk?: number;
  riskValues?: number[];
  actorKinds?: Array<"human" | "agent" | "service">;
  actorIds?: string[];
  statuses?: string[];
}

export interface OutboxEventCandidate {
  op: string;
  changeStatus: string;
  riskClass: number;
  actorId: string;
  actorKind: string;
  spaceId: string | null;
  nodeId: string | null;
  nodeType: string | null;
}

const VALID_NODE_TYPES = new Set(["doc", "collection", "record", "folder", "view", "file"]);
const VALID_ACTOR_KINDS = new Set(["human", "agent", "service"]);
const VALID_STATUSES = new Set(["applied", "pending_approval", "rejected", "reverted", "*"]);

function splitList(raw: string, label: string): { include: string[]; exclude: string[] } {
  const parts = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new AppError("bad_request", `过滤 DSL 语法错误：${label} 不能为空`);
  }
  const include: string[] = [];
  const exclude: string[] = [];
  for (const p of parts) {
    if (p.startsWith("!")) {
      const v = p.slice(1).trim();
      if (!v) throw new AppError("bad_request", `过滤 DSL 语法错误：${label} 的排除项不能为空`);
      exclude.push(v);
    } else {
      include.push(p);
    }
  }
  return { include, exclude };
}

function parseRiskInt(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 3) {
    throw new AppError("bad_request", `过滤 DSL 语法错误：风险等级必须是 0..3 的整数（收到 "${raw}"）`);
  }
  return n;
}

/** 解析过滤 DSL 文本为规范 AST；语法不合法时抛 AppError("bad_request")。 */
export function parseWebhookFilterDsl(rawDsl: string): WebhookFilterAst {
  const trimmed = rawDsl.trim();
  if (!trimmed) return {};

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  const ast: WebhookFilterAst = {};

  for (const tok of tokens) {
    const riskCmp = /^risk(>=|<=|>|<|=)(\d+)$/.exec(tok);
    if (riskCmp) {
      const op = riskCmp[1]!;
      const val = parseRiskInt(riskCmp[2]!);
      if (op === ">=") ast.minRisk = Math.max(ast.minRisk ?? 0, val);
      else if (op === ">") ast.minRisk = Math.max(ast.minRisk ?? 0, Math.min(3, val + 1));
      else if (op === "<=") ast.maxRisk = Math.min(ast.maxRisk ?? 3, val);
      else if (op === "<") ast.maxRisk = Math.min(ast.maxRisk ?? 3, Math.max(0, val - 1));
      else if (op === "=") ast.riskValues = [...new Set([...(ast.riskValues ?? []), val])];
      continue;
    }

    const colonIdx = tok.indexOf(":");
    if (colonIdx <= 0) {
      throw new AppError(
        "bad_request",
        `过滤 DSL 语法错误：无法识别子句 "${tok}"（支持 space: / node: / type: / op: / risk>= / actor: / status:）`,
      );
    }
    const key = tok.slice(0, colonIdx).toLowerCase();
    const valRaw = tok.slice(colonIdx + 1);

    switch (key) {
      case "space": {
        const { include, exclude } = splitList(valRaw, "space");
        if (include.length) ast.spaces = [...new Set([...(ast.spaces ?? []), ...include])];
        if (exclude.length) ast.excludeSpaces = [...new Set([...(ast.excludeSpaces ?? []), ...exclude])];
        break;
      }
      case "node": {
        const { include, exclude } = splitList(valRaw, "node");
        if (include.length) ast.nodes = [...new Set([...(ast.nodes ?? []), ...include])];
        if (exclude.length) ast.excludeNodes = [...new Set([...(ast.excludeNodes ?? []), ...exclude])];
        break;
      }
      case "type": {
        const { include, exclude } = splitList(valRaw, "type");
        for (const t of [...include, ...exclude]) {
          if (!VALID_NODE_TYPES.has(t)) {
            throw new AppError(
              "bad_request",
              `过滤 DSL 语法错误：未知节点类型 "${t}"（可选 doc, collection, record, folder, view, file）`,
            );
          }
        }
        if (include.length) ast.nodeTypes = [...new Set([...(ast.nodeTypes ?? []), ...include])];
        if (exclude.length) ast.excludeNodeTypes = [...new Set([...(ast.excludeNodeTypes ?? []), ...exclude])];
        break;
      }
      case "op": {
        const { include, exclude } = splitList(valRaw, "op");
        for (const p of [...include, ...exclude]) {
          if (!/^[a-zA-Z0-9_.*]+$/.test(p)) {
            throw new AppError("bad_request", `过滤 DSL 语法错误：非法操作匹配模式 "${p}"`);
          }
        }
        if (include.length) ast.ops = [...new Set([...(ast.ops ?? []), ...include])];
        if (exclude.length) ast.excludeOps = [...new Set([...(ast.excludeOps ?? []), ...exclude])];
        break;
      }
      case "risk": {
        const parts = valRaw.split(",").map((s) => s.trim()).filter(Boolean);
        if (parts.length === 0) throw new AppError("bad_request", "过滤 DSL 语法错误：risk 不能为空");
        const nums = parts.map(parseRiskInt);
        ast.riskValues = [...new Set([...(ast.riskValues ?? []), ...nums])];
        break;
      }
      case "actor": {
        const parts = valRaw.split(",").map((s) => s.trim()).filter(Boolean);
        if (parts.length === 0) throw new AppError("bad_request", "过滤 DSL 语法错误：actor 不能为空");
        for (const p of parts) {
          if (VALID_ACTOR_KINDS.has(p)) {
            ast.actorKinds = [
              ...new Set([...(ast.actorKinds ?? []), p as "human" | "agent" | "service"]),
            ];
          } else {
            const id = p.startsWith("principal:") ? p.slice("principal:".length) : p;
            if (!id) throw new AppError("bad_request", "过滤 DSL 语法错误：actor 主体 ID 不能为空");
            ast.actorIds = [...new Set([...(ast.actorIds ?? []), id])];
          }
        }
        break;
      }
      case "status": {
        const parts = valRaw.split(",").map((s) => s.trim()).filter(Boolean);
        if (parts.length === 0) throw new AppError("bad_request", "过滤 DSL 语法错误：status 不能为空");
        for (const s of parts) {
          if (!VALID_STATUSES.has(s)) {
            throw new AppError(
              "bad_request",
              `过滤 DSL 语法错误：未知变更状态 "${s}"（可选 applied, pending_approval, rejected, reverted, *）`,
            );
          }
        }
        ast.statuses = [...new Set([...(ast.statuses ?? []), ...parts])];
        break;
      }
      default:
        throw new AppError(
          "bad_request",
          `过滤 DSL 语法错误：未知过滤键 "${key}"（支持 space / node / type / op / risk / actor / status）`,
        );
    }
  }

  if (ast.minRisk !== undefined && ast.maxRisk !== undefined && ast.minRisk > ast.maxRisk) {
    throw new AppError("bad_request", `过滤 DSL 语法错误：最低风险 L${ast.minRisk} 大于最高风险 L${ast.maxRisk}`);
  }

  return ast;
}

/** 别名导出：校验并编译过滤 DSL，供 Webhook 与声明式自动化规则共用。 */
export const compileWebhookFilter = parseWebhookFilterDsl;

function matchOpPattern(pattern: string, op: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) {
    return op.startsWith(pattern.slice(0, -1));
  }
  return op === pattern;
}

/** 判定一条 outbox 事件是否命中编译后的过滤 AST。 */
export function matchesWebhookFilter(ast: WebhookFilterAst, ev: OutboxEventCandidate): boolean {
  // 默认只投递已生效（applied）事件，除非显式指定 status
  const statuses = ast.statuses && ast.statuses.length > 0 ? ast.statuses : ["applied"];
  if (!statuses.includes("*") && !statuses.includes(ev.changeStatus)) {
    return false;
  }

  if (ast.excludeSpaces?.length && ev.spaceId && ast.excludeSpaces.includes(ev.spaceId)) {
    return false;
  }
  if (ast.spaces?.length) {
    if (!ev.spaceId || !ast.spaces.includes(ev.spaceId)) return false;
  }

  if (ast.excludeNodes?.length && ev.nodeId && ast.excludeNodes.includes(ev.nodeId)) {
    return false;
  }
  if (ast.nodes?.length) {
    if (!ev.nodeId || !ast.nodes.includes(ev.nodeId)) return false;
  }

  if (ast.excludeNodeTypes?.length && ev.nodeType && ast.excludeNodeTypes.includes(ev.nodeType)) {
    return false;
  }
  if (ast.nodeTypes?.length) {
    if (!ev.nodeType || !ast.nodeTypes.includes(ev.nodeType)) return false;
  }

  if (ast.excludeOps?.length && ast.excludeOps.some((p) => matchOpPattern(p, ev.op))) {
    return false;
  }
  if (ast.ops?.length && !ast.ops.some((p) => matchOpPattern(p, ev.op))) {
    return false;
  }

  if (ast.minRisk !== undefined && ev.riskClass < ast.minRisk) return false;
  if (ast.maxRisk !== undefined && ev.riskClass > ast.maxRisk) return false;
  if (ast.riskValues?.length && !ast.riskValues.includes(ev.riskClass)) return false;

  if (ast.actorKinds?.length || ast.actorIds?.length) {
    const kindHit = ast.actorKinds?.includes(ev.actorKind as "human" | "agent" | "service") ?? false;
    const idHit = ast.actorIds?.includes(ev.actorId) ?? false;
    if (!kindHit && !idHit) return false;
  }

  return true;
}

const NODE_TYPE_LABELS: Record<string, string> = {
  doc: "文档",
  collection: "集合",
  record: "记录",
  folder: "目录",
  view: "视图",
  file: "文件",
};

const ACTOR_KIND_LABELS: Record<string, string> = {
  agent: "Agent",
  human: "人类成员",
  service: "服务账号",
};

/** 生成中文可读摘要，供前端订阅卡片与表单实时提示。 */
export function describeWebhookFilter(ast: WebhookFilterAst): string {
  const parts: string[] = [];
  if (ast.spaces?.length) parts.push(`限定 ${ast.spaces.length} 个空间`);
  if (ast.excludeSpaces?.length) parts.push(`排除 ${ast.excludeSpaces.length} 个空间`);
  if (ast.nodes?.length) parts.push(`限定 ${ast.nodes.length} 个节点`);
  if (ast.nodeTypes?.length) {
    parts.push(`类型：${ast.nodeTypes.map((t) => NODE_TYPE_LABELS[t] ?? t).join(" / ")}`);
  }
  if (ast.excludeNodeTypes?.length) {
    parts.push(`不含类型：${ast.excludeNodeTypes.map((t) => NODE_TYPE_LABELS[t] ?? t).join(" / ")}`);
  }
  if (ast.ops?.length) parts.push(`操作：${ast.ops.join(", ")}`);
  if (ast.excludeOps?.length) parts.push(`排除操作：${ast.excludeOps.join(", ")}`);
  if (ast.riskValues?.length) {
    parts.push(`风险：${ast.riskValues.map((r) => `L${r}`).join("/")}`);
  } else if (ast.minRisk !== undefined && ast.maxRisk !== undefined) {
    parts.push(`风险：L${ast.minRisk}–L${ast.maxRisk}`);
  } else if (ast.minRisk !== undefined) {
    parts.push(`风险 ≥ L${ast.minRisk}`);
  } else if (ast.maxRisk !== undefined) {
    parts.push(`风险 ≤ L${ast.maxRisk}`);
  }
  if (ast.actorKinds?.length) {
    parts.push(`主体：${ast.actorKinds.map((k) => ACTOR_KIND_LABELS[k] ?? k).join(" / ")}`);
  }
  if (ast.actorIds?.length) parts.push(`指定主体 ${ast.actorIds.length} 个`);
  if (ast.statuses?.length && !(ast.statuses.length === 1 && ast.statuses[0] === "applied")) {
    parts.push(`状态：${ast.statuses.join(", ")}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "工作空间全部已生效变更";
}
