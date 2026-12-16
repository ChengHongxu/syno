import { TagColorPicker } from "../components/TagInput.tsx";
import { Button, Input } from "@syno/ui";
import { useMemo, useState } from "react";
import { callOp } from "../lib/api.ts";
import { WORKSPACE_LABEL } from "../lib/domain-labels.ts";
import { normalizeTag, resolveTagColor, tagColorStyle } from "../lib/tags.ts";
import { useWorkspaceTags } from "../lib/useWorkspaceTags.ts";
import { useOpQuery } from "../state/queryStore.ts";
import { SettingsConfirmDialog } from "./SettingsConfirmDialog.tsx";
import { ALL_SPACES, type SpaceList } from "./space-settings.ts";
import styles from "./ManagementPanel.module.css";

interface Props {
  token: string;
  embedded?: boolean;
  onRefreshSpaces?: () => void;
  onTagsChanged?: () => void;
}

export default function TagsPanel({ token, embedded, onRefreshSpaces, onTagsChanged }: Props) {
  const { data: spaces } = useOpQuery<SpaceList>("space.list", ALL_SPACES, token);
  const [search, setSearch] = useState("");
  const { tags: countedTags, colors, query, error } = useWorkspaceTags(token, 200, 0, search);
  const [edit, setEdit] = useState<{ tag: string; value: string }>();
  const [removal, setRemoval] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const tags = useMemo(() => {
    const result = new Map(countedTags.map((summary) => [summary.tag, summary]));
    for (const tag of [...(spaces?.spaces ?? []).flatMap((space) => space.defaultTags ?? []), ...Object.keys(colors)]) {
      if (!result.has(tag) && tag.toLocaleLowerCase().includes(query.toLocaleLowerCase())) {
        result.set(tag, { tag, nodeCount: 0, memoryCount: 0, totalCount: 0, color: colors[tag] ?? null });
      }
    }
    return [...result.values()];
  }, [countedTags, colors, spaces, query]);

  async function renameTag(fromTag: string, toTag: string | null) {
    if (busy) return;
    setRemoval(undefined);
    setBusy(true);
    setFeedback(undefined);
    try {
      const result = await callOp<{ updatedSpaces: number; updatedNodes: number; updatedMemories: number }>("tag.rename", { fromTag, toTag }, token);
      setEdit(undefined);
      onRefreshSpaces?.();
      onTagsChanged?.();
      setFeedback({ text: `已更新 ${result.updatedSpaces} 个空间、${result.updatedNodes} 篇文档、${result.updatedMemories} 条记忆。` });
    } catch (err) {
      setFeedback({ text: err instanceof Error ? err.message : "无法更新标签，请重试。", error: true });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={`${styles.panel} ${styles.stack}`} aria-label="标签管理">
      <h2 className={styles.title}>标签管理</h2>
      <Input type="search" label={`查找${WORKSPACE_LABEL}标签`} maxLength={200} value={search} onChange={(event) => setSearch(event.target.value)} />
      {Boolean(error) && <p className={styles.error} role="alert">无法加载标签，请稍后重试。</p>}
      {feedback && <p className={`${styles.feedback} ${feedback.error ? styles.error : ""}`} role={feedback.error ? "alert" : "status"}>{feedback.text}</p>}
      {tags.length ? (
        <ul className={styles.list} aria-label={`${WORKSPACE_LABEL}标签`}>
          {tags.map(({ tag, nodeCount, memoryCount }) => {
            const color = resolveTagColor(tag, colors);
            const nextTag = edit?.tag === tag ? normalizeTag(edit.value) : null;
            return (
              <li className={styles.row} key={tag}>
                <div>
                  <span className={styles.tagChip} data-color={color} style={tagColorStyle(color)}>
                    <TagColorPicker token={token} tag={tag} selected={Object.hasOwn(colors, tag) ? color : null}
                      disabled={busy} onError={(text) => setFeedback(text ? { text, error: true } : undefined)} />
                  </span>
                  <p className={styles.hint}>{nodeCount} 篇文档 · {memoryCount} 条记忆</p>
                </div>
                {edit?.tag === tag ? (
                  <form className={styles.actions} onSubmit={(event) => {
                    event.preventDefault();
                    if (nextTag && nextTag !== tag) void renameTag(tag, nextTag);
                  }}>
                    <Input value={edit.value} aria-label={`#${tag} 的新名称`} autoFocus disabled={busy}
                      onChange={(event) => setEdit({ tag, value: event.target.value })} />
                    <Button type="button" size="sm" disabled={busy} onClick={() => setEdit(undefined)}>取消</Button>
                    <Button type="submit" size="sm" variant="primary" disabled={busy || !nextTag || nextTag === tag}>保存</Button>
                  </form>
                ) : (
                  <div className={styles.actions}>
                    <Button type="button" size="sm" disabled={busy} onClick={() => { setRemoval(undefined); setEdit({ tag, value: tag }); }}>重命名或合并</Button>
                    <Button type="button" size="sm" variant="danger" disabled={busy} onClick={() => { setEdit(undefined); setRemoval(tag); }}>移除标签</Button>
                  </div>
                )}
                {removal === tag && (
                  <SettingsConfirmDialog embedded={embedded} danger title="移除标签" confirmLabel="移除标签"
                    message={`从你可以编辑的文档、记忆和空间默认标签中移除 #${tag}。`}
                    onCancel={() => setRemoval(undefined)} onConfirm={() => void renameTag(tag, null)} />
                )}
              </li>
            );
          })}
        </ul>
      ) : !error && <p className={styles.hint} role="status">{search.trim() ? "没有匹配的标签。" : "暂无标签。"}</p>}
    </section>
  );
}
