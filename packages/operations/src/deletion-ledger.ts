import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { onTransactionCommit, type Classification, type Scope } from "@syno/db";
import { sha256Hex, ulid } from "@syno/shared";
import type { PoolClient } from "pg";
import { recordChange, scrubDeletedResourceArtifacts } from "./audit.js";
import { emitDomainEvent, loadDocumentEventTags, resourceRef, type ResourceKind } from "./domain-events.js";
import type { MemoryRow } from "./ops/memories.js";
import type { OpContext } from "./types.js";

type DeletionAccess = {
  spaceId?: string | null;
  visibility?: MemoryRow["visibility"] | null;
  ownerPrincipalId?: string | null;
  botPrincipalId?: string | null;
};

export type DeletionRecord = {
  workspaceId: string;
  resourceKind: ResourceKind;
  resourceId: string;
  deletionRef: string;
  revision: string;
  scope: Scope;
  classification: Classification;
  deletedBy: string;
  reason: string | null;
  deletedAt: Date | string;
  event?: { id: string; correlationId?: string; requestId?: string } | null;
} & DeletionAccess;

export async function listDeletedResources(c: PoolClient) {
  return (await c.query<DeletionRecord>(`select d.workspace_id as "workspaceId", d.resource_kind as "resourceKind",
    d.resource_id as "resourceId", d.deletion_ref as "deletionRef", d.deleted_revision as revision,
    d.scope, d.classification, d.space_id as "spaceId", d.visibility, d.owner_principal_id as "ownerPrincipalId",
    d.bot_principal_id as "botPrincipalId", d.deleted_by as "deletedBy", d.reason, d.deleted_at as "deletedAt",
    case when e.event_id is not null then jsonb_strip_nulls(jsonb_build_object(
      'id', e.event_id, 'correlationId', e.correlation_id, 'requestId', e.request_id)) end as event
    from deleted_resources d left join domain_events e on e.workspace_id = d.workspace_id and e.subject_ref = d.resource_ref
      and e.type = 'syno.resource.deleted' and e.data->>'deletion_ref' = d.deletion_ref
    order by d.workspace_id, d.resource_ref`)).rows;
}

export function defaultBackupsDir() {
  return resolve(process.env.SYNO_BACKUPS_DIR || fileURLToPath(new URL("../../../.data/backups", import.meta.url)));
}

export function deletionLedgerPath(explicit?: string) {
  return resolve(explicit || process.env.SYNO_DELETION_LEDGER_PATH || join(defaultBackupsDir(), "deletion-ledger.ndjson"));
}

const deletionKey = (row: DeletionRecord) => JSON.stringify([row.workspaceId, row.resourceKind, row.resourceId]);

function updatedLedgerEntry(record: DeletionRecord, previous: DeletionRecord | undefined) {
  if (!previous || BigInt(record.revision) > BigInt(previous.revision)) return record;
  if (record.deletionRef !== previous.deletionRef || record.revision !== previous.revision) return;
  const addsAccess = previous.visibility == null && record.visibility != null;
  const addsEvent = previous.event === undefined && record.event !== undefined;
  if (addsAccess || addsEvent) return { ...previous,
    ...(addsAccess ? { visibility: record.visibility, ownerPrincipalId: record.ownerPrincipalId,
      botPrincipalId: record.botPrincipalId, spaceId: record.spaceId } : {}),
    ...(addsEvent ? { event: record.event } : {}),
  };
}

export async function readDeletionLedger(path: string): Promise<DeletionRecord[]> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return contents.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as DeletionRecord);
}

export function deduplicateDeletions(records: DeletionRecord[]) {
  const entries = new Map<string, DeletionRecord>();
  for (const record of records) {
    const key = deletionKey(record);
    const updated = updatedLedgerEntry(record, entries.get(key));
    if (updated) entries.set(key, updated);
  }
  return [...entries.values()];
}

export async function appendDeletionLedger(path: string, records: DeletionRecord[]) {
  if (!records.length) return;
  await mkdir(dirname(path), { recursive: true });
  for (const record of records) {
    await appendFile(path, JSON.stringify(record) + "\n", { mode: 0o600, flush: true });
  }
}

