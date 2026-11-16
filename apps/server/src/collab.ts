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
import { Hocuspocus, type onAuthenticatePayload, type onLoadDocumentPayload, type onStoreDocumentPayload } from "@hocuspocus/server";
import * as Y from "yjs";
import type { Schema } from "@tiptap/pm/model";
import { assertAccess, type OperationRegistry } from "@syno/operations";
import { tx } from "@syno/db";
import { dedupeTopLevelBlocks, seedClientId, treeToYDoc } from "@syno/editor";
import { isBlockTree, type BlockTree } from "@syno/blocks";
import { CollabStore, persistDocument } from "@syno/sync";
import type { Config } from "./config.js";
import { resolveBearer } from "./auth.js";

export interface CollabContext {
  principal: import("@syno/db").PrincipalRow;
  credentialId: string;
  nodeId: string;
  workspaceId: string;
}

export interface CollabDeps {
  pool: Pool;
  registry: OperationRegistry;
  schema: Schema;
}

export function createCollab(cfg: Config, deps: CollabDeps) {
  const store = new CollabStore(deps.pool);
  const debounce = cfg.collabDebounceMs;
  // 每次落库打一行，打字时每 2s 一条；默认静音，排查时再开
  const log = (...msg: unknown[]) => {
    if (cfg.collabVerbose) console.log("[collab]", ...msg);
  };

  const hocuspocus = new Hocuspocus<CollabContext>({
    name: "syno",
    quiet: true,
    debounce,
    maxDebounce: Math.max(debounce * 5, 10_000),
    // 未鉴权连接不允许无限排队
    maxUnauthenticatedQueueSize: 1024 * 1024,
    maxUnauthenticatedQueueMessages: 200,

    async onAuthenticate({ token, requestHeaders, requestParameters }: onAuthenticatePayload<CollabContext>) {
      const header = requestHeaders.get("authorization") ?? undefined;
      const bearer = token || requestParameters.get("token") || header?.replace(/^Bearer\s+/i, "");
      const auth = await resolveBearer(deps.pool, `Bearer ${bearer ?? ""}`);
      if (!auth) throw new Error("unauthorized");

      // nodeId / workspaceId 在 onLoadDocument 里按 documentName 再核对一次：
      // 这里只确认「你是谁」，不确认「你能碰哪个文档」。
      return { principal: auth.principal, credentialId: auth.credentialId } as Partial<CollabContext>;
    },

    async onLoadDocument({ document, documentName, context }: onLoadDocumentPayload<CollabContext>) {
      const nodeId = parseDocName(documentName);
      const principal = context?.principal;
      if (!principal) throw new Error("unauthorized");

      // 权限与存在性都在这里判：连上管道不等于能读正文
      const meta = await tx(deps.pool, async (c) => {
        const res = await c.query<{
          workspace_id: string;
          type: string;
          deleted_at: Date | null;
          doc: unknown;
        }>("select workspace_id, type, deleted_at, doc from nodes where id = $1", [nodeId]);
        const row = res.rows[0];
        if (!row || row.deleted_at) return null;
        if (row.type !== "doc") throw new Error("only documents can be edited collaboratively");
        if (row.workspace_id !== principal.workspace_id) return null;
        await assertAccess(c, principal, "editor", { type: "node", id: nodeId });
        return row;
      });
      if (!meta) throw new Error("not found");

      try {
        const state = await store.load(principal.workspace_id, nodeId);
        if (state) {
          Y.applyUpdate(document, state);
          const removed = dedupeTopLevelBlocks(document);
          if (removed.length > 0) {
            console.warn(
              `[collab] ${nodeId} 的协作二进制里有 ${removed.length} 个重复块，已就地删除；` +
                "客户端镜像里的旧副本会随删除集一起失效",
            );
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
        // 首次协作：以存储里的块树为起点，块 ID 原样带进 Y.Doc。
        // clientID 由 nodeId 决定，二进制丢失后重播不会叠出第二份内容
        const tree: BlockTree = isBlockTree(meta.doc) ? meta.doc : { version: 1, root: [], blocks: {} };
        const seed = treeToYDoc(tree, deps.schema, { clientId: seedClientId(nodeId) });
        Y.applyUpdate(document, Y.encodeStateAsUpdate(seed));
        // 立刻落一次二进制：否则播种只活在内存里，第二个连上来的请求
        // 读不到这一行，会再播一次。固定 clientID 让重复播种无害，
        // 但没必要把这份临时的内容一直留到会话结束
        await store.store(
          principal.workspace_id,
          nodeId,
          Y.encodeStateAsUpdate(document),
          principal.id,
          null,
        );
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
      if (!principal) return;

      // 0) 内存里的这份可能已经被客户端镜像的旧副本污染过
      //    （见 dedupeTopLevelBlocks 的说明）。落库前先清掉，否则投影必抛
      const dropped = dedupeTopLevelBlocks(document);
      if (dropped.length > 0) {
        log(`dropped ${dropped.length} duplicate blocks in ${nodeId}`);
      }

      // 1) 二进制：只用于重连恢复
      await store.store(
        principal.workspace_id,
        nodeId,
        Y.encodeStateAsUpdate(document),
        principal.id,
        null,
      );

      // 2) 真相：投影回块树，走注册表写 nodes.doc + changes
      try {
        const r = await persistDocument(
          { pool: deps.pool, registry: deps.registry, schema: deps.schema },
          { nodeId, ydoc: document, principal, rationale: "协作编辑" },
        );
        if (r) {
          log(`persisted ${nodeId} +${r.added} -${r.removed} ~${r.changed} change=${r.changeId}`);
        }
        // 给这一篇文档的所有连接回一条回执。客户端只知道「WebSocket 连着」，
        // 不知道「刚才的输入已经进库了」——这两件事在状态栏里必须分开显示，
        // 否则用户看到「已同步」时其实还停在服务端内存里。
        // r 为 null 表示投影结果与库里的块树逐块一致（常见的是一次没人编辑的
        // 节流触发），那也算保存成功：不回执的话状态条会一直停在「保存中」
        document.broadcastStateless(
          JSON.stringify({ type: "persisted", nodeId, changeId: r?.changeId ?? null }),
        );
      } catch (e) {
        // 落库失败不能丢二进制：下次 store 或重连还能再投影
        log(`persist failed for ${nodeId}: ${(e as Error).message}`);
        // 失败也要说：客户端据此把状态条恢复到「已同步」而不是一直停在「保存中」
        document.broadcastStateless(
          JSON.stringify({ type: "persist-failed", nodeId, message: (e as Error).message }),
        );
      }
    },
  });

  const wss = new WebSocketServer({ noServer: true });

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

    async function close() {
    hocuspocus.flushPendingStores();
    for (const client of wss.clients) client.close(1001, "server shutting down");
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  return { hocuspocus, attach, close };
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

/** 供测试与运维：把待落库的协作态立刻写出，不等 debounce */
export async function flushCollab(ctx: { hocuspocus: Hocuspocus<CollabContext> }) {
  ctx.hocuspocus.flushPendingStores();
  // flush 同步触发异步 hook，给它一点时间跑完
  await new Promise((r) => setTimeout(r, 300));
}
