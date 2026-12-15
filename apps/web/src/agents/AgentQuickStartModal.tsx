/**
 * 3 分钟接入你的第一个 Agent（引导向导）。
 *
 * 将「创建/选择 Agent → 签发一次性 PAT → 复制 Claude Code / Claude Desktop / Cursor MCP 配置 →
 * 现场联通性自检」收拢在一个轻量模态窗内，无需来回翻找设置面板与文档。
 */
import { useEffect, useMemo, useState } from "react";
import { Button, DialogFooter, Modal } from "@syno/ui";
import { authHeaders, callOp } from "../lib/api.ts";
import { AGENT_TRUST_LEVELS, formatAgentTrustLevel, formatPrincipalAccountStatus } from "../lib/domain-labels.ts";
import { AgentIcon, CheckIcon, CopyIcon } from "../components/icons.tsx";
import { formatAgentDisplayName } from "./agent-tasks.ts";
import styles from "./AgentQuickStartModal.module.css";

interface AgentItem {
  id: string;
  handle: string;
  displayName: string;
  agentKind: string | null;
  trustLevel: number;
  status: string;
}

type ClientTab = "claude-code" | "claude-desktop" | "cursor";

interface ProbeStep {
  name: string;
  ok: boolean;
  detail: string;
}

export interface AgentQuickStartModalProps {
  open: boolean;
  token: string;
  onClose: () => void;
  onAgentCreated?: () => void;
}

