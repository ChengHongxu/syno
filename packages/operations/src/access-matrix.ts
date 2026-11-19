import { AUTO_EXECUTE_THRESHOLD } from "./trust.js";
import {
  ALL_RELATIONS,
  expandSatisfiedRelations,
  pickPrimaryRelation,
  relationImplies,
  type ChainNodeMeta,
} from "./policy.js";
import type { Relation, TargetType } from "./types.js";

export interface GrantTuple {
  id: string;
  subject: string;
  relation: Relation;
  object: string;
  expiresAt: string | null;
  grantedBy: string;
  grantedByName: string;
  createdAt: string;
}

export interface MatrixPrincipal {
  id: string;
  kind: "human" | "agent" | "service";
  handle: string;
  displayName: string;
  ownerId: string | null;
  ownerName: string | null;
  agentKind: string | null;
  trustLevel: number;
  status: string;
}

export interface MatrixResource {
  object: string;
  type: TargetType;
  id: string;
  nodeType: string | null;
  title: string;
  parentObject: string | null;
  spaceId: string | null;
  depth: number;
  reviewState: string | null;
  viewerCanManage: boolean;
  viewerAllowedRelations: Relation[];
  explicitGrantCount: number;
}

export interface InheritedSourceInfo {
  object: string;
  type: TargetType;
  title: string;
  relation: Relation;
}

export interface MatrixCellSummary {
  directRelations: Relation[];
  directPrimary: Relation | null;
  directExpiresAt: string | null;
  effectiveRelations: Relation[];
  primaryRelation: Relation | null;
  source: "direct" | "inherited" | "both" | "none";
  inheritedFrom: InheritedSourceInfo | null;
  statusBlocked: boolean;
}

export interface InheritanceStep {
  object: string;
  type: TargetType;
  id: string;
  nodeType: string | null;
  title: string;
  reviewState: string | null;
  isTarget: boolean;
  grants: GrantTuple[];
  primaryGrantRelation: Relation | null;
  contributesEffective: boolean;
}

export type ActionDecision = "allow" | "propose" | "deny";

export type ActionKey =
  | "read"
  | "comment"
  | "write_low"
  | "write_mid"
  | "delete_high"
  | "approve"
  | "govern";

export interface ActionCapability {
  key: ActionKey;
  label: string;
  opsHint: string;
  requiredRelation: Relation;
  humanOnly: boolean;
  decision: ActionDecision;
  reason: string;
}

const RELATION_ZH: Record<Relation, string> = {
  viewer: "只读",
  commenter: "评论",
  approver: "审批者",
  editor: "编辑",
  publisher: "发布",
  owner: "所有者",
};

const TARGET_TYPE_ZH: Record<TargetType, string> = {
  workspace: "工作空间",
  space: "空间",
  node: "节点",
};

/**
 * 计算某个主体在给定继承链（nearestFirst: [target, ...ancestors]）上的有效权限与继承溯源。
 * 注意：即便 principal 处于 suspended，仍计算出链路上的授权结构以便管理员看清「恢复后有哪些权限」，
 * 同时将 statusBlocked 置为 true，在动作能力矩阵里全部拦截为 deny。
 */
