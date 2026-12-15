import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxDocumentKey, invalidateInboxDocuments, type InboxDocuments } from "./inbox-documents.ts";

test("proposal writes drop all touched previews and preserve unrelated cached reads", () => {
  const token = "inbox-doc-test";
  const stale = inboxDocumentKey(token, "changed-doc");
  const record = inboxDocumentKey(token, "changed-record");
  const unrelated = inboxDocumentKey(token, "unrelated-doc");
  const cached = Promise.resolve({ text: "old text" });
  const cache: InboxDocuments = new Map([[stale, cached], [record, cached], [unrelated, cached]]);
  const next = invalidateInboxDocuments(cache, token, ["changed-doc", "changed-record"]);
  assert.equal(next.has(stale), false);
  assert.equal(next.has(record), false);
  assert.equal(next.get(unrelated), cached);
  assert.equal(cache.size, 3);
  assert.equal(invalidateInboxDocuments(next, token).size, 0);
});
