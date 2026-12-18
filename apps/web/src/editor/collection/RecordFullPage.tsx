import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EditableRecordTags } from "./RecordTags.tsx";
import { TagIcon } from "../../components/icons.tsx";
import { normalizeTags } from "../../lib/tags.ts";
import { callOp } from "../../lib/api.ts";
import { UNTITLED_PAGE_LABEL } from "../../lib/domain-labels.ts";
import { parseYmd } from "../../journal/local-date.ts";
import { useJournalConfig } from "../../journal/useJournalConfig.ts";
import type { JournalActions } from "../../journal/useJournalData.ts";
import type { DocMeta, PageStyle } from "../../lib/doc-cache.ts";
import { readPageCover, readPageIcon, serializePageCover } from "../../lib/page-identity.ts";
import type { PresenceEntry } from "../EditorPane.tsx";
import EditorBoundary from "../EditorBoundary.tsx";
import { LazyEditorPane } from "../lazyEditorPane.ts";
import { PageCoverBanner, PageIdentityControls } from "../identity/PageIdentityHeader.tsx";
import { AddFieldPopover } from "./AddFieldPopover.tsx";
import { TypeIcon } from "./PropertyCells.tsx";
import { PeekControl, PeekTitle } from "./RecordControls.tsx";
import type { Field, RecordRow } from "./RecordPeek.tsx";
import { extractDateStart, recordTitleValue, type NormalizedOption } from "./optionUtils.ts";
import styles from "./RecordFullPage.module.css";

const JournalNavigation = lazy(() => import("../../journal/JournalContextBar.tsx").then(({ JournalNavigation }) => ({ default: JournalNavigation })));
const JournalDueTasks = lazy(() => import("../../journal/JournalContextBar.tsx").then(({ JournalDueTasks }) => ({ default: JournalDueTasks })));
const PAGE_METADATA_FIELDS = new Set(["icon", "cover", "coverPos", "pageStyle", "favorite", "tags"]);

interface Props extends Pick<JournalActions, "onOpenJournal" | "onDispatchAgent"> {
  recordId: string;
  spaceId?: string;
  token: string;
  pageStyle?: PageStyle;
  nodeProps?: Record<string, unknown>;
  onUpdateProps?: (patch: Record<string, unknown>) => Promise<void> | void;
  onTitleChange?: (title: string) => void;
  onOpenNode?: (nodeId: string) => void;
  peekCloseSignal?: number;
  onPeekChange?: (open: boolean) => void;
  onNodesChanged?: () => void;
  onPresenceChange?: (entries: PresenceEntry[]) => void;
  onWordCountChange?: (count: number) => void;
  onMetaLoaded?: (meta: DocMeta) => void;
  onSaved?: () => void;
}

interface RawNode {
  id: string;
  spaceId: string;
  parentId: string | null;
  type: string;
  title: string;
  props?: Record<string, unknown>;
  ownTags?: string[];
  tags?: string[];
  createdBy?: string;
  updatedBy?: string;
  updatedAt?: string;
}