export function computeInheritanceAccess(
  chainNearestFirst: readonly ChainNodeMeta[],
  grantsByObject: ReadonlyMap<string, readonly GrantTuple[]>,
  principalStatus: string,
): {
  summary: MatrixCellSummary;
  stepsRootFirst: InheritanceStep[];
} {
  const statusBlocked = principalStatus !== "active";
  if (chainNearestFirst.length === 0) {
    return {
      summary: {
        directRelations: [],
        directPrimary: null,
        directExpiresAt: null,
        effectiveRelations: [],
        primaryRelation: null,
        source: "none",
        inheritedFrom: null,
        statusBlocked,
      },
      stepsRootFirst: [],
    };
  }

  const targetMeta = chainNearestFirst[0]!;
  const directGrants = grantsByObject.get(targetMeta.object) ?? [];
  const directRelations = sortRelations(directGrants.map((g) => g.relation));
  const directPrimary = pickPrimaryRelation(directRelations);
  const directExpiresAt = pickEarliestExpiry(directGrants);

  // 上级链（不含当前节点）：从最近父级到最顶层工作空间
  const ancestorMetas = chainNearestFirst.slice(1);
  const ancestorRelations: Relation[] = [];
  let inheritedFrom: InheritedSourceInfo | null = null;

  for (const anc of ancestorMetas) {
    const ancGrants = grantsByObject.get(anc.object) ?? [];
    if (ancGrants.length === 0) continue;
    const ancRels = ancGrants.map((g) => g.relation);
    ancestorRelations.push(...ancRels);
    const ancPrimary = pickPrimaryRelation(ancRels);
    if (ancPrimary) {
      if (
        !inheritedFrom ||
        strictlyStrongerOrMoreSpecific(ancPrimary, inheritedFrom.relation)
      ) {
        inheritedFrom = {
          object: anc.object,
          type: anc.type,
          title: anc.title,
          relation: ancPrimary,
        };
      }
    }
  }

  const allGranted = [...directRelations, ...ancestorRelations];
  const effectiveRelations = expandSatisfiedRelations(allGranted);
  const primaryRelation = pickPrimaryRelation(effectiveRelations);

  let source: MatrixCellSummary["source"] = "none";
  if (allGranted.length === 0) {
    source = "none";
  } else if (directRelations.length > 0 && ancestorRelations.length === 0) {
    source = "direct";
  } else if (directRelations.length === 0 && ancestorRelations.length > 0) {
    source = "inherited";
  } else {
    // 同时存在本级显式与上级继承：若本级严格高于所有上级，则主关系由本级主导（direct），否则上级亦参与生效（both）
    const ancestorExpanded = expandSatisfiedRelations(ancestorRelations);
    const directStrictlyWins =
      directPrimary !== null &&
      !ancestorExpanded.includes(directPrimary);
    source = directStrictlyWins ? "direct" : "both";
  }

  // 生成自顶向下（workspace → space → 父目录 → 当前节点）的步骤列表，标注哪些层级对最终有效权限有贡献
  const rootFirstMetas = [...chainNearestFirst].reverse();
  const stepsRootFirst: InheritanceStep[] = rootFirstMetas.map((meta) => {
    const stepGrants = [...(grantsByObject.get(meta.object) ?? [])];
    const stepRels = stepGrants.map((g) => g.relation);
    const primaryGrantRelation = pickPrimaryRelation(stepRels);
    // 某一步被视为「贡献有效权限」，当且仅当它持有至少一个未被其他步骤严格覆盖的关系（或等于最终主关系）
    const contributesEffective =
      stepRels.length > 0 &&
      stepRels.some((r) => {
        if (r === primaryRelation) return true;
        return !effectiveRelations.some((eff) => eff !== r && relationImplies(eff, r));
      });

    return {
      object: meta.object,
      type: meta.type,
      id: meta.id,
      nodeType: meta.nodeType,
      title: meta.title,
      reviewState: meta.reviewState,
      isTarget: meta.object === targetMeta.object,
      grants: stepGrants,
      primaryGrantRelation,
      contributesEffective,
    };
  });

  return {
    summary: {
      directRelations,
      directPrimary,
      directExpiresAt,
      effectiveRelations,
      primaryRelation,
      source,
      inheritedFrom,
      statusBlocked,
    },
    stepsRootFirst,
  };
}

function strictlyStrongerOrMoreSpecific(candidate: Relation, existing: Relation): boolean {
  if (candidate === existing) return false;
  if (relationImplies(candidate, existing)) return true;
  if (relationImplies(existing, candidate)) return false;
  // commenter vs approver 同级：优先保留 approver
  return candidate === "approver";
}

function sortRelations(rels: readonly Relation[]): Relation[] {
  const set = new Set(rels);
  return ALL_RELATIONS.filter((r) => set.has(r));
}

function pickEarliestExpiry(grants: readonly GrantTuple[]): string | null {
  if (grants.length === 0) return null;
  // 若存在永久授权，则该关系不会因另一条临时授权过期而失效；仅当全部直接授权均带过期时间时展示最近过期时间
  if (grants.some((g) => g.expiresAt === null)) return null;
  const sorted = grants
    .map((g) => g.expiresAt!)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  return sorted[0] ?? null;
}

/**
 * 计算某个主体在目标资源上可赋予他人的关系列表（防提权 + Agent 治理硬约束）。
 */
