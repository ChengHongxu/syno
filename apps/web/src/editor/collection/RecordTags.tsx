import { Tag } from "@syno/ui";
import { useState } from "react";
import { TagInput } from "../../components/TagInput.tsx";
import { callOp } from "../../lib/api.ts";
import { normalizeTags, resolveTagColor } from "../../lib/tags.ts";
import { useWorkspaceTags } from "../../lib/useWorkspaceTags.ts";
import type { RecordRow } from "./RecordPeek.tsx";

export function recordTags(record: RecordRow): string[] {
  return normalizeTags(record.tags ?? record.props.tags);
}

export function RecordTagBadges({ record, token }: { record: RecordRow; token: string }) {
  const tags = recordTags(record);
  const { colors } = useWorkspaceTags(tags.length ? token : null);
  return tags.map((tag) => <Tag key={tag} size="sm" color={resolveTagColor(tag, colors)}>{tag}</Tag>);
}

export function EditableRecordTags({ record, token, readOnly, inheritedTags, onSaved, onError }: {
  record: RecordRow;
  token: string;
  readOnly?: boolean;
  inheritedTags?: string[];
  onSaved: (record: RecordRow) => void;
  onError: (message: string | null) => void;
}) {
  const [saving, setSaving] = useState(false);
  async function save(tags: string[]) {
    setSaving(true);
    try {
      const { record: updated } = await callOp<{ record: RecordRow }>("record.update", {
        recordId: record.id, tags: tags.length ? tags : null,
      }, token);
      onSaved(updated);
      onError(null);
    } catch (error) {
      onError(error instanceof Error ? error.message : "保存标签失败");
    } finally {
      setSaving(false);
    }
  }
  return <TagInput token={token} value={recordTags(record)} onChange={(tags) => void save(tags)} busy={saving} readOnly={readOnly} inheritedTags={inheritedTags} />;
}
