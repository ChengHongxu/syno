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
  IncomingMessage as CollabIncomingMessage,
  MessageType,
  type Document,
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
import { AppError, sha256Hex } from "@syno/shared";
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
import { CollabStore, CollabWriterRevoked, collabDocHash, collabWriterKey, persistDocument, revalidateCollabAccess } from "@syno/sync";
import type { Config } from "./config.js";
import { parseCookieValue, resolveBearer, SESSION_COOKIE_NAME, SESSION_PREFIX } from "./auth.js";

export type CollabReadOnlyReason =
  | "viewer-only"
  | "agent-read-only"
  | "block-write-restricted";

export interface CollabContext {
  principal: import("@syno/db").PrincipalRow;
  credentialId: string;
  actByPrincipal?: CollabContext["principal"] | null;
  sessionTokenHash?: string;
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

class CollabError extends Error {
  constructor(readonly reason: "syno:acl-denied" | "syno:auth-denied" | "syno:doc-load-error", message: string) {
    super(message);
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

  type ClientUpdate = { writer: CollabContext; update: Uint8Array };
  const pendingUpdates = new WeakMap<Y.Doc, ClientUpdate[]>();
  const recovering = new WeakMap<Y.Doc, Promise<void>>();
  const documentHashes = new WeakMap<Y.Doc, string>();
  const checkpoints = new WeakMap<Y.Doc, Uint8Array>();

  const checkAccess = (context: CollabContext, write = !context.readOnly) =>
    withReadClient(deps.pool, context.workspaceId, (client) =>
      revalidateCollabAccess(client, context, context.nodeId, write),
    );

  async function evictInvalidConnections(document: Document, validated?: CollabContext) {
    for (const connection of document.getConnections()) {
      const context = connection.context as CollabContext;
      if (context === validated) continue;
      try {
        await checkAccess(context);
      } catch (err) {
        if (!(err instanceof AppError) || err.code !== "forbidden") throw err;
        connection.close({ code: 4403, reason: err instanceof CollabWriterRevoked ? err.reason : "syno:acl-denied" });
      }
    }
  }

  async function resyncLiveDocFromDb(
    workspaceId: string,
    nodeId: string,
    liveDoc: Y.Doc,
  ): Promise<void> {
    const res = await withReadClient(deps.pool, workspaceId, (c) => c.query<{ doc: unknown; deleted_at: Date | null }>(
      "select doc, deleted_at from nodes where id = $1 and workspace_id = $2",
      [nodeId, workspaceId],
    ));
    const row = res.rows[0];
    const dbTree: BlockTree = row && !row.deleted_at && isBlockTree(row.doc) ? row.doc : { version: 1, root: [], blocks: {} };
    patchYDocIncremental(dbTree, deps.schema, liveDoc);
    documentHashes.set(liveDoc, collabDocHash(dbTree));
    checkpoints.set(liveDoc, Y.encodeStateAsUpdate(liveDoc));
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
      const bearer = (token || requestParameters.get("token") || header?.replace(/^Bearer\s+/i, ""))?.trim();
      const auth = await resolveBearer(
        deps.pool,
        bearer && bearer !== "cookie" ? `Bearer ${bearer}` : undefined,
        undefined,
        cookie,
      ).catch((error: unknown) => {
        if (error instanceof AppError && error.code === "forbidden") {
          throw new CollabError("syno:auth-denied", error.message);
        }
        throw error;
      });
      if (!auth) throw new CollabError("syno:auth-denied", "协作凭据无效");

      const nodeId = parseDocName(documentName);
      let readOnly = false;
      let readOnlyReason: CollabReadOnlyReason | null = null;
      const nodeMeta = await withReadClient(deps.pool, auth.principal.workspace_id, async (c) => {
        if (auth.principal.status !== "active") {
          throw new CollabError("syno:auth-denied", "主体已被暂停或吊销");
        }
        // 单次 SQL 同时取回节点元数据与 viewer / editor / owner 权限摘要，替代串联 2 次 assertAccess（8+ 查询）
        const summary = await resolveNodeAccessSummary(c, auth.principal, nodeId, deps.pool);
        if (!summary.exists || summary.deleted || summary.workspaceId !== auth.principal.workspace_id || !summary.canView) {
          throw new CollabError("syno:acl-denied", "需要有效的节点查看权限");
        }

        const { denyRead, denyWrite } = await loadEffectiveBlockRestrictions(c, auth.principal, nodeId, {
          knownHumanOwner: auth.principal.kind === "human" && summary.isOwner,
        });
        if (denyRead.size > 0) {
          throw new CollabError("syno:acl-denied", "当前页面包含对您隐藏的受限块，已停用全量协作流以保护块级隐私");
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

      const sessionToken = auth.authKind === "session"
        ? (bearer?.startsWith(SESSION_PREFIX) ? bearer : parseCookieValue(cookie, SESSION_COOKIE_NAME))
        : undefined;
      const context = {
        principal: auth.principal,
        actByPrincipal: auth.actByPrincipal,
        credentialId: auth.credentialId,
        nodeId,
        workspaceId: auth.principal.workspace_id,
        readOnly,
        readOnlyReason,
        nodeMeta,
        ...(sessionToken ? { sessionTokenHash: sha256Hex(sessionToken) } : {}),
      };
      await checkAccess(context);
      return context;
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

    async beforeHandleMessage({ document, context, update }) {
      const message = new CollabIncomingMessage(update);
      message.readVarString();
      const type = message.readVarUint();
      if (type === MessageType.Sync || type === MessageType.SyncReply) return;
      await recovering.get(document);
      await checkAccess(context);
    },

    async beforeSync({ document, context, type }) {
      await recovering.get(document);
      if (type === 1 || type === 2) await evictInvalidConnections(document, context);
      await recovering.get(document);
      await checkAccess(context);
    },

    async onLoadDocument({ document, documentName, context }: onLoadDocumentPayload<CollabContext>) {
      const nodeId = parseDocName(documentName);
      const principal = context?.principal;
      if (!principal) throw new CollabError("syno:auth-denied", "协作凭据无效");
      await checkAccess(context);
      document.on("update", (update: Uint8Array, origin: unknown) => {
        const writer = (origin as { source?: string; connection?: { context: CollabContext } } | null);
        if (writer?.source !== "connection" || !writer.connection) return;
        const updates = pendingUpdates.get(document) ?? [];
        updates.push({ writer: writer.connection.context, update });
        pendingUpdates.set(document, updates);
      });

      // 优先复用 onAuthenticate 阶段已校验的节点元数据，避免第 3 次 assertAccess 与提前 detoast 450KB nodes.doc
      let meta = context.nodeMeta ?? null;
      if (!meta) {
        meta = await withReadClient(deps.pool, principal.workspace_id, async (c) => {
          const summary = await resolveNodeAccessSummary(c, principal, nodeId, deps.pool);
          if (!summary.exists || summary.deleted || summary.workspaceId !== principal.workspace_id) {
            return null;
          }
          if (!summary.canView) {
            throw new CollabError("syno:acl-denied", "需要 viewer 权限");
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
        throw new CollabError("syno:acl-denied", "需要有效的节点查看权限");
      }
      if (meta.type !== "doc" && meta.type !== "record") {
        throw new CollabError("syno:doc-load-error", "该节点类型不支持协作编辑");
      }

      const loadDbTree = async (): Promise<BlockTree> => {
        const res = await withReadClient(deps.pool, principal.workspace_id, (c) => c.query<{ doc: unknown }>(
          "select doc from nodes where id = $1 and workspace_id = $2",
          [nodeId, principal.workspace_id],
        ));
        const raw = res.rows[0]?.doc;
        const tree = isBlockTree(raw) ? raw : { version: 1 as const, root: [], blocks: {} };
        documentHashes.set(document, collabDocHash(tree));
        return tree;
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
          // The CRDT state carries synchronization history. The persisted tree
          // determines the visible contents, including after an external edit.
          const dbTree = await loadDbTree();
          const currentTree = yDocToTree(document, deps.schema, { authorFallback: principal.id });
          const drift = diffTrees(currentTree, dbTree);
          if (drift.added.length > 0 || drift.removed.length > 0 || drift.changed.length > 0 ||
              currentTree.root.some((id, index) => dbTree.root[index] !== id)) {
            patchYDocIncremental(dbTree, deps.schema, document);
            needStore = true;
          }
          if (needStore && !context.readOnly) {
            await checkAccess(context);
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
        if (!context.readOnly) {
          await checkAccess(context);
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
        if (e instanceof CollabError || e instanceof CollabWriterRevoked) throw e;
        // 只在服务端日志里出现的错误，用户看到的就是一篇空白文档。
        // reason 会随拒绝消息发给客户端（onAuthenticationFailed），编辑器据此显示原因。
        const message = e instanceof Error ? e.message : String(e);
        console.error(`[collab] load failed for ${nodeId}: ${message}`);
        throw new CollabError("syno:doc-load-error", message);
      }
    },

    async afterLoadDocument({ document }) {
      checkpoints.set(document, Y.encodeStateAsUpdate(document));
    },

    async onStoreDocument({ document, documentName }: onStoreDocumentPayload<CollabContext>) {
      let updates = pendingUpdates.get(document) ?? [];
      const initialWriter = updates.at(-1)?.writer;
      const base = checkpoints.get(document);
      if (!initialWriter || !base) return;
      await recovering.get(document);
      const nodeId = parseDocName(documentName);
      pendingUpdates.delete(document);
      const expectedDocHash = documentHashes.get(document);
      const task = (async () => {
        let filtered = false;
        try {
          for (;;) {
            const writer = updates.at(-1)?.writer;
            if (!writer) {
              await resyncLiveDocFromDb(initialWriter.workspaceId, nodeId, document);
              return;
            }
            if (filtered) {
              const replay = new Y.Doc();
              try {
                Y.applyUpdate(replay, base);
                for (const { update } of updates) Y.applyUpdate(replay, update);
                // Independent updates integrate in the checkpoint even if another
                // writer was revoked. Unresolved dependencies stay out of the projection.
                const tree = yDocToTree(replay, deps.schema, { authorFallback: writer.principal.id });
                patchYDocIncremental(tree, deps.schema, document);
              } finally {
                replay.destroy();
              }
            }
            dedupeTopLevelBlocks(document);
            const snapshotUpdate = Y.encodeStateAsUpdate(document);
            const snapshotDoc = new Y.Doc();
            Y.applyUpdate(snapshotDoc, snapshotUpdate);
            try {
              const result = await persistDocument(
                { pool: deps.pool, registry: deps.registry, schema: deps.schema },
                { ...writer, nodeId, ydoc: snapshotDoc, snapshotUpdate, writers: updates.map((item) => item.writer), expectedDocHash },
              );
              if (result && !result.persisted) throw new AppError("conflict", result.proposal.message ?? "修改已送审");
              checkpoints.set(document, snapshotUpdate);
              if (result?.persisted) {
                documentHashes.set(document, result.docHash);
                deps.onDocPersisted?.(writer.workspaceId, nodeId);
              }
              document.broadcastStateless(JSON.stringify({ type: "persisted", nodeId, changeId: result?.changeId ?? null }));
              return;
            } catch (error) {
              let invalid = error instanceof CollabWriterRevoked ? error.writer : null;
              if (!invalid && error instanceof AppError && error.code === "forbidden") {
                try {
                  await checkAccess(writer);
                } catch (authError) {
                  if (!(authError instanceof CollabWriterRevoked)) throw authError;
                  invalid = authError.writer;
                }
              }
              if (!invalid) throw error;
              const invalidKey = collabWriterKey(invalid);
              for (const connection of document.getConnections()) {
                if (collabWriterKey(connection.context as CollabContext) === invalidKey) {
                  connection.close({ code: 4403, reason: error instanceof CollabWriterRevoked ? error.reason : "syno:acl-denied" });
                }
              }
              updates = updates.filter(({ writer }) => collabWriterKey(writer) !== invalidKey);
              filtered = true;
            } finally {
              snapshotDoc.destroy();
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(`persist failed for ${nodeId}: ${message}`);
          await resyncLiveDocFromDb(initialWriter.workspaceId, nodeId, document);
          document.broadcastStateless(JSON.stringify({ type: "persist-failed", nodeId, message }));
        }
      })().finally(() => recovering.delete(document));
      recovering.set(document, task);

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
   * 广播当前库内块树。没有在线连接时，下次加载会按库内块树修正二进制状态。
   */
  async function syncExternalDoc(
    workspaceId: string,
    nodeId: string,
    _rawDoc: unknown,
    editorId: string,
    meta?: ExternalDocUpdateMeta,
  ): Promise<void> {
    const liveDoc = hocuspocus.documents.get(nodeId);
    if (liveDoc) {
      await recovering.get(liveDoc);
      const refresh = (async () => {
        await evictInvalidConnections(liveDoc);
        await resyncLiveDocFromDb(workspaceId, nodeId, liveDoc);
        pendingUpdates.delete(liveDoc);
      })().finally(() => recovering.delete(liveDoc));
      recovering.set(liveDoc, refresh);
      await refresh;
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

  }

  function broadcastNodeStateless(nodeId: string, payload: unknown): void {
    const liveDoc = hocuspocus.documents.get(nodeId);
    if (liveDoc) {
      liveDoc.broadcastStateless(JSON.stringify(payload));
    }
  }

  let checking = false;
  const revokeTimer = setInterval(() => {
    if (checking) return;
    checking = true;
    void Promise.all([...hocuspocus.documents.values()].map((document) => evictInvalidConnections(document)))
      .catch((error) => log("collaboration access refresh failed", error))
      .finally(() => { checking = false; });
  }, 1000);
  revokeTimer.unref();

  async function close() {
    clearInterval(revokeTimer);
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
  if (!/^[0-9A-HJKMNP-TV-Z]{26}$/.test(name)) throw new CollabError("syno:acl-denied", "无效的协作文档 ID");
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