export function computeManageableRelations(
  viewerKind: "human" | "agent" | "service",
  viewerStatus: string,
  viewerEffectiveRelations: readonly Relation[],
  viewerPrincipalId: string,
  targetPrincipal: Pick<MatrixPrincipal, "id" | "kind">,
): {
  canManage: boolean;
  allowedRelations: Relation[];
  disabledReason: string | null;
} {
  if (viewerKind === "agent") {
    return {
      canManage: false,
      allowedRelations: [],
      disabledReason: "Agent 不能修改权限授权",
    };
  }
  if (viewerStatus !== "active") {
    return {
      canManage: false,
      allowedRelations: [],
      disabledReason: "当前账号状态非活跃，无法变更权限",
    };
  }
  if (!viewerEffectiveRelations.includes("owner")) {
    return {
      canManage: false,
      allowedRelations: [],
      disabledReason: "仅该资源的所有者（或继承自上级的所有者）可变更授权",
    };
  }
  if (viewerPrincipalId === targetPrincipal.id) {
    return {
      canManage: false,
      allowedRelations: [],
      disabledReason: "不能修改或撤销自己的权限，避免误操作自锁",
    };
  }

  const allowedRelations = ALL_RELATIONS.filter((rel) => {
    if (!viewerEffectiveRelations.some((vr) => relationImplies(vr, rel))) return false;
    if (targetPrincipal.kind === "agent" && (rel === "owner" || rel === "approver")) {
      return false;
    }
    return true;
  });

  return {
    canManage: true,
    allowedRelations,
    disabledReason: null,
  };
}

/**
 * 结合有效授权关系、主体类型（Human / Agent）、信任阶梯等级与目标资源审阅状态（如 verified），
 * 生成 7 类真实平台动作的精确三态判定（直接执行 / 经提案审批 / 禁止）与原因说明。
 */