export async function exportDeletionLedger(path: string, records: DeletionRecord[]) {
  const existing = new Map(deduplicateDeletions(await readDeletionLedger(path)).map((record) => [deletionKey(record), record]));
  const updates = records.flatMap((record) => updatedLedgerEntry(record, existing.get(deletionKey(record))) ?? []);
  await appendDeletionLedger(path, updates);
}

export async function upsertDeletedResource(c: PoolClient, record: DeletionRecord) {
  const row = await c.query(`insert into deleted_resources (workspace_id, resource_ref, resource_kind,
      resource_id, deletion_ref, deleted_revision, scope, classification, deleted_by, reason, deleted_at,
      space_id, visibility, owner_principal_id, bot_principal_id)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
    on conflict (workspace_id, resource_ref) do update set
      deletion_ref = excluded.deletion_ref, deleted_revision = excluded.deleted_revision,
      scope = excluded.scope, classification = excluded.classification, deleted_by = excluded.deleted_by,
      reason = excluded.reason, deleted_at = excluded.deleted_at, space_id = excluded.space_id,
      visibility = excluded.visibility, owner_principal_id = excluded.owner_principal_id, bot_principal_id = excluded.bot_principal_id,
      consumer_acks = case when deleted_resources.deletion_ref = excluded.deletion_ref
        then deleted_resources.consumer_acks else '{}'::jsonb end
    where excluded.deleted_revision > deleted_resources.deleted_revision
      or (excluded.deletion_ref = deleted_resources.deletion_ref and excluded.deleted_revision = deleted_resources.deleted_revision
        and deleted_resources.visibility is null and excluded.visibility is not null)`,
  [record.workspaceId, resourceRef(record.resourceKind, record.resourceId), record.resourceKind, record.resourceId, record.deletionRef,
    record.revision, record.scope, record.classification, record.deletedBy, record.reason, record.deletedAt, record.spaceId ?? null,
    record.visibility ?? null, record.ownerPrincipalId ?? null, record.botPrincipalId ?? null]);
  return Boolean(row.rowCount);
}

export async function eraseMemoryContent(c: PoolClient, workspaceId: string, memoryId: string) {
  await c.query("delete from memory_revisions where workspace_id = $1 and memory_id = $2", [workspaceId, memoryId]);
  // The ledger retains the ACL when a referenced principal or space is absent from the backup.
  await c.query(`update memories m set status = 'deleted', content = '', content_hash = $3, source_refs = '[]'::jsonb,
    semantic_key = null, confidence = null, review_reason = null, invalidation_reason = null,
    scope = d.scope, classification = d.classification,
    visibility = case when (d.visibility = 'bot' and bot.id is null) or (d.visibility = 'project' and s.id is null)
      then 'owner' else coalesce(d.visibility, m.visibility) end,
    owner_principal_id = coalesce(p.id, m.owner_principal_id),
    bot_principal_id = case when d.visibility is null then m.bot_principal_id else bot.id end,
    space_id = case when d.visibility is null then m.space_id else s.id end,
    deleted_at = d.deleted_at, updated_at = greatest(m.updated_at, d.deleted_at), revision = greatest(m.revision, d.deleted_revision)
    from deleted_resources d
    left join principals p on p.workspace_id = d.workspace_id and p.id = d.owner_principal_id
    left join principals bot on bot.workspace_id = d.workspace_id and bot.id = d.bot_principal_id
    left join spaces s on s.workspace_id = d.workspace_id and s.id = d.space_id
    where m.workspace_id = $1 and m.id = $2 and d.workspace_id = m.workspace_id and d.resource_ref = 'syno:memory:' || m.id`,
  [workspaceId, memoryId, sha256Hex("")]);
}

async function emitDeletionEvent(c: PoolClient, record: DeletionRecord, id: string) {
  await emitDomainEvent(c, { workspaceId: record.workspaceId, type: "syno.resource.deleted",
    resourceKind: record.resourceKind, resourceId: record.resourceId, revision: record.revision, scope: record.scope,
    classification: record.classification, spaceId: record.spaceId, eventId: id, occurredAt: record.deletedAt,
    correlationId: record.event?.correlationId, requestId: record.event?.requestId, data: { deletion_ref: record.deletionRef } });
}