const PRESET_KINDS = [
  { id: "claude-code", label: "Claude Code" },
  { id: "claude-desktop", label: "Claude Desktop" },
  { id: "cursor", label: "Cursor" },
  { id: "codex", label: "Codex / 自定义" },
] as const;

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export default function AgentQuickStartModal({
  open,
  token,
  onClose,
  onAgentCreated,
}: AgentQuickStartModalProps) {
  const [agents, setAgents] = useState<AgentItem[]>([]);
  const [loadingAgents, setLoadingAgents] = useState(false);
  const [mode, setMode] = useState<"create" | "existing">("create");
  const [selectedAgentId, setSelectedAgentId] = useState("");

  // 快速新建 Agent 表单
  const [agentKind, setAgentKind] = useState<string>("claude-code");
  const [handle, setHandle] = useState("claude-assistant");
  const [displayName, setDisplayName] = useState("Claude 协作助手");
  const [initialRelation, setInitialRelation] = useState<"viewer" | "commenter" | "editor">("viewer");
  const [trustLevel, setTrustLevel] = useState(1);

  // 凭据签发状态
  const [minting, setMinting] = useState(false);
  const [mintError, setMintError] = useState<string | null>(null);
  const [mintedPat, setMintedPat] = useState<string | null>(null);
  const [mintedAgentName, setMintedAgentName] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // MCP 端点与客户端配置
  const [mcpUrl, setMcpUrl] = useState(`${window.location.origin}/mcp`);
  const [clientTab, setClientTab] = useState<ClientTab>("claude-code");

  // 联通性自检
  const [probing, setProbing] = useState(false);
  const [probeSteps, setProbeSteps] = useState<ProbeStep[] | null>(null);
  const [probeElapsedMs, setProbeElapsedMs] = useState<number | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingAgents(true);
    setMintError(null);

    void callOp<{ principals: AgentItem[] }>("principal.list", { kind: "agent" }, token)
      .then((res) => {
        if (cancelled) return;
        const active = res.principals.filter((a) => a.status === "active");
        setAgents(active);
        if (active.length > 0) {
          setSelectedAgentId((prev) => prev || active[0]!.id);
          setMode("existing");
        } else {
          setMode("create");
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingAgents(false);
      });

    void fetch("/.well-known/oauth-protected-resource")
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { resource?: string } | null) => {
        if (!cancelled && d?.resource) setMcpUrl(d.resource);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [open, token]);

  const effectiveToken = mintedPat ?? "<YOUR_SYNO_PAT>";

  const snippet = useMemo(() => {
    if (clientTab === "claude-code") {
      return `claude mcp add --transport http syno ${mcpUrl} \\\n  --header "Authorization: Bearer ${effectiveToken}"`;
    }
    if (clientTab === "claude-desktop") {
      return JSON.stringify(
        {
          mcpServers: {
            syno: {
              url: mcpUrl,
              headers: {
                Authorization: `Bearer ${effectiveToken}`,
              },
            },
          },
        },
        null,
        2,
      );
    }
    return JSON.stringify(
      {
        mcpServers: {
          syno: {
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${effectiveToken}`,
            },
          },
        },
      },
      null,
      2,
    );
  }, [clientTab, mcpUrl, effectiveToken]);

  async function handleCopy(key: string, value: string) {
    const ok = await copyText(value);
    if (!ok) return;
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((cur) => (cur === key ? null : cur));
    }, 1800);
  }

  async function handleMintCredential() {
    setMinting(true);
    setMintError(null);
    try {
      let targetId = selectedAgentId;
      let targetLabel = agents.find((a) => a.id === selectedAgentId)?.displayName ?? "";

      if (mode === "create") {
        const cleanHandle = handle.trim().toLowerCase();
        const cleanName = displayName.trim();
        if (!/^[a-z0-9_-]{2,40}$/.test(cleanHandle)) {
          throw new Error("Handle 需为 2–40 位小写字母、数字、_ 或 -");
        }
        if (!cleanName) {
          throw new Error("请填写 Agent 显示名称");
        }
        const created = await callOp<{ agent: AgentItem }>(
          "agent.create",
          {
            handle: cleanHandle,
            displayName: cleanName,
            agentKind: agentKind || undefined,
            initialRelation,
            trustLevel,
          },
          token,
        );
        targetId = created.agent.id;
        targetLabel = created.agent.displayName;
        setAgents((prev) => [created.agent, ...prev]);
        setSelectedAgentId(created.agent.id);
        setMode("existing");
        onAgentCreated?.();
      } else if (!targetId) {
        throw new Error("请先选择一个 Agent");
      }

      const res = await fetch("/api/credentials", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...authHeaders(token) },
        body: JSON.stringify({
          agentId: targetId,
          label: "快速接入向导",
          expiresInHours: 90 * 24,
        }),
      });
      const data = (await res.json()) as { token?: string; error?: { message?: string } };
      if (!res.ok || !data.token) {
        throw new Error(data.error?.message ?? `签发令牌失败（HTTP ${res.status}）`);
      }

      setMintedPat(data.token);
      setMintedAgentName(targetLabel);
      setProbeSteps(null);
    } catch (err) {
      setMintError(err instanceof Error ? err.message : String(err));
    } finally {
      setMinting(false);
    }
  }

  async function handleRunProbe() {
    setProbing(true);
    setProbeSteps(null);
    const t0 = performance.now();
    const steps: ProbeStep[] = [];

    try {
      // 1. OAuth / MCP 元数据发现
      const wellKnownRes = await fetch("/.well-known/oauth-protected-resource");
      if (wellKnownRes.ok) {
        const meta = (await wellKnownRes.json()) as { resource?: string };
        steps.push({
          name: "发现元数据",
          ok: true,
          detail: meta.resource ?? mcpUrl,
        });
      } else {
        steps.push({
          name: "发现元数据",
          ok: false,
          detail: `HTTP ${wellKnownRes.status}`,
        });
      }

      // 2. MCP tools/list 握手
      const listRes = await fetch("/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      if (listRes.ok) {
        const listJson = (await listRes.json()) as {
          result?: { tools?: Array<{ name: string }> };
          error?: { message?: string };
        };
        const count = listJson.result?.tools?.length ?? 0;
        steps.push({
          name: "MCP 工具清单",
          ok: count > 0,
          detail: count > 0 ? `已暴露 ${count} 个标准操作工具` : listJson.error?.message ?? "返回工具数为 0",
        });
      } else {
        steps.push({
          name: "MCP 工具清单",
          ok: false,
          detail: `HTTP ${listRes.status}`,
        });
      }

      // 3. 若已签发 PAT，用新 PAT 实测 principal_whoami 鉴权链路
      if (mintedPat) {
        const whoRes = await fetch("/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${mintedPat}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "principal_whoami", arguments: {} },
          }),
        });
        if (whoRes.ok) {
          const whoJson = (await whoRes.json()) as {
            result?: {
              isError?: boolean;
              content?: Array<{ text?: string }>;
            };
            error?: { message?: string };
          };
          const rawText = whoJson.result?.content?.[0]?.text ?? "";
          let identity = mintedAgentName ?? "Agent";
          try {
            const parsed = JSON.parse(rawText) as {
              principal?: { displayName?: string; handle?: string; trustLevel?: number };
            };
            if (parsed.principal?.handle) {
              identity = `${parsed.principal.displayName ?? ""} (@${parsed.principal.handle} · L${parsed.principal.trustLevel ?? 0})`;
            }
          } catch {
            /* keep default identity */
          }
          const ok = !whoJson.error && !whoJson.result?.isError;
          steps.push({
            name: "Agent 凭据鉴权",
            ok,
            detail: ok ? `已验证身份：${identity}` : whoJson.error?.message ?? "鉴权失败",
          });
        } else {
          steps.push({
            name: "Agent 凭据鉴权",
            ok: false,
            detail: `HTTP ${whoRes.status}`,
          });
        }
      }
    } catch (err) {
      steps.push({
        name: "网络请求",
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProbeElapsedMs(Math.max(1, Math.round(performance.now() - t0)));
      setProbeSteps(steps);
      setProbing(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="3 分钟接入你的第一个 Agent"
      size="lg"
      footer={
        <DialogFooter>
          <Button type="button" variant="primary" onClick={onClose}>完成</Button>
        </DialogFooter>
      }
    >
      <div className={styles.root} data-testid="agent-quickstart-modal">
        <div className={styles.intro}>
          <span className={styles.introBadge}>
            <AgentIcon size={16} />
          </span>
          <p className={styles.introText}>
            Syno 通过标准 <strong>MCP (Streamable HTTP)</strong> 把你的知识库直接开放给 Claude Code、Claude Desktop、Cursor 等 Agent。按下面三步即可完成连接并验证。
          </p>
        </div>

        {/* ── Step 1: 创建或选择 Agent 并生成凭据 ── */}
        <section className={styles.step}>
          <div className={styles.stepHead}>
            <span className={styles.stepNum}>1</span>
            <h3 className={styles.stepTitle}>选择或创建 Agent，并签发访问令牌</h3>
            {agents.length > 0 && (
              <div className={styles.modeSwitch}>
                <button
                  type="button"
                  className={styles.modeBtn}
                  data-active={mode === "existing" ? "true" : undefined}
                  onClick={() => setMode("existing")}
                >
                  {formatPrincipalAccountStatus("active")} Agent（{agents.length}）
                </button>
                <button
                  type="button"
                  className={styles.modeBtn}
                  data-active={mode === "create" ? "true" : undefined}
                  onClick={() => setMode("create")}
                >
                  新建 Agent
                </button>
              </div>
            )}
          </div>

          {loadingAgents ? (
            <p className={styles.muted}>正在读取工作区 Agent…</p>
          ) : mode === "existing" && agents.length > 0 ? (
            <div className={styles.inlineRow}>
              <select
                className={styles.select}
                value={selectedAgentId}
                onChange={(e) => setSelectedAgentId(e.target.value)}
                aria-label="选择已有 Agent"
              >
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {formatAgentDisplayName(a.displayName, a.trustLevel)} (@{a.handle} · {formatAgentTrustLevel(Math.min(a.trustLevel, 3))?.label ?? "未知信任等级"})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={minting || !selectedAgentId}
                onClick={() => void handleMintCredential()}
              >
                {minting ? "签发中…" : mintedPat ? "重新签发 PAT" : "生成连接令牌 (PAT)"}
              </button>
            </div>
          ) : (
            <div className={styles.createForm}>
              <div className={styles.chipRow}>
                {PRESET_KINDS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={styles.kindChip}
                    data-active={agentKind === preset.id ? "true" : undefined}
                    onClick={() => {
                      setAgentKind(preset.id);
                      if (preset.id === "claude-code") {
                        setHandle("claude-code");
                        setDisplayName("Claude Code 助手");
                        setClientTab("claude-code");
                      } else if (preset.id === "claude-desktop") {
                        setHandle("claude-desktop");
                        setDisplayName("Claude Desktop 助手");
                        setClientTab("claude-desktop");
                      } else if (preset.id === "cursor") {
                        setHandle("cursor-agent");
                        setDisplayName("Cursor 协作助手");
                        setClientTab("cursor");
                      } else {
                        setHandle("my-agent");
                        setDisplayName("自定义 Agent");
                      }
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
              <div className={styles.fieldGrid}>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>Handle</span>
                  <input
                    className={styles.input}
                    value={handle}
                    onChange={(e) => setHandle(e.target.value)}
                    placeholder="claude-code"
                  />
                </label>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>显示名称</span>
                  <input
                    className={styles.input}
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Claude Code 助手"
                  />
                </label>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>初始权限</span>
                  <select
                    className={styles.select}
                    value={initialRelation}
                    onChange={(e) => setInitialRelation(e.target.value as "viewer" | "commenter" | "editor")}
                  >
                    <option value="viewer">只读（推荐：最小权限）</option>
                    <option value="commenter">可评论（浏览 + 评论）</option>
                    <option value="editor">可编辑（可读写并走提案）</option>
                  </select>
                </label>
                <label className={styles.field}>
                  <span className={styles.fieldLabel}>初始信任等级</span>
                  <select
                    className={styles.select}
                    value={trustLevel}
                    onChange={(e) => setTrustLevel(Number(e.target.value))}
                  >
                    {AGENT_TRUST_LEVELS.slice(0, 3).map((stage, level) => (
                      <option key={stage.code} value={level}>{stage.label} · {stage.summary}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className={styles.createActionRow}>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={minting}
                  onClick={() => void handleMintCredential()}
                  data-testid="quickstart-mint-btn"
                >
                  {minting ? "创建并签发中…" : "创建 Agent 并生成连接令牌"}
                </button>
              </div>
            </div>
          )}

          {mintError && <p className={styles.errorText}>{mintError}</p>}

          {mintedPat && (
            <div className={styles.tokenBox}>
              <div className={styles.tokenHead}>
                <span className={styles.tokenTitle}>
                  已为「{mintedAgentName}」签发令牌（仅显示这一次，请及时复制）
                </span>
                <button
                  type="button"
                  className={styles.copyBtn}
                  onClick={() => void handleCopy("pat", mintedPat)}
                >
                  {copiedKey === "pat" ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
                  <span>{copiedKey === "pat" ? "已复制" : "复制 PAT"}</span>
                </button>
              </div>
              <code className={styles.tokenValue}>{mintedPat}</code>
            </div>
          )}
        </section>

        {/* ── Step 2: 复制客户端 MCP 配置 ── */}
        <section className={styles.step}>
          <div className={styles.stepHead}>
            <span className={styles.stepNum}>2</span>
            <h3 className={styles.stepTitle}>复制配置到你的 Agent 客户端</h3>
            <span className={styles.endpointBadge} title={mcpUrl}>
              {mcpUrl}
            </span>
          </div>

          <div className={styles.tabs} role="tablist" aria-label="客户端配置">
            <button
              type="button"
              role="tab"
              aria-selected={clientTab === "claude-code"}
              className={styles.tabBtn}
              data-active={clientTab === "claude-code" ? "true" : undefined}
              onClick={() => setClientTab("claude-code")}
            >
              Claude Code CLI
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={clientTab === "claude-desktop"}
              className={styles.tabBtn}
              data-active={clientTab === "claude-desktop" ? "true" : undefined}
              onClick={() => setClientTab("claude-desktop")}
            >
              Claude Desktop
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={clientTab === "cursor"}
              className={styles.tabBtn}
              data-active={clientTab === "cursor" ? "true" : undefined}
              onClick={() => setClientTab("cursor")}
            >
              Cursor (.cursor/mcp.json)
            </button>
          </div>

          <div className={styles.codeCard}>
            <div className={styles.codeHeader}>
              <span className={styles.codeHint}>
                {clientTab === "claude-code"
                  ? "在终端中执行以下一行命令："
                  : clientTab === "claude-desktop"
                    ? "粘贴到 claude_desktop_config.json："
                    : "粘贴到项目根目录 .cursor/mcp.json："}
              </span>
              <button
                type="button"
                className={styles.copyBtn}
                onClick={() => void handleCopy("snippet", snippet)}
              >
                {copiedKey === "snippet" ? <CheckIcon size={16} /> : <CopyIcon size={16} />}
                <span>{copiedKey === "snippet" ? "已复制" : "复制配置"}</span>
              </button>
            </div>
            <pre className={styles.codePre}>
              <code>{snippet}</code>
            </pre>
          </div>
        </section>

        {/* ── Step 3: 现场联通性自检 ── */}
        <section className={styles.step}>
          <div className={styles.stepHead}>
            <span className={styles.stepNum}>3</span>
            <h3 className={styles.stepTitle}>测试 MCP 端点与凭据联通性</h3>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={probing}
              onClick={() => void handleRunProbe()}
              data-testid="quickstart-probe-btn"
            >
              {probing ? "正在检测…" : "立即检测连接"}
            </button>
          </div>

          {probeSteps ? (
            <div className={styles.probeList}>
              {probeSteps.map((s) => (
                <div
                  key={s.name}
                  className={styles.probeRow}
                  data-ok={s.ok ? "true" : "false"}
                >
                  <span className={styles.probeDot} aria-hidden />
                  <span className={styles.probeName}>{s.name}</span>
                  <span className={styles.probeDetail}>{s.detail}</span>
                </div>
              ))}
              {probeElapsedMs !== null && (
                <p className={styles.muted}>检测完成 · 耗时 {probeElapsedMs} ms</p>
              )}
            </div>
          ) : (
            <p className={styles.muted}>
              点击「立即检测连接」，现场验证 MCP 元数据发现、工具列表{mintedPat ? "以及刚签发的 Agent 凭据身份" : ""}。
            </p>
          )}
        </section>
      </div>
    </Modal>
  );
}