export default function RecordFullPage({
  recordId,
  spaceId,
  token,
  pageStyle,
  nodeProps,
  onUpdateProps,
  onTitleChange,
  onOpenNode,
  onOpenJournal,
  onDispatchAgent,
  peekCloseSignal,
  onPeekChange,
  onNodesChanged,
  onPresenceChange,
  onWordCountChange,
  onMetaLoaded,
  onSaved,
}: Props) {
  const [record, setRecord] = useState<RecordRow | null>(null);
  const [inheritedTags, setInheritedTags] = useState<string[]>([]);
  const [collectionTitle, setCollectionTitle] = useState<string>("");
  const [markedJournal, setMarkedJournal] = useState(false);
  const [fields, setFields] = useState<Field[]>([]);
  const [relationTitles, setRelationTitles] = useState<Record<string, string>>({});
  const [localProps, setLocalProps] = useState<Record<string, unknown> | undefined>(nodeProps);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [coverPickerOpen, setCoverPickerOpen] = useState(false);
  const [addFieldAnchor, setAddFieldAnchor] = useState<DOMRect | null>(null);

  const addPropBtnRef = useRef<HTMLButtonElement>(null);
  const onMetaLoadedRef = useRef(onMetaLoaded);
  useEffect(() => {
    onMetaLoadedRef.current = onMetaLoaded;
  }, [onMetaLoaded]);

  useEffect(() => {
    if (nodeProps) setLocalProps(nodeProps);
  }, [nodeProps]);

  const effectiveProps = useMemo(
    () => ({ ...(record?.props ?? {}), ...(localProps ?? {}) }),
    [record?.props, localProps],
  );
  const pageIcon = useMemo(() => readPageIcon(effectiveProps), [effectiveProps]);
  const pageCover = useMemo(() => readPageCover(effectiveProps), [effectiveProps]);
  const isLocked = Boolean(pageStyle?.locked);
  const dateFields = fields.filter(({ type }) => type === "date");
  const hasValidDate = record?.id === recordId && dateFields.some(({ id }) => parseYmd(extractDateStart(record.props[id])));
  const { data: journalConfig } = useJournalConfig(hasValidDate ? token : null);
  const boundJournal = Boolean(record?.collectionId && record.collectionId === journalConfig?.journalCollectionId);
  const dateField = (boundJournal ? dateFields.find(({ id }) => id === journalConfig?.journalDateFieldId) : undefined) ?? dateFields[0];
  const showJournal = boundJournal || (markedJournal && (dateFields.length === 1 || journalConfig));
  const journalDate = record && showJournal && dateField ? extractDateStart(record.props[dateField.id]) : null;
  const validJournalDate = parseYmd(journalDate) ? journalDate : null;

  const handleUpdatePageProps = useCallback(
    async (patch: Record<string, unknown>) => {
      setLocalProps((prev) => {
        const next = { ...(prev ?? {}) };
        for (const [k, v] of Object.entries(patch)) {
          if (v === null) delete next[k];
          else next[k] = v;
        }
        return next;
      });
      if (onUpdateProps) {
        await onUpdateProps(patch);
      } else {
        await callOp("node.updateProps", { nodeId: recordId, props: patch }, token);
      }
    },
    [onUpdateProps, recordId, token],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setCoverPickerOpen(false);
    setAddFieldAnchor(null);

    void (async () => {
      try {
        const nodeRes = await callOp<{ node: RawNode }>(
          "node.get",
          { nodeId: recordId, includeDoc: false },
          token,
        );
        if (cancelled) return;
        const n = nodeRes.node;
        const collectionId = n.parentId ?? "";
        const ownTags = n.ownTags ?? normalizeTags(n.props?.tags);
        setInheritedTags(normalizeTags(n.tags).filter((tag) => !ownTags.includes(tag)));
        const baseRecord: RecordRow = {
          id: n.id,
          collectionId,
          title: n.title,
          props: n.props ?? {},
          tags: ownTags,
          createdBy: n.createdBy ?? "",
          updatedBy: n.updatedBy ?? "",
          updatedAt: n.updatedAt ?? new Date().toISOString(),
        };
        setRecord(baseRecord);
        setLocalProps(n.props ?? {});
        onMetaLoadedRef.current?.({
          id: n.id,
          title: n.title,
          spaceId: n.spaceId,
          props: n.props,
          updatedAt: n.updatedAt,
        });

        if (collectionId) {
          const [colMetaRes, colQueryRes] = await Promise.all([
            callOp<{ node: RawNode }>(
              "node.get",
              { nodeId: collectionId, includeDoc: false },
              token,
            ).catch(() => null),
            callOp<{
              fields: Field[];
              rows: RecordRow[];
              relationTitles?: Record<string, string>;
            }>(
              "collection.query",
              { collectionId, recordId },
              token,
            ).catch(() => null),
          ]);
          if (cancelled) return;
          if (colMetaRes?.node) {
            setCollectionTitle(colMetaRes.node.title || "未命名数据库");
            setMarkedJournal(colMetaRes.node.props?.synoJournalDb === true);
          }
          if (colQueryRes) {
            setFields(colQueryRes.fields);
            if (colQueryRes.relationTitles) {
              setRelationTitles(colQueryRes.relationTitles);
            }
            const hit = colQueryRes.rows.find((r) => r.id === recordId);
            if (hit) {
              setRecord(hit);
            }
          } else if (colMetaRes?.node.props) {
            const rawSchema = colMetaRes.node.props["schema"] as { fields?: Field[] } | undefined;
            if (Array.isArray(rawSchema?.fields)) {
              setFields(rawSchema.fields);
            }
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "加载记录失败");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [recordId, token]);

  const titleField = useMemo(() => {
    const text = fields.filter(({ id, type }) => type === "text" && !PAGE_METADATA_FIELDS.has(id));
    return text.find(({ primary }) => primary === true) ?? text.find(({ id }) => id === "title") ?? text[0];
  }, [fields]);
  const propFields = useMemo(
    () => fields.filter((f) => !f.hidden && f.id !== titleField?.id),
    [fields, titleField?.id],
  );

  const initialTitle = record ? recordTitleValue(record, titleField?.id) : "";

  const saveFieldValue = useCallback(
    async (fieldId: string, value: unknown): Promise<boolean> => {
      if (!record || isLocked) return false;
      try {
        const res = await callOp<{ record: RecordRow; relationTitles?: Record<string, string> }>(
          "record.update",
          { recordId: record.id, values: { [fieldId]: value } },
          token,
        );
        setRecord(res.record);
        if (res.relationTitles && Object.keys(res.relationTitles).length > 0) {
          setRelationTitles((prev) => ({ ...prev, ...res.relationTitles }));
        }
        setError(null);
        onNodesChanged?.();
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "保存属性失败");
        return false;
      }
    },
    [record, isLocked, token, onNodesChanged],
  );

  const saveTitle = useCallback(
    async (raw: string): Promise<boolean> => {
      if (!record || isLocked) return false;
      const trimmed = raw.trim();
      const expectedTitle = trimmed || UNTITLED_PAGE_LABEL;
      try {
        if (titleField) {
          const res = await callOp<{ record: RecordRow }>(
            "record.update",
            { recordId: record.id, values: { [titleField.id]: trimmed } },
            token,
          );
          let nextRecord = res.record;
          if (nextRecord.title !== expectedTitle) {
            await callOp("node.updateTitle", { nodeId: record.id, title: expectedTitle }, token);
            nextRecord = { ...nextRecord, title: expectedTitle };
          }
          setRecord(nextRecord);
        } else {
          await callOp("node.updateTitle", { nodeId: record.id, title: expectedTitle }, token);
          setRecord((cur) =>
            cur ? { ...cur, title: expectedTitle, updatedAt: new Date().toISOString() } : cur,
          );
        }
        onTitleChange?.(expectedTitle);
        onNodesChanged?.();
        setError(null);
        return true;
      } catch (err) {
        setError(err instanceof Error ? err.message : "保存标题失败");
        return false;
      }
    },
    [record, isLocked, titleField, token, onTitleChange, onNodesChanged],
  );

  const updateFieldOptions = useCallback(
    async (fieldId: string, nextOptions: NormalizedOption[]) => {
      if (!record?.collectionId || isLocked) return;
      const nextFields = fields.map((f) => (f.id === fieldId ? { ...f, options: nextOptions } : f));
      const res = await callOp<{ fields: Field[] }>(
        "collection.updateSchema",
        { collectionId: record.collectionId, fields: nextFields },
        token,
      );
      setFields(res.fields);
    },
    [record?.collectionId, isLocked, fields, token],
  );

  const handleAddField = useCallback(
    async (nextField: Field) => {
      if (!record?.collectionId || isLocked) return;
      const res = await callOp<{ fields: Field[] }>(
        "collection.updateSchema",
        { collectionId: record.collectionId, fields: [...fields, nextField] },
        token,
      );
      setFields(res.fields);
      onNodesChanged?.();
    },
    [record?.collectionId, isLocked, fields, token, onNodesChanged],
  );

  return (
    <>
      <PageCoverBanner
        token={token}
        cover={pageCover}
        readOnly={isLocked}
        pickerOpen={coverPickerOpen}
        onPickerOpenChange={setCoverPickerOpen}
        onUpdateCover={(next) => handleUpdatePageProps({ cover: serializePageCover(next) })}
      />
      <div
        className={styles.wrap}
        data-testid="record-full-page"
        data-record-id={recordId}
        data-font={pageStyle?.font ?? "sans"}
        data-small-text={pageStyle?.smallText ? "true" : undefined}
        data-full-width={pageStyle?.fullWidth ? "true" : undefined}
        data-locked={isLocked ? "true" : undefined}
      >
        <PageIdentityControls
          token={token}
          icon={pageIcon}
          cover={pageCover}
          readOnly={isLocked}
          onUpdateProps={handleUpdatePageProps}
        />

        {record?.collectionId && (
          <div className={styles.parentRow}>
            <button
              type="button"
              className={styles.parentPill}
              data-testid="record-parent-collection-btn"
              onClick={() => onOpenNode?.(record.collectionId)}
              title="返回所属数据库"
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <line x1="3" y1="10" x2="21" y2="10" />
                <line x1="9" y1="10" x2="9" y2="20" />
              </svg>
              <span>{collectionTitle || "所属数据库"}</span>
            </button>
            {validJournalDate && <Suspense fallback={null}>
              <JournalNavigation date={validJournalDate} spaceId={spaceId} target={{ collectionId: record.collectionId }} onOpenJournal={onOpenJournal} />
            </Suspense>}
          </div>
        )}

        {error && (
          <div className={styles.errorBanner} role="alert">
            {error}
          </div>
        )}

        {loading && !record ? (
          <div className={styles.skeleton} aria-busy="true" aria-label="正在载入记录">
            <div className={styles.skelTitle} />
            <div className={styles.skelRow} />
            <div className={styles.skelRow} />
          </div>
        ) : record ? (
          <>
            {isLocked ? (
              <h1 className={styles.titleReadonly} data-testid="record-full-title">
                {initialTitle || UNTITLED_PAGE_LABEL}
              </h1>
            ) : (
              <PeekTitle
                key={`full-title-${record.id}`}
                initial={initialTitle}
                label={titleField?.name ?? "记录标题"}
                onCommit={saveTitle}
                className={styles.titleInput}
              />
            )}

            <section className={styles.propsSection} aria-label="记录属性" data-testid="record-full-props">
              <div className={styles.propRow}>
                <div className={styles.propLabel}><TagIcon className={styles.propIcon} /><span className={styles.propName}>标签</span></div>
                <div className={styles.propValue}>
                  <EditableRecordTags key={record.id} record={record} token={token} readOnly={isLocked} inheritedTags={inheritedTags}
                    onSaved={(updated) => { setRecord(updated); onNodesChanged?.(); }} onError={setError} />
                </div>
              </div>
              {propFields.map((field) => (
                <div key={field.id} className={styles.propRow} data-field-id={field.id}>
                  <div className={styles.propLabel}>
                    <TypeIcon type={field.type} className={styles.propIcon} />
                    <span className={styles.propName}>{field.name}</span>
                  </div>
                  <div
                    className={styles.propValue}
                    data-type={field.type}
                    style={isLocked ? { pointerEvents: "none", opacity: 0.85 } : undefined}
                  >
                    <PeekControl
                      key={`${record.id}-${field.id}`}
                      field={field}
                      value={record.props[field.id]}
                      formulaError={record._formulaErrors?.[field.id]}
                      relationTitles={relationTitles}
                      onUpdateOptions={isLocked ? undefined : (next) => updateFieldOptions(field.id, next)}
                      token={token}
                      onSave={(v) => saveFieldValue(field.id, v)}
                      onError={setError}
                    />
                  </div>
                </div>
              ))}

              {!isLocked && record.collectionId && (
                <div className={styles.addPropRow}>
                  <button
                    ref={addPropBtnRef}
                    type="button"
                    className={styles.addPropBtn}
                    data-testid="record-full-add-property"
                    onClick={() => {
                      const rect = addPropBtnRef.current?.getBoundingClientRect();
                      if (rect) setAddFieldAnchor(rect);
                    }}
                  >
                    <span aria-hidden>+</span>
                    <span>添加属性</span>
                  </button>
                </div>
              )}
              {validJournalDate && onOpenNode && <Suspense fallback={null}>
                <JournalDueTasks key={`${record.id}:${validJournalDate}`} token={token} date={validJournalDate}
                  onOpenJournal={onOpenJournal} onOpenRecord={onOpenNode} onDispatchAgent={onDispatchAgent}
                  peekCloseSignal={peekCloseSignal} onPeekChange={onPeekChange} />
              </Suspense>}
            </section>

            <section className={styles.editorSection} aria-label="记录正文" data-testid="record-full-editor">
              <EditorBoundary key={record.id} nodeId={record.id}>
                <Suspense
                  fallback={
                    <div className={styles.editorLoading} aria-busy="true">
                      正在载入正文编辑器…
                    </div>
                  }
                >
                  <LazyEditorPane
                    key={record.id}
                    nodeId={record.id}
                    token={token}
                    embedded
                    statusPlacement="corner"
                    readOnly={isLocked}
                    pageStyle={pageStyle}
                    onNavigateNode={onOpenNode}
                    onNodesChanged={onNodesChanged}
                    onPresenceChange={onPresenceChange}
                    onWordCountChange={onWordCountChange}
                    onSaved={onSaved}
                  />
                </Suspense>
              </EditorBoundary>
            </section>
          </>
        ) : null}

        {addFieldAnchor && record?.collectionId && (
          <AddFieldPopover
            anchor={addFieldAnchor}
            fields={fields}
            token={token}
            onCreateField={handleAddField}
            onClose={() => setAddFieldAnchor(null)}
          />
        )}
      </div>
    </>
  );
}
