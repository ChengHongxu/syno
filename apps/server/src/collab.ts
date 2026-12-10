/**
 * 协作层：Yjs over WebSocket。
 *
 * 三条边界，和 M1 的架构约定一一对应：
 * 1. 单端口。Hocuspocus 不另起 HTTP 服务，挂到 Fastify 的 upgrade 事件上；
 *    路径固定 /collab，其余 upgrade 一律断开，避免变成任意 WebSocket 入口。
 * 2. 鉴权复用 PAT。WebSocket 握手没有 Authorization 头（浏览器不让设），
 *    所以 token 由第一条 auth 消息携带；服务端仍走同一个 resolveBearer。
 * 3. 落库不绕审计。onStoreDocument 只负责把二进制合进 node_collab，
 *    内容变更交给 persistDocument → OperationRegistry，和 REST/MCP 同一条通道。
 */
import { WebSocketServer, type WebSocket } from "ws";
import type { IncomingMessage } from "node:http";
import type { Server } from "node:http";
import type { Pool } from "pg";
import {
  Hocuspocus,
  type connectedPayload,
  type onAuthenticatePayload,
  type onLoadDocumentPayload,
  type onStoreDocumentPayload,
} from "@hocuspocus/server";
import * as Y from "yjs";
import type { Schema } from "@tiptap/pm/model";
import {
  loadEffectiveBlockRestrictions,
  resolveNodeAccessSummary,
  type ExternalDocUpdateMeta,
  type OperationRegistry,
} from "@syno/operations";
import { AppError } from "@syno/shared";
import { withReadClient } from "@syno/db";
import {
  dedupeTopLevelBlocks,
  migrateLegacyYDoc,
  patchYDocIncremental,
  seedClientId,
  treeToYDoc,
  yDocToTree,
} from "@syno/editor";
import { diffTrees, isBlockTree, type BlockTree } from "@syno/blocks";
import { CollabStore, persistDocument } from "@syno/sync";
import type { Config } from "./config.js";
import { resolveBearer } from "./auth.js";

export type CollabReadOnlyReason =
  | "viewer-only"
  | "agent-read-only"
  | "block-write-restricted";

export interface CollabContext {
  principal: import("@syno/db").PrincipalRow;
  credentialId: string;
  nodeId: string;
  workspaceId: string;
  readOnly: boolean;
  readOnlyReason: CollabReadOnlyReason | null;
  nodeMeta?: {
    workspaceId: string;
    type: string;
    deletedAt: Date | null;
    updatedAt: Date;
  };
}

function readOnlyReasonMessage(reason: CollabReadOnlyReason): string {
  switch (reason) {
    case "agent-read-only":
      return "Agent 仅支持只读订阅协作流；所有内容修改必须通过 OperationRegistry / patch_blocks 通道执行";
    case "block-write-restricted":
      return "当前页面包含对您设限的受保护块，实时协作已切换为只读模式；请通过受控块级更新通道修改未锁定块";
    case "viewer-only":
      return "当前账号仅具备查看权限，协作连接为只读模式";
  }
}

const pendingStoreWaiters = new WeakMap<Hocuspocus<CollabContext>, () => Promise<void>>();

export interface CollabDeps {
  pool: Pool;
  registry: OperationRegistry;
  schema: Schema;
  onDocPersisted?: (workspaceId: string, nodeId: string) => void;
}

