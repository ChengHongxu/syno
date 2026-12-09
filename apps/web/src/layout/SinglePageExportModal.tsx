import React, { useEffect, useId, useState } from "react";
import { ModalShell } from "@syno/ui";
import styles from "./SinglePageExportModal.module.css";

export type ExportBlockIdMode = "none" | "referenced" | "all";
export type SinglePageExportFormat = "markdown" | "html" | "pdf";

export interface SinglePageExportOptions {
  format: SinglePageExportFormat;
  blockIds: ExportBlockIdMode;
  includeSubpages: boolean;
}

export interface SinglePageExportModalProps {
  open: boolean;
  nodeTitle: string;
  hasChildren?: boolean;
  exporting?: boolean;
  onExport: (opts: SinglePageExportOptions) => void;
  onClose: () => void;
}

export const SinglePageExportModal: React.FC<SinglePageExportModalProps> = ({
  open,
  nodeTitle,
  hasChildren = false,
  exporting = false,
  onExport,
  onClose,
}) => {
  const formatId = useId();
  const subpagesLabelId = useId();
  const blockIdsId = useId();
  const advancedId = useId();

  const [format, setFormat] = useState<SinglePageExportFormat>("markdown");
  const [includeSubpages, setIncludeSubpages] = useState(false);
  const [blockIds, setBlockIds] = useState<ExportBlockIdMode>("none");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [localExporting, setLocalExporting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  const busy = exporting || localExporting;

  // 每次重新打开时重置临时错误并保持高级选项默认收起，保证主界面简洁
  useEffect(() => {
    if (open) {
      setAdvancedOpen(false);
      setLocalError(null);
    }
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setLocalError(null);

    if (format === "markdown") {
      onExport({ format, blockIds, includeSubpages });
      return;
    }

    setLocalExporting(true);
    try {
      const mod = await import("../editor/pageExport.ts");
      if (format === "html") {
        mod.downloadStandaloneHtml(nodeTitle || "无标题");
      } else {
        mod.openPrintPdfPreview(nodeTitle || "无标题");
      }
      onClose();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "导出失败，请稍后重试");
    } finally {
      setLocalExporting(false);
    }
  };

  const confirmLabel = busy
    ? "导出中…"
    : format === "pdf"
      ? "打印 / 导出 PDF"
      : "导出";

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      showCloseButton={false}
      closeOnOverlayClick={!busy}
      aria-label="导出页面"
      className={styles.modal}
    >
      <form
        onSubmit={(e) => void handleSubmit(e)}
        data-testid="single-page-export-modal"
      >
        <div className={styles.header}>
          <div className={styles.headerTitleGroup}>
            <h2 className={styles.title}>导出</h2>
            {nodeTitle && (
              <span className={styles.docTitle} title={nodeTitle}>
                {nodeTitle}
              </span>
            )}
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="关闭"
            data-testid="export-close-btn"
          >
            <CloseIcon />
          </button>
        </div>

        <div className={styles.body}>
          <div className={styles.row}>
            <label htmlFor={formatId} className={styles.rowLabel}>
              导出格式
            </label>
            <div className={styles.selectWrap}>
              <select
                id={formatId}
                className={styles.select}
                value={format}
                disabled={busy}
                data-testid="export-format-select"
                onChange={(e) => {
                  setFormat(e.target.value as SinglePageExportFormat);
                  setLocalError(null);
                }}
              >
                <option value="markdown">Markdown (.md)</option>
                <option value="html">独立网页 (.html)</option>
                <option value="pdf">PDF（打印导出）</option>
              </select>
              <ChevronDownIcon className={styles.selectChevron} />
            </div>
          </div>

          {format === "markdown" ? (
            <>
              <div className={styles.row}>
                <div className={styles.rowLabelGroup}>
                  <span id={subpagesLabelId} className={styles.rowLabel}>
                    包含子页面
                  </span>
                  {!hasChildren && (
                    <span className={styles.rowHint}>当前页面无子页面</span>
                  )}
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={includeSubpages}
                  aria-labelledby={subpagesLabelId}
                  className={styles.switchBtn}
                  disabled={busy}
                  data-testid="export-include-subpages-switch"
                  onClick={() => setIncludeSubpages((prev) => !prev)}
                >
                  <span className={styles.switchThumb} aria-hidden="true" />
                </button>
              </div>

              <div className={styles.advancedSection}>
                <button
                  type="button"
                  className={styles.advancedToggle}
                  aria-expanded={advancedOpen}
                  aria-controls={advancedId}
                  data-testid="export-advanced-toggle"
                  onClick={() => setAdvancedOpen((prev) => !prev)}
                >
                  <span>高级选项</span>
                  <ChevronDownIcon
                    className={styles.advancedChevron}
                    data-open={advancedOpen ? "true" : undefined}
                  />
                </button>

                {advancedOpen && (
                  <div id={advancedId} className={styles.advancedBody}>
                    <div className={styles.row}>
                      <label htmlFor={blockIdsId} className={styles.rowLabel}>
                        块 ID 注释
                      </label>
                      <div className={styles.selectWrap}>
                        <select
                          id={blockIdsId}
                          className={styles.select}
                          value={blockIds}
                          disabled={busy}
                          data-testid="export-block-ids-select"
                          onChange={(e) =>
                            setBlockIds(e.target.value as ExportBlockIdMode)
                          }
                        >
                          <option value="none">不包含（默认）</option>
                          <option value="referenced">仅保留被引用的块 ID</option>
                          <option value="all">全部保留块 ID</option>
                        </select>
                        <ChevronDownIcon className={styles.selectChevron} />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className={styles.formatNote} data-testid="export-format-note">
              {format === "html"
                ? "导出为包含纸墨排版的单页独立 HTML 文件，保留表格、代码块、提示框与图片，支持离线直接打开。"
                : "打开干净的纸墨排版打印预览窗口（自动隐藏侧栏与编辑控件），在系统打印对话框中选择「存储为 PDF」。"}
            </div>
          )}

          {localError && (
            <div className={styles.errorText} role="alert">
              {localError}
            </div>
          )}
        </div>

        <div className={styles.footer}>
          <button
            type="button"
            className={styles.cancelBtn}
            onClick={onClose}
            disabled={busy}
            data-testid="export-cancel-btn"
          >
            取消
          </button>
          <button
            type="submit"
            className={styles.exportBtn}
            disabled={busy}
            aria-busy={busy || undefined}
            data-testid="export-confirm-btn"
          >
            {confirmLabel}
          </button>
        </div>
      </form>
    </ModalShell>
  );
};

function CloseIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

function ChevronDownIcon({
  className,
  "data-open": dataOpen,
}: {
  className?: string;
  "data-open"?: string;
}) {
  return (
    <svg
      className={className}
      data-open={dataOpen}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.25 6.25L8 10L11.75 6.25" />
    </svg>
  );
}
