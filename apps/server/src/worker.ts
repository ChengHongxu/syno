import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { createPool, migrate, setWorkspaceContext, tx, type PrincipalRow } from "@syno/db";
import {
  createEmbeddingProvider,
  evaluateAutomationsForOutboxEvent,
  OperationRegistry,
  processOutboxBatch,
  recordChange,
  syncPendingNodeEmbeddings,
  type EmbeddingProviderLike,
  type OpContext,
} from "@syno/operations";
import { ulid } from "@syno/shared";
import { loadConfig } from "./config.js";
import { loadEnv } from "./env.js";

export interface SweepExpiredResult {
  workspaces: number;
  sweptNodes: number;
}

/**
 * 定时巡检所有工作空间中 review_due_at 已到期且尚未标记为 stale 的节点：
 * - 统一降级 review_state = 'stale'（涵盖 verified / unverified / draft 等全部非 stale 状态）
 * - 为每个过期节点记录 `node.expiredStale` 审计变更并写入事务性 `outbox_events`
 */
export async function sweepAllExpiredNodesWithOutbox(pool: Pool): Promise<SweepExpiredResult> {
  const wsRes = await tx(pool, async (c) => {
    await c.query("select set_config('app.rls_bypass', 'on', true)");
    return c.query<{ workspace_id: string }>(
      `select distinct workspace_id
         from nodes
        where deleted_at is null
          and review_state <> 'stale'
          and review_due_at is not null
          and review_due_at <= now()`,
    );
  });
  if (wsRes.rows.length === 0) {
    return { workspaces: 0, sweptNodes: 0 };
  }

  let totalSwept = 0;
  for (const wsRow of wsRes.rows) {
    const workspaceId = wsRow.workspace_id;
    const count = await tx(pool, async (c) => {
      await setWorkspaceContext(c, workspaceId);
      const swept = await c.query<{
        id: string;
        space_id: string;
        type: string;
        title: string;
        updated_by: string | null;
        created_by: string | null;
      }>(
        `update nodes
            set review_state = 'stale',
                stale_reason = coalesce(stale_reason, 'review_due_at_expired')
          where workspace_id = $1
            and deleted_at is null
            and review_state <> 'stale'
            and review_due_at is not null
            and review_due_at <= now()
          returning id, space_id, type, title, updated_by, created_by`,
        [workspaceId],
      );
      if (swept.rows.length === 0) return 0;

      const candidateIds = [
        ...new Set(
          swept.rows
            .flatMap((n) => [n.updated_by, n.created_by])
            .filter((x): x is string => typeof x === "string" && x.length > 0),
        ),
      ];
      const principalById = new Map<string, PrincipalRow>();
      if (candidateIds.length > 0) {
        const pRes = await c.query<PrincipalRow>(
          `select * from principals
            where workspace_id = $1 and id = any($2::text[])`,
          [workspaceId, candidateIds],
        );
        for (const p of pRes.rows) {
          principalById.set(p.id, p);
        }
      }

      const fallbackRes = await c.query<PrincipalRow>(
        `select * from principals
          where workspace_id = $1
          order by case kind when 'service' then 0 when 'human' then 1 else 2 end, created_at asc
          limit 1`,
        [workspaceId],
      );
      const fallbackPrincipal = fallbackRes.rows[0] ?? null;

      for (const node of swept.rows) {
        const actor =
          (node.updated_by ? principalById.get(node.updated_by) : undefined) ??
          (node.created_by ? principalById.get(node.created_by) : undefined) ??
          fallbackPrincipal;
        if (!actor) continue;

        const auditCtx: OpContext = {
          principal: actor,
          credentialId: null,
          sessionId: null,
          pool,
          traceId: ulid(),
          audit: { audited: false },
        };
        await recordChange(c, auditCtx, {
          op: "node.expiredStale",
          riskClass: 1,
          nodeId: node.id,
          payload: {
            nodeId: node.id,
            spaceId: node.space_id,
            type: node.type,
            title: node.title,
            reason: "review_due_at_expired",
          },
          inverse: null,
        });
      }

      return swept.rows.length;
    });
    totalSwept += count;
  }

  return { workspaces: wsRes.rows.length, sweptNodes: totalSwept };
}

export interface WorkerOptions {
  registry?: OperationRegistry;
  outboxIntervalMs?: number;
  outboxBatchSize?: number;
  sweepIntervalMs?: number;
  embeddingProvider?: EmbeddingProviderLike | null;
  embeddingIntervalMs?: number;
  embeddingBatchSize?: number;
  onError?: (task: string, err: unknown) => void;
}

export interface SynoWorker {
  runOutboxOnce: () => Promise<void>;
  runSweepOnce: () => Promise<SweepExpiredResult>;
  runEmbeddingOnce: () => Promise<void>;
  start: () => void;
  stop: () => Promise<void>;
}

/**
 * 构建后台 Worker 实例（负责 Outbox Webhook 投递、知识到期巡检、可选向量索引同步）。
 * 可独立运行（`pnpm --filter @syno/server worker`），也可在测试中按需单步触发。
 */
