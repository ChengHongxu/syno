/**
 * 工作区设置：页面模板（template.*）与自定义 Prompt / Skill 库（prompt.*）双子标签面板。
 */
import { useCallback, useEffect, useId, useState } from "react";
import { callOp } from "../lib/api.ts";
import { SettingsPanelHeader } from "./SettingsPanelShell.tsx";
import sharedStyles from "./SettingsPanelShared.module.css";
import styles from "./TemplatesPromptsPanel.module.css";

interface TemplateVariableDef {
  name: string;
  label?: string;
  defaultValue?: string;
  required?: boolean;
}

interface WorkspaceTemplate {
  id: string;
  spaceId: string | null;
  name: string;
  description: string;
  icon: string;
  scope: "page" | "subtree";
  contentMd: string;
  defaultProps: Record<string, unknown>;
  variables: TemplateVariableDef[];
}

interface PromptArgDef {
  name: string;
  description: string;
  required: boolean;
}

interface CustomPrompt {
  id: string;
  spaceId: string | null;
  slug: string;
  title: string;
  description: string;
  template: string;
  arguments: PromptArgDef[];
}

export interface TemplatesPromptsPanelProps {
  token: string;
  spaceId: string | null;
  spaceName?: string;
  onDataChanged?: () => void;
  onNavigateNode?: (nodeId: string) => void;
  onClose?: () => void;
}