export function evaluateActionMatrix(params: {
  principal: Pick<MatrixPrincipal, "kind" | "status" | "trustLevel">;
  resource: Pick<ChainNodeMeta, "type" | "nodeType" | "reviewState" | "title">;
  cell: MatrixCellSummary;
}): ActionCapability[] {
  const { principal, resource, cell } = params;

  const baseDefs: readonly {
    key: ActionKey;
    label: string;
    opsHint: string;
    requiredRelation: Relation;
    humanOnly: boolean;
  }[] = [
    {
      key: "read",
      label: "读取与检索",
      opsHint: "查看页面、全文检索、读取集合记录与反向链接",
      requiredRelation: "viewer",
      humanOnly: false,
    },
    {
      key: "comment",
      label: "评论与提及",
      opsHint: "行内评论反馈、@提及工作空间成员",
      requiredRelation: "commenter",
      humanOnly: false,
    },
    {
      key: "write_low",
      label: "新建与低风险写入",
      opsHint: "新建子页面、新增集合记录（L1 可逆操作）",
      requiredRelation: "editor",
      humanOnly: false,
    },
    {
      key: "write_mid",
      label: "修改正文与结构",
      opsHint: "块级增删改、改字段值、改表头结构、移动目录（L2 操作）",
      requiredRelation: "editor",
      humanOnly: false,
    },
    {
      key: "delete_high",
      label: "删除节点与高危变更",
      opsHint: "删除文档或子树、删除含数据字段列（L3 高影响操作）",
      requiredRelation: "editor",
      humanOnly: false,
    },
    {
      key: "approve",
      label: "审批提案与复盘签署",
      opsHint: "批准/部分接受/驳回提案、标记页面已验证或完成过期复盘",
      requiredRelation: "approver",
      humanOnly: true,
    },
    {
      key: "govern",
      label: "权限治理与会话回滚",
      opsHint: "授予或撤销成员/Agent 权限、整批撤销 Agent 会话",
      requiredRelation: "owner",
      humanOnly: true,
    },
  ];

  if (cell.statusBlocked) {
    return baseDefs.map((d) => ({
      ...d,
      decision: "deny",
      reason: "主体处于「已暂停/已吊销」状态，运行期访问已被全局拦截",
    }));
  }

  const has = (r: Relation) => cell.effectiveRelations.includes(r);
  const currentRelText = cell.primaryRelation ? `「${RELATION_ZH[cell.primaryRelation]}」` : "「无权限」";
  const sourcePrefix =
    cell.source === "direct"
      ? `本级显式授予${currentRelText}`
      : cell.inheritedFrom
        ? `继承自「${TARGET_TYPE_ZH[cell.inheritedFrom.type]} · ${cell.inheritedFrom.title}」的「${RELATION_ZH[cell.inheritedFrom.relation]}」`
        : `持有${currentRelText}`;
  const isVerified = resource.reviewState === "verified";

  return baseDefs.map((d): ActionCapability => {
    switch (d.key) {
      case "read": {
        if (has("viewer")) {
          return {
            ...d,
            decision: "allow",
            reason: `${sourcePrefix}，可读取内容并在检索与目录树中可见`,
          };
        }
        return {
          ...d,
          decision: "deny",
          reason: "未获得只读或更高授权，目录、检索与反向链接中均不可见",
        };
      }

      case "comment": {
        if (has("commenter")) {
          return {
            ...d,
            decision: "allow",
            reason: `${sourcePrefix}，具备评论与 @提及互动能力`,
          };
        }
        if (has("approver")) {
          return {
            ...d,
            decision: "deny",
            reason: "当前仅持有「审批者」角色（职责与评论正交），需授予「评论」或「编辑」",
          };
        }
        return {
          ...d,
          decision: "deny",
          reason: `需要「评论」或「编辑」及以上权限（当前：${currentRelText}）`,
        };
      }

      case "write_low": {
        if (!has("editor")) {
          return {
            ...d,
            decision: "deny",
            reason: `需要「编辑」及以上权限（当前：${currentRelText}）`,
          };
        }
        if (principal.kind !== "agent") {
          return {
            ...d,
            decision: "allow",
            reason: `${sourcePrefix}，人类成员可直接创建文档与记录`,
          };
        }
        if (isVerified) {
          return {
            ...d,
            decision: "propose",
            reason: `${sourcePrefix}，但目标已标为「已验证」，风险引擎将写入抬升至 L3 送收件箱审批`,
          };
        }
        return {
          ...d,
          decision: "allow",
          reason: `${sourcePrefix}，Agent 可直接执行 L1 低风险可逆新建，带作者痕迹并支持按会话撤销`,
        };
      }

      case "write_mid": {
        if (!has("editor")) {
          return {
            ...d,
            decision: "deny",
            reason: `需要「编辑」及以上权限（当前：${currentRelText}）`,
          };
        }
        if (principal.kind !== "agent") {
          return {
            ...d,
            decision: "allow",
            reason: `${sourcePrefix}，人类成员可直接编辑正文、记录与目录结构`,
          };
        }
        if (isVerified) {
          return {
            ...d,
            decision: "propose",
            reason: `目标为「已验证」受保护资源，风险抬升至 L3，即便高信任 Agent 也必须经人工审批`,
          };
        }
        if (principal.trustLevel >= AUTO_EXECUTE_THRESHOLD) {
          return {
            ...d,
            decision: "allow",
            reason: `Agent 信任等级 L${principal.trustLevel}（≥ L${AUTO_EXECUTE_THRESHOLD}）可直接执行常规 L2 修改；触及敏感字段、高反链或批量删改时自动升 L3 送审`,
          };
        }
        return {
          ...d,
          decision: "propose",
          reason: `Agent 当前信任等级 L${principal.trustLevel}（未达 L${AUTO_EXECUTE_THRESHOLD} 自动执行线），L2 修改自动转为提案进入收件箱`,
        };
      }

      case "delete_high": {
        if (!has("editor")) {
          return {
            ...d,
            decision: "deny",
            reason: `需要「编辑」及以上权限（当前：${currentRelText}）`,
          };
        }
        if (principal.kind !== "agent") {
          return {
            ...d,
            decision: "allow",
            reason: `${sourcePrefix}，人类成员可执行删除与恢复（进入回收站并写入哈希审计链）`,
          };
        }
        return {
          ...d,
          decision: "propose",
          reason: "L3 高影响/不可逆操作受治理闸门硬性约束，任何信任等级的 Agent 一律转为提案待审",
        };
      }

      case "approve": {
        if (principal.kind === "agent") {
          return {
            ...d,
            decision: "deny",
            reason: "治理硬约束：Agent 不可审批提案或签署「已验证」知识复盘",
          };
        }
        if (has("approver")) {
          return {
            ...d,
            decision: "allow",
            reason: `${sourcePrefix}，可批准/部分接受/驳回 Agent 提案并签署过期复盘`,
          };
        }
        return {
          ...d,
          decision: "deny",
          reason: `需要「审批者」或「编辑」及以上权限（当前：${currentRelText}）`,
        };
      }

      case "govern": {
        if (principal.kind === "agent") {
          return {
            ...d,
            decision: "deny",
            reason: "治理硬约束：Agent 不可修改权限授权或发起会话回滚",
          };
        }
        if (has("owner")) {
          return {
            ...d,
            decision: "allow",
            reason: `${sourcePrefix}，可授予或收回本资源及下级权限、一键回滚 Agent 会话`,
          };
        }
        return {
          ...d,
          decision: "deny",
          reason: `仅「所有者」可变更权限与回滚会话（当前：${currentRelText}）`,
        };
      }
    }
  });
}