export async function restoreDeletionEvent(c: PoolClient, record: DeletionRecord) {
  if (record.event === null) return;
  const missing = await c.query(`select 1 from deleted_resources d
    where d.workspace_id = $1 and d.resource_ref = $2 and d.deletion_ref = $3
      and not exists (select 1 from domain_events e where e.workspace_id = d.workspace_id and e.subject_ref = d.resource_ref
        and e.type = 'syno.resource.deleted' and e.data->>'deletion_ref' = d.deletion_ref)`,
  [record.workspaceId, resourceRef(record.resourceKind, record.resourceId), record.deletionRef]);
  if (!missing.rowCount) return;
  // Old sidecars store the deletion reference, whose unique suffix makes replay deterministic.
  await emitDeletionEvent(c, record, record.event?.id ?? record.deletionRef.split(":")[2]!);
}

export async function recordPermanentDeletion(c: PoolClient, ctx: OpContext, input: {
  id: string; kind: ResourceKind; revision: string; scope: Scope; classification: Classification;
  reason?: string; emit?: boolean; deletedAt?: Date;
} & DeletionAccess) {
  const workspaceId = ctx.principal.workspace_id;
  const record: DeletionRecord = {
    workspaceId, resourceKind: input.kind, resourceId: input.id,
    deletionRef: "syno:deletion:" + ulid(), revision: input.revision, scope: input.scope, classification: input.classification,
    deletedBy: ctx.principal.id, reason: input.reason ?? null, deletedAt: input.deletedAt ?? new Date(), spaceId: input.spaceId,
    visibility: input.visibility, ownerPrincipalId: input.ownerPrincipalId, botPrincipalId: input.botPrincipalId,
    event: input.emit === false ? null : { id: ulid(), correlationId: ctx.correlationId, requestId: ctx.requestId },
  };
  const inserted = await upsertDeletedResource(c, record);
  await scrubDeletedResourceArtifacts(c, workspaceId, input.kind, input.id);
  if (!inserted) return;
  if (record.event) await emitDeletionEvent(c, record, record.event.id);
  const path = deletionLedgerPath();
  onTransactionCommit(c, async () => {
    try {
      await appendDeletionLedger(path, [record]);
    } catch (error) {
      console.error("[deletion ledger] append failed", (error as NodeJS.ErrnoException).code ?? "unknown");
    }
  });
  return record;
}

export async function projectDocumentDeletions(c: PoolClient, ctx: OpContext, ids: string[], permanent: boolean, auditRoot?: string) {
  const workspaceId = ctx.principal.workspace_id;
  const rows = await loadDocumentEventTags(c, workspaceId, ids, true);
  // Cascading grant deletions bump the workspace epoch. Lock in the same order as a soft delete.
  if (permanent) await c.query("select id from workspaces where id = $1 for no key update", [workspaceId]);
  if (auditRoot) {
    await recordChange(c, ctx, { op: "node.purge", riskClass: 3, nodeId: auditRoot,
      payload: { nodeId: auditRoot, purgedIds: ids, count: ids.length }, inverse: null });
  }
  let rootDeletionRef: string | undefined;
  for (const row of rows) {
    if (permanent) {
      const record = await recordPermanentDeletion(c, ctx, { id: row.id, kind: "document", revision: String(BigInt(row.revision) + 1n),
        scope: row.scope, classification: row.classification, spaceId: row.space_id, emit: row.type === "doc" });
      if (row.id === ids[0]) rootDeletionRef = record?.deletionRef;
    } else if (row.type === "doc") {
      const deletionRef = "syno:deletion:" + ulid();
      await emitDomainEvent(c, { workspaceId, type: "syno.resource.deleted",
        resourceKind: "document", resourceId: row.id, revision: row.revision, scope: row.scope, classification: row.classification,
        spaceId: row.space_id, correlationId: ctx.correlationId, requestId: ctx.requestId, data: { deletion_ref: deletionRef } });
    }
  }
  return rootDeletionRef;
}