export default function TemplatesPromptsPanel({
  token,
  spaceId,
  spaceName,
  onDataChanged,
  onNavigateNode,
  onClose,
}: TemplatesPromptsPanelProps) {
  const [subTab, setSubTab] = useState<"templates" | "prompts">("templates");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // ── 模板状态 ──
  const [templates, setTemplates] = useState<WorkspaceTemplate[]>([]);
  const [tplLoading, setTplLoading] = useState(true);
  const [showTplForm, setShowTplForm] = useState(false);
  const [tplName, setTplName] = useState("");
  const [tplDesc, setTplDesc] = useState("");
  const [tplScope, setTplScope] = useState<"space" | "workspace">(() => (spaceId ? "space" : "workspace"));
  const [tplContent, setTplContent] = useState(
    "# {{title}}\n\n- 日期：{{date}}\n- 作者：{{author}}\n- 项目：{{project}}\n\n## 核心结论\n\n",
  );
  const [tplVarsInput, setTplVarsInput] = useState("project");
  const [tplDefaultProps, setTplDefaultProps] = useState('{\n  "tags": ["模板"]\n}');
  const [tplSaving, setTplSaving] = useState(false);
  const [instantiatingId, setInstantiatingId] = useState<string | null>(null);
  const [instTitle, setInstTitle] = useState("");
  const [instVars, setInstVars] = useState<Record<string, string>>({});
  const [instBusy, setInstBusy] = useState(false);

  // ── Prompt 状态 ──
  const [prompts, setPrompts] = useState<CustomPrompt[]>([]);
  const [promptLoading, setPromptLoading] = useState(true);
  const [showPromptForm, setShowPromptForm] = useState(false);
  const [pSlug, setPSlug] = useState("");
  const [pTitle, setPTitle] = useState("");
  const [pDesc, setPDesc] = useState("");
  const [pTemplate, setPTemplate] = useState(
    "请基于以下背景整理结构化复盘要点：\n\n主题：{{topic}}\n目标受众：{{audience}}",
  );
  const [pArgsInput, setPArgsInput] = useState("topic, audience");
  const [pSaving, setPSaving] = useState(false);
  const [renderingId, setRenderingId] = useState<string | null>(null);
  const [renderArgs, setRenderArgs] = useState<Record<string, string>>({});
  const [renderedOut, setRenderedOut] = useState<string | null>(null);

  const loadTemplates = useCallback(() => {
    setTplLoading(true);
    callOp<{ templates: WorkspaceTemplate[] }>(
      "template.list",
      spaceId ? { spaceId } : {},
      token,
    )
      .then((res) => setTemplates(Array.isArray(res.templates) ? res.templates : []))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "加载页面模板失败"))
      .finally(() => setTplLoading(false));
  }, [token, spaceId]);

  const loadPrompts = useCallback(() => {
    setPromptLoading(true);
    callOp<{ prompts: CustomPrompt[] }>("prompt.list", spaceId ? { spaceId } : {}, token)
      .then((res) => setPrompts(Array.isArray(res.prompts) ? res.prompts : []))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "加载 Prompt 库失败"))
      .finally(() => setPromptLoading(false));
  }, [token, spaceId]);

  useEffect(() => {
    loadTemplates();
    loadPrompts();
  }, [loadTemplates, loadPrompts]);

  const handleCreateTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tplName.trim()) {
      setError("请输入模板名称");
      return;
    }
    let defaultProps: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(tplDefaultProps || "{}");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setError("默认属性必须是 JSON 对象");
        return;
      }
      defaultProps = parsed as Record<string, unknown>;
    } catch {
      setError("默认属性 JSON 格式无效");
      return;
    }

    const variables = tplVarsInput
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);

    setTplSaving(true);
    setError(null);
    setNotice(null);
    try {
      await callOp(
        "template.create",
        {
          name: tplName.trim(),
          description: tplDesc.trim(),
          ...(tplScope === "space" && spaceId ? { spaceId } : {}),
          scope: "page",
          contentMd: tplContent,
          defaultProps,
          variables,
        },
        token,
      );
      setTplName("");
      setTplDesc("");
      setShowTplForm(false);
      setNotice("已创建页面模板");
      loadTemplates();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建页面模板失败");
    } finally {
      setTplSaving(false);
    }
  };

  const handleInstantiate = async (tpl: WorkspaceTemplate) => {
    if (!spaceId) {
      setError("请先选择一个目标工作空间");
      return;
    }
    setInstBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await callOp<{ node: { id: string; title: string } }>(
        "template.instantiate",
        {
          templateId: tpl.id,
          spaceId,
          title: instTitle.trim() || tpl.name,
          variables: instVars,
        },
        token,
      );
      setInstantiatingId(null);
      onDataChanged?.();
      setNotice(`已从模板创建页面「${res.node.title || tpl.name}」`);
      if (onNavigateNode) {
        onClose?.();
        onNavigateNode(res.node.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "从模板建页失败");
    } finally {
      setInstBusy(false);
    }
  };

  const handleDeleteTemplate = async (tpl: WorkspaceTemplate) => {
    setError(null);
    try {
      await callOp("template.delete", { templateId: tpl.id }, token);
      setTemplates((prev) => prev.filter((item) => item.id !== tpl.id));
      setNotice(`已删除模板「${tpl.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除模板失败");
    }
  };

  const handleCreatePrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    const slug = pSlug.trim();
    if (!slug || !pTitle.trim() || !pTemplate.trim()) {
      setError("请完整填写 Slug、标题与 Prompt 模板内容");
      return;
    }
    const args = pArgsInput
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((name) => ({ name, description: "", required: false }));

    setPSaving(true);
    setError(null);
    setNotice(null);
    try {
      await callOp(
        "prompt.create",
        {
          slug,
          title: pTitle.trim(),
          description: pDesc.trim(),
          ...(spaceId ? { spaceId } : {}),
          template: pTemplate,
          arguments: args,
        },
        token,
      );
      setPSlug("");
      setPTitle("");
      setPDesc("");
      setShowPromptForm(false);
      setNotice("已保存自定义 Prompt，并自动同步至 MCP prompts/list");
      loadPrompts();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存自定义 Prompt 失败");
    } finally {
      setPSaving(false);
    }
  };

  const handleRenderPrompt = async (p: CustomPrompt) => {
    setError(null);
    try {
      const res = await callOp<{ renderedText: string }>(
        "prompt.render",
        { promptId: p.id, args: renderArgs },
        token,
      );
      setRenderedOut(res.renderedText);
    } catch (err) {
      setError(err instanceof Error ? err.message : "渲染 Prompt 失败");
    }
  };

  const handleDeletePrompt = async (p: CustomPrompt) => {
    setError(null);
    try {
      await callOp("prompt.delete", { promptId: p.id }, token);
      setPrompts((prev) => prev.filter((item) => item.id !== p.id));
      setNotice(`已删除 Prompt「${p.title}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除 Prompt 失败");
    }
  };

  const tabsId = useId();
  const isTemplates = subTab === "templates";
  const showCreateForm = isTemplates ? showTplForm : showPromptForm;

  return (
    <section className={styles.panel} role="region" aria-label="模板与 Prompt 库">
      <div className={styles.body}>
        <SettingsPanelHeader
          title="模板与 Prompt"
          description="用页面模板快速建页，把常用指令保存下来供成员与 Agent 复用。"
          actions={
            <button
              type="button"
              className={styles.primaryBtn}
              aria-expanded={showCreateForm}
              onClick={() => {
                if (isTemplates) setShowTplForm(!showCreateForm);
                else setShowPromptForm(!showCreateForm);
              }}
            >
              {showCreateForm ? "收起表单" : isTemplates ? "+ 新建页面模板" : "+ 新建 Prompt"}
            </button>
          }
        />

        <div className={styles.subTabBar} role="tablist" aria-label="模板与 Prompt 切换">
          {([
            ["templates", `页面模板（${templates.length}）`],
            ["prompts", `自定义 Prompt / Skill（${prompts.length}）`],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              id={`${tabsId}-${id}`}
              type="button"
              role="tab"
              aria-selected={subTab === id}
              aria-controls={`${tabsId}-content`}
              tabIndex={subTab === id ? 0 : -1}
              className={styles.subTabBtn}
              onClick={() => {
                setSubTab(id);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                e.preventDefault();
                const next = id === "templates" ? "prompts" : "templates";
                const nextTab = document.getElementById(`${tabsId}-${next}`);
                nextTab?.focus();
                nextTab?.click();
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {notice && <div className={styles.notice}>{notice}</div>}
        {error && (
          <div className={styles.errorBox} role="alert">
            {error}
          </div>
        )}

        {isTemplates ? (
          <div className={styles.tabPanel} role="tabpanel" id={`${tabsId}-content`} aria-labelledby={`${tabsId}-templates`}>
            {showTplForm && (
              <form className={styles.formCard} onSubmit={(e) => void handleCreateTemplate(e)}>
                <div className={styles.formGrid}>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="tpl-name">
                      模板名称
                    </label>
                    <input
                      id="tpl-name"
                      className={styles.input}
                      value={tplName}
                      onChange={(e) => setTplName(e.target.value)}
                      placeholder="例如：架构决策记录 (ADR)"
                      required
                    />
                  </div>

                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="tpl-scope">
                      作用范围
                    </label>
                    <select
                      id="tpl-scope"
                      className={styles.select}
                      value={tplScope}
                      onChange={(e) => setTplScope(e.target.value as "space" | "workspace")}
                    >
                      <option value="workspace">全工作区可用</option>
                      {spaceId && (
                        <option value="space">仅当前空间（{spaceName || spaceId}）</option>
                      )}
                    </select>
                  </div>

                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="tpl-vars">
                      自定义变量名（逗号分隔）
                    </label>
                    <input
                      id="tpl-vars"
                      className={styles.input}
                      value={tplVarsInput}
                      onChange={(e) => setTplVarsInput(e.target.value)}
                      placeholder="project, owner"
                    />
                  </div>

                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="tpl-desc">
                      模板说明（可选）
                    </label>
                    <input
                      id="tpl-desc"
                      className={styles.input}
                      value={tplDesc}
                      onChange={(e) => setTplDesc(e.target.value)}
                      placeholder="简述模板适用场景"
                    />
                  </div>

                  <div className={`${styles.field} ${styles.fieldFull}`}>
                    <label className={styles.label} htmlFor="tpl-md">
                      Markdown 正文（支持 {"{{date}} / {{time}} / {{author}} / {{space}} / {{title}}"}）
                    </label>
                    <textarea
                      id="tpl-md"
                      className={styles.textarea}
                      value={tplContent}
                      onChange={(e) => setTplContent(e.target.value)}
                    />
                  </div>

                  <div className={`${styles.field} ${styles.fieldFull}`}>
                    <label className={styles.label} htmlFor="tpl-props">
                      默认页面属性（JSON）
                    </label>
                    <textarea
                      id="tpl-props"
                      className={styles.textarea}
                      value={tplDefaultProps}
                      onChange={(e) => setTplDefaultProps(e.target.value)}
                    />
                  </div>
                </div>

                <div className={styles.actionsRow}>
                  <button type="submit" className={styles.primaryBtn} disabled={tplSaving}>
                    {tplSaving ? "保存中…" : "保存模板"}
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={() => setShowTplForm(false)}
                  >
                    取消
                  </button>
                </div>
              </form>
            )}

            {tplLoading ? (
              <div className={styles.empty}>正在加载页面模板…</div>
            ) : templates.length === 0 ? (
              <div className={styles.empty}>
                还没有页面模板。可以保存周报或会议纪要的固定结构，再一键建页，或在文档中输入 <code>/template</code> 插入。
              </div>
            ) : (
              <div className={styles.list}>
                {templates.map((tpl) => {
                  const isOpen = instantiatingId === tpl.id;
                  return (
                    <div key={tpl.id} className={styles.card}>
                      <div className={styles.cardTop}>
                        <div className={styles.cardTitleGroup}>
                          <span className={styles.cardTitle}>{tpl.name}</span>
                          <span className={styles.pill}>
                            {tpl.spaceId ? "当前空间" : "全工作区"}
                          </span>
                          {tpl.variables.map((v) => (
                            <span key={v.name} className={styles.slugBadge}>
                              {"{{" + v.name + "}}"}
                            </span>
                          ))}
                        </div>
                        <div className={styles.actionsRow}>
                          <button
                            type="button"
                            className={styles.secondaryBtn}
                            onClick={() => {
                              if (isOpen) {
                                setInstantiatingId(null);
                              } else {
                                setInstantiatingId(tpl.id);
                                setInstTitle(tpl.name);
                                const initVars: Record<string, string> = {};
                                for (const v of tpl.variables) {
                                  initVars[v.name] = v.defaultValue ?? "";
                                }
                                setInstVars(initVars);
                              }
                            }}
                          >
                            {isOpen ? "收起建页" : "由此建页"}
                          </button>
                          <button
                            type="button"
                            className={`${styles.secondaryBtn} ${styles.dangerBtn}`}
                            onClick={() => void handleDeleteTemplate(tpl)}
                          >
                            删除
                          </button>
                        </div>
                      </div>

                      {tpl.description && <p className={styles.cardDesc}>{tpl.description}</p>}
                      <pre className={styles.codePreview}>{tpl.contentMd || "（空正文）"}</pre>

                      {isOpen && (
                        <div className={styles.inlineBox}>
                          <div className={styles.field}>
                            <label className={styles.label}>新页面标题</label>
                            <input
                              className={styles.input}
                              value={instTitle}
                              onChange={(e) => setInstTitle(e.target.value)}
                            />
                          </div>
                          {tpl.variables.map((v) => (
                            <div key={v.name} className={styles.field}>
                              <label className={styles.label}>变量：{v.label || v.name}</label>
                              <input
                                className={styles.input}
                                value={instVars[v.name] ?? ""}
                                onChange={(e) =>
                                  setInstVars((prev) => ({ ...prev, [v.name]: e.target.value }))
                                }
                                placeholder={`输入 ${v.name}…`}
                              />
                            </div>
                          ))}
                          <div className={styles.actionsRow}>
                            <button
                              type="button"
                              className={styles.primaryBtn}
                              disabled={instBusy || !spaceId}
                              onClick={() => void handleInstantiate(tpl)}
                            >
                              {instBusy ? "创建中…" : `在「${spaceName || "当前空间"}」中创建并打开`}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className={styles.tabPanel} role="tabpanel" id={`${tabsId}-content`} aria-labelledby={`${tabsId}-prompts`}>
            {showPromptForm && (
              <form className={styles.formCard} onSubmit={(e) => void handleCreatePrompt(e)}>
                <div className={styles.formGrid}>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="prompt-slug">
                      Slug（MCP 唯一标识，仅字母/数字/-/_）
                    </label>
                    <input
                      id="prompt-slug"
                      className={styles.input}
                      value={pSlug}
                      onChange={(e) => setPSlug(e.target.value)}
                      placeholder="weekly-review"
                      required
                    />
                  </div>

                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="prompt-title">
                      展示标题
                    </label>
                    <input
                      id="prompt-title"
                      className={styles.input}
                      value={pTitle}
                      onChange={(e) => setPTitle(e.target.value)}
                      placeholder="周报复盘整理"
                      required
                    />
                  </div>

                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="prompt-args">
                      参数列表（逗号分隔）
                    </label>
                    <input
                      id="prompt-args"
                      className={styles.input}
                      value={pArgsInput}
                      onChange={(e) => setPArgsInput(e.target.value)}
                      placeholder="topic, audience"
                    />
                  </div>

                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="prompt-desc">
                      简短说明（可选）
                    </label>
                    <input
                      id="prompt-desc"
                      className={styles.input}
                      value={pDesc}
                      onChange={(e) => setPDesc(e.target.value)}
                      placeholder="供人类与 Agent 理解调用时机"
                    />
                  </div>

                  <div className={`${styles.field} ${styles.fieldFull}`}>
                    <label className={styles.label} htmlFor="prompt-body">
                      Prompt 模板正文
                    </label>
                    <textarea
                      id="prompt-body"
                      className={styles.textarea}
                      value={pTemplate}
                      onChange={(e) => setPTemplate(e.target.value)}
                      required
                    />
                  </div>
                </div>

                <div className={styles.actionsRow}>
                  <button type="submit" className={styles.primaryBtn} disabled={pSaving}>
                    {pSaving ? "保存中…" : "保存并同步 MCP"}
                  </button>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={() => setShowPromptForm(false)}
                  >
                    取消
                  </button>
                </div>
              </form>
            )}

            {promptLoading ? (
              <div className={styles.empty}>正在加载自定义 Prompt…</div>
            ) : prompts.length === 0 ? (
              <div className={styles.empty}>
                还没有自定义 Prompt。可以把提炼会议行动项、检查周报等常用指令保存下来。
              </div>
            ) : (
              <div className={styles.list}>
                {prompts.map((p) => {
                  const isOpen = renderingId === p.id;
                  return (
                    <div key={p.id} className={styles.card}>
                      <div className={styles.cardTop}>
                        <div className={styles.cardTitleGroup}>
                          <span className={styles.cardTitle}>{p.title}</span>
                          <span className={styles.slugBadge}>/{p.slug}</span>
                          <span className={styles.pill}>MCP 已同步</span>
                        </div>
                        <div className={styles.actionsRow}>
                          <button
                            type="button"
                            className={styles.secondaryBtn}
                            onClick={() => {
                              if (isOpen) {
                                setRenderingId(null);
                                setRenderedOut(null);
                              } else {
                                setRenderingId(p.id);
                                setRenderArgs({});
                                setRenderedOut(null);
                              }
                            }}
                          >
                            {isOpen ? "关闭试跑" : "渲染预览"}
                          </button>
                          <button
                            type="button"
                            className={`${styles.secondaryBtn} ${styles.dangerBtn}`}
                            onClick={() => void handleDeletePrompt(p)}
                          >
                            删除
                          </button>
                        </div>
                      </div>

                      {p.description && <p className={styles.cardDesc}>{p.description}</p>}
                      <pre className={styles.codePreview}>{p.template}</pre>

                      {isOpen && (
                        <div className={styles.inlineBox}>
                          {p.arguments.map((arg) => (
                            <div key={arg.name} className={styles.field}>
                              <label className={styles.label}>
                                参数 {arg.name}
                                {arg.required ? "（必填）" : ""}
                              </label>
                              <input
                                className={styles.input}
                                value={renderArgs[arg.name] ?? ""}
                                onChange={(e) =>
                                  setRenderArgs((prev) => ({
                                    ...prev,
                                    [arg.name]: e.target.value,
                                  }))
                                }
                                placeholder={`输入 ${arg.name}…`}
                              />
                            </div>
                          ))}
                          <div className={styles.actionsRow}>
                            <button
                              type="button"
                              className={styles.primaryBtn}
                              onClick={() => void handleRenderPrompt(p)}
                            >
                              执行渲染
                            </button>
                          </div>
                          {renderedOut !== null && (
                            <pre className={styles.codePreview}>{renderedOut}</pre>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            <details className={sharedStyles.details}>
              <summary>查看 Prompt 同步方式</summary>
              <p>已接入的 MCP 客户端可通过 <code>prompts/list</code> 和 <code>prompts/get</code> 使用此处的指令。</p>
            </details>
          </div>
        )}
      </div>
    </section>
  );
}
