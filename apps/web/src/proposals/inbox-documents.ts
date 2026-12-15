import type { BlockTree } from "@syno/blocks";
import { getOpScopeKey } from "../lib/api.ts";

export interface InboxDocument {
  text: string;
  doc?: BlockTree;
}

export type InboxDocuments = Map<string, Promise<InboxDocument>>;

export function inboxDocumentKey(token: string, nodeId: string) {
  return JSON.stringify([getOpScopeKey(token), nodeId]);
}

export function invalidateInboxDocuments(cache: InboxDocuments, token: string, nodeIds?: readonly string[]): InboxDocuments {
  if (!nodeIds) return new Map();
  const next = new Map(cache);
  for (const id of nodeIds) next.delete(inboxDocumentKey(token, id));
  return next;
}
