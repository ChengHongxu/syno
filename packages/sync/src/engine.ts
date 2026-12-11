/**
 * 协作态的存取。Yjs 二进制只解决「重连恢复」，不承担历史。
 * 因此这里只有读/合并写两个动作，没有 schema 迁移、没有快照版本链——
 * 那些能力属于块树（node.doc + changes）。
 */
import { withReadClient, withWorkspaceClient } from "@syno/db";
import { AppError } from "@syno/shared";
import type { Pool } from "pg";
import * as Y from "yjs";

export interface CollabRow {
  state: Uint8Array;
  lastEditor: string | null;
  lastChangeSeq: string | null;
  updatedAt: Date;
}

export class CollabStore {
  constructor(private readonly pool: Pool) {}

  /** 读一个会话的二进制状态；不存在返回 null（新文档） */
  async load(workspaceId: string, nodeId: string): Promise<Uint8Array | null> {
    const res = await withReadClient(this.pool, workspaceId, (c) => c.query<{ state: Buffer }>(
      "select state from node_collab where node_id = $1 and workspace_id = $2",
      [nodeId, workspaceId],
    ));
    const buf = res.rows[0]?.state;
    return buf ? new Uint8Array(buf) : null;
  }

  /**
   * 合并写入。并发 store 同一文档时靠行锁串行化，
   * 避免两个请求各写一份都「成功」、实际丢掉对方的增量。
   */
  async store(
    workspaceId: string,
    nodeId: string,
    update: Uint8Array,
    lastEditor: string | null,
    lastChangeSeq: string | null,
  ): Promise<void> {
    await withWorkspaceClient(this.pool, workspaceId, async (client) => {
      // The node row serializes the first store too, before a node_collab row exists.
      const node = await client.query(
        "select id from nodes where id = $1 and workspace_id = $2 and deleted_at is null for update", [nodeId, workspaceId],
      );
      if (!node.rowCount) throw new AppError("not_found", "协作节点不存在");
      const res = await client.query<{ state: Buffer }>(
        "select state from node_collab where node_id = $1 for update",
        [nodeId],
      );
      const base = res.rows[0] ? new Uint8Array(res.rows[0].state) : null;
      const merged = base ? Y.mergeUpdates([base, update]) : update;
      await client.query(
        `insert into node_collab (node_id, workspace_id, state, last_editor, last_change_seq, updated_at)
         values ($1,$2,$3,$4,$5, now())
         on conflict (node_id) do update
           set state = excluded.state,
               last_editor = excluded.last_editor,
               last_change_seq = coalesce(excluded.last_change_seq, node_collab.last_change_seq),
               updated_at = now()`,
        [nodeId, workspaceId, Buffer.from(merged), lastEditor, lastChangeSeq],
      );
    });
  }

  /**
   * 仅推进 updated_at 时间戳，避免协作落库后再次编码并重写整份 Y.Doc 二进制。
   * 返回是否命中已有记录（未命中时调用方可回退至完整 store）。
   */
  async touchUpdatedAt(workspaceId: string, nodeId: string): Promise<boolean> {
    const res = await withWorkspaceClient(this.pool, workspaceId, (c) =>
      c.query("update node_collab set updated_at = now() where node_id = $1 and workspace_id = $2", [nodeId, workspaceId]),
    );
    return (res.rowCount ?? 0) > 0;
  }

  /** 只读诊断：某个节点的协作态元信息 */
  async meta(workspaceId: string, nodeId: string): Promise<CollabRow | null> {
    const res = await withReadClient(this.pool, workspaceId, (c) => c.query<{
      state: Buffer;
      last_editor: string | null;
      last_change_seq: string | null;
      updated_at: Date;
    }>(
      "select state, last_editor, last_change_seq, updated_at from node_collab where node_id = $1 and workspace_id = $2",
      [nodeId, workspaceId],
    ));
    const r = res.rows[0];
    if (!r) return null;
    return {
      state: new Uint8Array(r.state),
      lastEditor: r.last_editor,
      lastChangeSeq: r.last_change_seq,
      updatedAt: r.updated_at,
    };
  }
}