export function createCollab(cfg: Config, deps: CollabDeps) {
  const store = new CollabStore(deps.pool);
  const debounce = cfg.collabDebounceMs;
  const activeStores = new Set<Promise<void>>();
  // 每次落库打一行，打字时每 2s 一条；默认静音，排查时再开
  const log = (...msg: unknown[]) => {
    if (cfg.collabVerbose) console.log("[collab]", ...msg);
  };

  async function canWriteCollabBinary(
    principal: CollabContext["principal"],
    nodeId: string,
  ): Promise<boolean> {
    if (principal.kind === "agent") return false;
    try {
      return await withReadClient(deps.pool, principal.workspace_id, async (c) => {
        const summary = await resolveNodeAccessSummary(c, principal, nodeId, deps.pool);
        if (!summary.canEdit) return false;
        const { denyRead, denyWrite } = await loadEffectiveBlockRestrictions(c, principal, nodeId, {
          knownHumanOwner: principal.kind === "human" && summary.isOwner,
        });
        return denyRead.size === 0 && denyWrite.size === 0;
      });
    } catch {
      return false;
    }
  }

  async function resyncLiveDocFromDb(
    workspaceId: string,
    nodeId: string,
    liveDoc: Y.Doc,
  ): Promise<void> {
    const res = await deps.pool.query<{ doc: unknown; deleted_at: Date | null }>(
      "select doc, deleted_at from nodes where id = $1 and workspace_id = $2",
      [nodeId, workspaceId],
    );
    const row = res.rows[0];
    if (!row || row.deleted_at) return;
    const dbTree: BlockTree = isBlockTree(row.doc) ? row.doc : { version: 1, root: [], blocks: {} };
    if (dbTree.root.length === 0) return;
    patchYDocIncremental(dbTree, deps.schema, liveDoc);
  }

  const hocuspocus = new Hocuspocus<CollabContext>({
    name: "syno",
    quiet: true,
    debounce,
    maxDebounce: Math.max(debounce * 5, 10_000),
    // 未鉴权连接不允许无限排队
    maxUnauthenticatedQueueSize: 1024 * 1024,
    maxUnauthenticatedQueueMessages: 200,

    async onAuthenticate({ documentName, token, requestHeaders, requestParameters, connectionConfig }: onAuthenticatePayload<CollabContext>) {
      const header = requestHeaders.get("authorization") ?? undefined;
      const cookie = requestHeaders.get("cookie") ?? undefined;
      const bearer = token || requestParameters.get("token") || header?.replace(/^Bearer\s+/i, "");
      const auth = await resolveBearer(
        deps.pool,
        bearer && bearer !== "cookie" ? `Bearer ${bearer}` : undefined,
        undefined,
        cookie,
      );
      if (!auth) throw new Error("unauthorized");

      const nodeId = parseDocName(documentName);
      let readOnly = false;
      let readOnlyReason: CollabReadOnlyReason | null = null;
      const nodeMeta = await withReadClient(deps.pool, auth.principal.workspace_id, async (c) => {
        if (auth.principal.status !== "active") {
          throw new AppError("forbidden", "主体已被暂停或吊销");
        }
        // 单次 SQL 同时取回节点元数据与 viewer / editor / owner 权限摘要，替代串联 2 次 assertAccess（8+ 查询）
        const summary = await resolveNodeAccessSummary(c, auth.principal, nodeId, deps.pool);
        if (!summary.exists) throw new AppError("not_found", "节点不存在");
        if (summary.workspaceId !== auth.principal.workspace_id) {
          throw new AppError("forbidden", "跨工作空间访问被拒绝");
        }
        if (summary.deleted) throw new AppError("not_found", "节点已删除");
        if (!summary.canView) {
          throw new AppError("forbidden", "需要 viewer 权限");
        }

        const { denyRead, denyWrite } = await loadEffectiveBlockRestrictions(c, auth.principal, nodeId, {
          knownHumanOwner: auth.principal.kind === "human" && summary.isOwner,
        });
        if (denyRead.size > 0) {
          throw Object.assign(new Error("block-read-restricted"), {
            reason: "当前页面包含对您隐藏的受限块，已停用全量协作流以保护块级隐私",
          });
        }
        // P0-3：Agent 绝不允许经由 Yjs 通道直接写正文，防止绕过风险引擎、信任阶梯、提案审批与溯源标记。
        if (auth.principal.kind === "agent") {
          readOnly = true;
          readOnlyReason = "agent-read-only";
        } else if (!summary.canEdit) {
          readOnly = true;
          readOnlyReason = "viewer-only";
        } else if (denyWrite.size > 0) {
          // P0-3：存在块级 deny_write 约束时，强制 Yjs 连接只读，避免受限编辑者在 Y.Doc 侧投毒锁定块。
          readOnly = true;
          readOnlyReason = "block-write-restricted";
        }

        return {
          workspaceId: summary.workspaceId,
          type: summary.type!,
          deletedAt: null as Date | null,
          updatedAt: summary.updatedAt!,
        };
      });

      if (readOnly) {
        connectionConfig.readOnly = true;
      }

      return {
        principal: auth.principal,
        credentialId: auth.credentialId,
        nodeId,
        workspaceId: auth.principal.workspace_id,
        readOnly,
        readOnlyReason,
        nodeMeta,
      } as Partial<CollabContext>;
    },

    async connected({ connection, context }: connectedPayload<CollabContext>) {
      if (context?.readOnly && context.readOnlyReason) {
        connection.sendStateless(
          JSON.stringify({
            type: "collab-readonly",
            nodeId: context.nodeId,
            reason: context.readOnlyReason,
            message: readOnlyReasonMessage(context.readOnlyReason),
          }),
        );
      }
    },

    async onLoadDocument({ document, documentName, context }: onLoadDocumentPayload<CollabContext>) {
      const nodeId = parseDocName(documentName);
      const principal = context?.principal;
      if (!principal) throw new Error("unauthorized");

      // 优先复用 onAuthenticate 阶段已校验的节点元数据，避免第 3 次 assertAccess 与提前 detoast 450KB nodes.doc
      let meta = context.nodeMeta ?? null;
      if (!meta) {
        meta = await withReadClient(deps.pool, principal.workspace_id, async (c) => {
          const summary = await resolveNodeAccessSummary(c, principal, nodeId, deps.pool);
          if (!summary.exists || summary.deleted || summary.workspaceId !== principal.workspace_id) {
            return null;
          }
          if (!summary.canView) {
            throw new AppError("forbidden", "需要 viewer 权限");
          }
          return {
            workspaceId: summary.workspaceId,
            type: summary.type!,
            deletedAt: null as Date | null,
            updatedAt: summary.updatedAt!,
          };
        });
      }
      if (!meta || meta.deletedAt || meta.workspaceId !== principal.workspace_id) {
        throw new Error("not found");
      }
      if (meta.type !== "doc" && meta.type !== "record") {
        throw new Error("only documents and records can be edited collaboratively");
      }

      const loadDbTree = async (): Promise<BlockTree> => {
        const res = await deps.pool.query<{ doc: unknown }>(
          "select doc from nodes where id = $1 and workspace_id = $2",
          [nodeId, principal.workspace_id],
        );
        const raw = res.rows[0]?.doc;
        return isBlockTree(raw) ? raw : { version: 1, root: [], blocks: {} };
      };

      try {
        const collabMeta = await store.meta(principal.workspace_id, nodeId);
        if (collabMeta) {
          Y.applyUpdate(document, collabMeta.state);
          const removed = dedupeTopLevelBlocks(document);
          const migrated = migrateLegacyYDoc(document);
          let needStore = removed.length > 0 || migrated;
          if (removed.length > 0) {
            console.warn(
              `[collab] ${nodeId} 的协作二进制里有 ${removed.length} 个重复块，已就地删除；` +
                "客户端镜像里的旧副本会随删除集一起失效",
            );
          }
          // 若 nodes.doc 在协作会话外（如 MCP / REST / 会话回滚）发生过更新，
          // 此时才按需拉取 nodes.doc 并按块 ID 增量同步进既有 Y.Doc，稳态打开零 JSONB detoast。
          if (meta.updatedAt.getTime() > collabMeta.updatedAt.getTime() + 50) {
            const dbTree = await loadDbTree();
            const currentTree = yDocToTree(document, deps.schema, { authorFallback: principal.id });
            const drift = diffTrees(currentTree, dbTree);
            if (drift.added.length > 0 || drift.removed.length > 0 || drift.changed.length > 0) {
              patchYDocIncremental(dbTree, deps.schema, document);
              needStore = true;
            }
          }
          if (needStore && !context?.readOnly) {
            await store.store(
              principal.workspace_id,
              nodeId,
              Y.encodeStateAsUpdate(document),
              principal.id,
              null,
            );
          }
          return;
        }
        // 首次协作：仅在尚无 node_collab 记录时读取 nodes.doc 播种 Y.Doc
        const dbTree = await loadDbTree();
        // clientID 由 nodeId 决定，二进制丢失后重播不会叠出第二份内容
        const seed = treeToYDoc(dbTree, deps.schema, { clientId: seedClientId(nodeId) });
        Y.applyUpdate(document, Y.encodeStateAsUpdate(seed));
        // 仅可写连接落首次播种快照；只读连接（Agent / viewer / deny_write 受限者）不对 node_collab 产生写副作用
        if (!context?.readOnly) {
          await store.store(
            principal.workspace_id,
            nodeId,
            Y.encodeStateAsUpdate(document),
            principal.id,
            null,
          );
        }
        return document;
      } catch (e) {
        // 只在服务端日志里出现的错误，用户看到的就是一篇空白文档。
        // reason 会随拒绝消息发给客户端（onAuthenticationFailed），编辑器据此显示原因。
        const message = e instanceof Error ? e.message : String(e);
        console.error(`[collab] load failed for ${nodeId}: ${message}`);
        throw Object.assign(new Error(message), {
          reason: `文档内容无法在编辑器里打开：${message}。建议删除这篇文档后重新导入`,
        });
      }
    },

    async onStoreDocument({ document, documentName, lastContext }: onStoreDocumentPayload<CollabContext>) {
      const nodeId = parseDocName(documentName);
      const principal = lastContext?.principal;
      if (!principal || lastContext?.readOnly || principal.kind === "agent") return;

      const task = (async () => {
        // 0) 内存里的这份可能已经被客户端镜像的旧副本污染过
        //    （见 dedupeTopLevelBlocks 的说明）。落库前先清掉，否则投影必抛
        const dropped = dedupeTopLevelBlocks(document);
        if (dropped.length > 0) {
          log(`dropped ${dropped.length} duplicate blocks in ${nodeId}`);
        }

        // 1) 真相先行：先投影回块树并经由 OperationRegistry（ACL / deny_write / 风险引擎）校验落库，
        //    严禁在 persistDocument 成功前把未经校验的 Y.Doc 写入 node_collab。
        try {
          const r = await persistDocument(
            { pool: deps.pool, registry: deps.registry, schema: deps.schema },
            {
              nodeId,
              ydoc: document,
              principal,
              credentialId: lastContext?.credentialId ?? null,
              rationale: "协作编辑",
            },
          );

          if (r && !r.persisted) {
            // 写入被风险引擎分流为待审批提案：绝不写入 node_collab，并将活体 Y.Doc 回滚到库内真相
            log(`persist diverted to proposal ${r.proposal.id} for ${nodeId}`);
            await resyncLiveDocFromDb(principal.workspace_id, nodeId, document).catch((err) => {
              log(`resync after proposal diversion failed for ${nodeId}: ${(err as Error).message}`);
            });
            document.broadcastStateless(
              JSON.stringify({
                type: "persist-failed",
                nodeId,
                reason: "proposal_required",
                proposalId: r.proposal.id,
                message: r.proposal.message ?? "当前修改需要人工审批，已生成待审提案，画布已恢复至已保存版本",
              }),
            );
            return;
          }

          if (r && r.persisted) {
            log(`persisted ${nodeId} +${r.added} -${r.removed} ~${r.changed} change=${r.changeId}`);
            // 2) 二进制后落：仅在真相已成功落库后更新 node_collab，保证 updated_at 自然晚于 nodes.updated_at
            await store.store(
              principal.workspace_id,
              nodeId,
              Y.encodeStateAsUpdate(document),
              principal.id,
              null,
            );
            deps.onDocPersisted?.(principal.workspace_id, nodeId);
            document.broadcastStateless(
              JSON.stringify({ type: "persisted", nodeId, changeId: r.changeId }),
            );
            return;
          }

          // r === null 表示投影结果与库里的块树逐块一致（无内容/元数据变更）：
          // 仅在写者仍具备有效可写权限且无 deny_write 约束时推进 updated_at（免去重读重写 375KB 二进制）并回执 persisted。
          const authorized = await canWriteCollabBinary(principal, nodeId);
          if (!authorized) {
            log(`writer ${principal.id} not authorized to persist collab binary for ${nodeId}`);
            return;
          }
          const touched =
            dropped.length === 0
              ? await store.touchUpdatedAt(principal.workspace_id, nodeId)
              : false;
          if (!touched) {
            await store.store(
              principal.workspace_id,
              nodeId,
              Y.encodeStateAsUpdate(document),
              principal.id,
              null,
            );
          }
          document.broadcastStateless(
            JSON.stringify({ type: "persisted", nodeId, changeId: null }),
          );
        } catch (e) {
          // 落库失败（ACL 拒绝 / deny_write 拦截 / 空文档 / 结构非法等）：
          // 严禁覆盖 node_collab，将活体 Y.Doc 回滚至数据库真相，并通知客户端 persist-failed。
          const message = e instanceof Error ? e.message : String(e);
          log(`persist failed for ${nodeId}: ${message}`);
          await resyncLiveDocFromDb(principal.workspace_id, nodeId, document).catch((err) => {
            log(`resync after persist failure failed for ${nodeId}: ${(err as Error).message}`);
          });
          document.broadcastStateless(
            JSON.stringify({ type: "persist-failed", nodeId, message }),
          );
        }
      })();

      activeStores.add(task);
      try {
        await task;
      } finally {
        activeStores.delete(task);
      }
    },
  });

  async function waitForPendingStores(): Promise<void> {
    hocuspocus.flushPendingStores();
    // flushPendingStores 同步触发异步 onStoreDocument，让出一个宏任务确保所有任务进入 activeStores
    await new Promise((r) => setTimeout(r, 20));
    while (activeStores.size > 0) {
      await Promise.allSettled([...activeStores]);
    }
  }
  pendingStoreWaiters.set(hocuspocus, waitForPendingStores);

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: {
      threshold: 1024,
      zlibDeflateOptions: { level: 3 },
      concurrencyLimit: 10,
    },
  });

  function attach(server: Server) {
    server.on("upgrade", (request: IncomingMessage, socket, head) => {
      const url = new URL(request.url ?? "/", "http://localhost");
      if (url.pathname !== cfg.collabPath) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (client: WebSocket) => {
        // Hocuspocus 内部按 WHATWG Request 读取（headers.get / url），
        // Node 的 IncomingMessage 不满足这个契约，必须转一次。
        const connection = hocuspocus.handleConnection(
          client as never,
          toWebRequest(request) as never,
        );
        // handleConnection 只负责建连接对象；socket 事件要集成方自己接。
        // 漏了这三行，连接会「建成功但永远收不到消息」——最难查的那类。
        client.on("message", (data) => connection.handleMessage(toBytes(data)));
        client.on("close", (code, reason) =>
          connection.handleClose({ code, reason: reason.toString() }),
        );
        client.on("pong", () => connection.touch());
      });
    });
  }

  /**
   * 当 REST / MCP / 提案重放 / 会话回滚在协作通道外修改了 nodes.doc 时，
   * 立即把新块树合并进在线 Hocuspocus 房间或 node_collab，生成 Yjs 删除墓碑。
   */
  async function syncExternalDoc(
    workspaceId: string,
    nodeId: string,
    rawDoc: unknown,
    editorId: string,
    meta?: ExternalDocUpdateMeta,
  ): Promise<void> {
    const tree: BlockTree = isBlockTree(rawDoc) ? rawDoc : { version: 1, root: [], blocks: {} };
    const liveDoc = hocuspocus.documents.get(nodeId);
    if (liveDoc) {
      patchYDocIncremental(tree, deps.schema, liveDoc);
      await store.store(workspaceId, nodeId, Y.encodeStateAsUpdate(liveDoc), editorId, null);
      liveDoc.broadcastStateless(
        JSON.stringify({
          type: "external-doc-updated",
          nodeId,
          editorId,
          ...(meta?.editorKind ? { editorKind: meta.editorKind } : {}),
          ...(meta?.editorName ? { editorName: meta.editorName } : {}),
          ...(meta?.changeId ? { changeId: meta.changeId } : {}),
          ...(meta?.sessionId !== undefined ? { sessionId: meta.sessionId } : {}),
          ...(typeof meta?.touchedBlocks === "number" ? { touchedBlocks: meta.touchedBlocks } : {}),
          ...(meta?.rationale !== undefined ? { rationale: meta.rationale } : {}),
        }),
      );
      return;
    }
    const existing = await store.load(workspaceId, nodeId);
    if (existing) {
      const ydoc = new Y.Doc();
      Y.applyUpdate(ydoc, existing);
      patchYDocIncremental(tree, deps.schema, ydoc);
      await store.store(workspaceId, nodeId, Y.encodeStateAsUpdate(ydoc), editorId, null);
    }
  }

  function broadcastNodeStateless(nodeId: string, payload: unknown): void {
    const liveDoc = hocuspocus.documents.get(nodeId);
    if (liveDoc) {
      liveDoc.broadcastStateless(JSON.stringify(payload));
    }
  }

  async function close() {
    await waitForPendingStores();
    for (const client of wss.clients) client.close(1001, "server shutting down");
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  return { hocuspocus, attach, syncExternalDoc, broadcastNodeStateless, close };
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data as Buffer[]));
  return new Uint8Array(data as Buffer);
}

/**
 * Node IncomingMessage → WHATWG Request。
 * 只保留 Hocuspocus 用到的部分：URL、headers、method。
 */
function toWebRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") headers.set(key, value);
    else if (Array.isArray(value)) headers.set(key, value.join(", "));
  }
  const host = req.headers.host ?? "localhost";
  return new Request(`http://${host}${req.url ?? "/"}`, { method: req.method ?? "GET", headers });
}

/** 文档名就是节点 ID。前缀只是为了将来能区分 canvas 等别的协作类型。 */
export function docName(nodeId: string): string {
  return nodeId;
}

function parseDocName(name: string): string {
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(name)) throw new Error("invalid document name");
  return name;
}

/** 供测试与运维：把待落库的协作态立刻写出并等待所有落库任务完成 */
export async function flushCollab(ctx: { hocuspocus: Hocuspocus<CollabContext> }) {
  const waiter = pendingStoreWaiters.get(ctx.hocuspocus);
  if (waiter) {
    await waiter();
    return;
  }
  ctx.hocuspocus.flushPendingStores();
  await new Promise((r) => setTimeout(r, 300));
}