export function createWorker(pool: Pool, opts: WorkerOptions = {}): SynoWorker {
  const registry = opts.registry ?? new OperationRegistry();
  const outboxIntervalMs = Math.max(500, opts.outboxIntervalMs ?? 2000);
  const outboxBatchSize = Math.max(1, opts.outboxBatchSize ?? 50);
  const sweepIntervalMs = Math.max(5_000, opts.sweepIntervalMs ?? 10 * 60 * 1000);
  const embeddingProvider = opts.embeddingProvider ?? null;
  const embeddingIntervalMs = Math.max(1000, opts.embeddingIntervalMs ?? 5000);
  const embeddingBatchSize = Math.max(1, opts.embeddingBatchSize ?? 24);
  const onError =
    opts.onError ??
    ((task: string, err: unknown) => {
      console.error(`[syno-worker] ${task} failed:`, err);
    });

  let outboxBusy = false;
  let sweepBusy = false;
  let embedBusy = false;
  let stopping = false;

  const inflight = new Set<Promise<unknown>>();
  let outboxTimer: NodeJS.Timeout | null = null;
  let sweepTimer: NodeJS.Timeout | null = null;
  let embedTimer: NodeJS.Timeout | null = null;

  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.add(p);
    void p.then(() => inflight.delete(p), () => inflight.delete(p));
    return p;
  };

  const runOutboxOnce = async (): Promise<void> => {
    if (outboxBusy || stopping) return;
    outboxBusy = true;
    try {
      await track(processOutboxBatch(pool, outboxBatchSize, {
        deliverySweepIntervalMs: 15_000,
        onEvent: async (event) => { await evaluateAutomationsForOutboxEvent(pool, registry, event); },
      }));
      await track(evaluateAutomationsForOutboxEvent(pool, registry, null));
    } catch (err) {
      onError("outbox", err);
    } finally {
      outboxBusy = false;
    }
  };

  const runSweepOnce = async (): Promise<SweepExpiredResult> => {
    if (sweepBusy || stopping) return { workspaces: 0, sweptNodes: 0 };
    sweepBusy = true;
    try {
      const res = await track(sweepAllExpiredNodesWithOutbox(pool));
      if (res.sweptNodes > 0) {
        void runOutboxOnce();
      }
      return res;
    } catch (err) {
      onError("stale-sweep", err);
      return { workspaces: 0, sweptNodes: 0 };
    } finally {
      sweepBusy = false;
    }
  };

  const runEmbeddingOnce = async (): Promise<void> => {
    if (!embeddingProvider || embedBusy || stopping) return;
    embedBusy = true;
    try {
      await track(syncPendingNodeEmbeddings(pool, embeddingProvider, { limit: embeddingBatchSize }));
    } catch (err) {
      onError("embedding-sync", err);
    } finally {
      embedBusy = false;
    }
  };

  const start = () => {
    if (outboxTimer || sweepTimer || embedTimer) return;
    stopping = false;

    outboxTimer = setInterval(() => {
      void runOutboxOnce();
    }, outboxIntervalMs);
    outboxTimer.unref();

    sweepTimer = setInterval(() => {
      void runSweepOnce();
    }, sweepIntervalMs);
    sweepTimer.unref();

    if (embeddingProvider) {
      embedTimer = setInterval(() => {
        void runEmbeddingOnce();
      }, embeddingIntervalMs);
      embedTimer.unref();
    }

    // 启动即执行一次巡检，避免首次等待完整周期
    void runOutboxOnce();
    void runSweepOnce();
    if (embeddingProvider) {
      void runEmbeddingOnce();
    }
  };

  const stop = async () => {
    stopping = true;
    if (outboxTimer) {
      clearInterval(outboxTimer);
      outboxTimer = null;
    }
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
    if (embedTimer) {
      clearInterval(embedTimer);
      embedTimer = null;
    }
    if (inflight.size > 0) {
      await Promise.allSettled([...inflight]);
    }
  };

  return {
    runOutboxOnce,
    runSweepOnce,
    runEmbeddingOnce,
    start,
    stop,
  };
}

export async function startStandaloneWorker(): Promise<void> {
  loadEnv();
  const cfg = loadConfig();
  if (process.env.SYNO_AUTO_MIGRATE === "true") {
    await migrate(cfg.databaseUrl);
  }

  const pool = createPool(cfg.databaseUrl);
  const embeddingProvider = cfg.embedding ? createEmbeddingProvider(cfg.embedding) : null;
  const outboxIntervalMs = Number(process.env.SYNO_OUTBOX_INTERVAL_MS ?? 2000);
  const sweepIntervalMs = Number(process.env.SYNO_SWEEP_INTERVAL_MS ?? 10 * 60 * 1000);
  const embeddingIntervalMs = Math.max(1000, cfg.embedding?.syncIntervalMs ?? 5000);

  const worker = createWorker(pool, {
    outboxIntervalMs: Number.isFinite(outboxIntervalMs) ? outboxIntervalMs : 2000,
    sweepIntervalMs: Number.isFinite(sweepIntervalMs) ? sweepIntervalMs : 10 * 60 * 1000,
    embeddingProvider,
    embeddingIntervalMs,
  });

  // 保持事件循环存活直至收到退出信号
  const keepalive = setInterval(() => {}, 60_000);

  worker.start();
  console.log(
    `syno worker started (outbox=${outboxIntervalMs}ms, sweep=${sweepIntervalMs}ms, embedding=${embeddingProvider ? embeddingProvider.model : "disabled"})`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`syno worker received ${signal}, shutting down gracefully...`);
    clearInterval(keepalive);
    await worker.stop();
    await pool.end();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

const isDirectMain =
  typeof process.argv[1] === "string" &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectMain) {
  startStandaloneWorker().catch((err) => {
    console.error("[syno-worker] fatal startup error:", err);
    process.exit(1);
  });
}
