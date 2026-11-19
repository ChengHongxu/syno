import { useEffect, useState, useCallback } from "react";
import { callOp } from "../lib/api.ts";
import styles from "./OrgPanel.module.css";

interface OrgMember {
  principalId: string;
  displayName: string;
  handle: string;
  role: string;
}

interface OrgView {
  id: string;
  slug: string;
  name: string;
  role: string;
  members: OrgMember[];
}

interface SsoConnection {
  id: string;
  kind: string;
  name: string;
  issuerUrl: string | null;
  clientId: string | null;
  metadataUrl: string | null;
  domains: string[];
  enabled: boolean;
  createdAt: string;
}

type Tab = "orgs" | "sso";

interface Props {
  token: string;
  onClose: () => void;
  embedded?: boolean;
}

const ROLE_LABEL: Record<string, string> = { owner: "所有者", admin: "管理员", member: "成员" };

export default function OrgPanel({ token, onClose, embedded = false }: Props) {
  const [tab, setTab] = useState<Tab>("orgs");
  const [orgs, setOrgs] = useState<OrgView[] | null>(null);
  const [selectedOrg, setSelectedOrg] = useState<string | null>(null);
  const [connections, setConnections] = useState<SsoConnection[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newSlug, setNewSlug] = useState("");
  const [newName, setNewName] = useState("");

  const loadOrgs = useCallback(() => {
    callOp<{ organizations: OrgView[] }>("org.list", {}, token)
      .then((d) => {
        setOrgs(d.organizations);
        if (d.organizations.length > 0 && !selectedOrg) {
          setSelectedOrg(d.organizations[0]!.id);
        }
      })
      .catch((e) => setError(String((e as Error)?.message ?? "加载失败")));
  }, [token, selectedOrg]);

  useEffect(() => { loadOrgs(); }, [loadOrgs]);

  useEffect(() => {
    if (!selectedOrg) return;
    callOp<{ connections: SsoConnection[] }>("sso.listConnections", { organizationId: selectedOrg }, token)
      .then((d) => setConnections(d.connections))
      .catch(() => setConnections([]));
  }, [selectedOrg, token]);

  async function createOrg() {
    if (!newSlug || !newName) return;
    setCreating(true);
    setError(null);
    try {
      await callOp("org.create", { slug: newSlug.trim(), name: newName.trim() }, token);
      setNewSlug("");
      setNewName("");
      loadOrgs();
    } catch (e: unknown) {
      setError((e as Error)?.message ?? "创建失败");
    } finally {
      setCreating(false);
    }
  }

  const activeOrg = orgs?.find((o) => o.id === selectedOrg);

  const inner = (
    <div
      className={embedded ? `${styles.panel} ${styles.panelEmbedded}` : styles.panel}
      role={embedded ? "region" : "dialog"}
      aria-label="组织与 SSO"
    >
      <div className={styles.header}>
        <h2 className={styles.title}>组织与 SSO</h2>
        {!embedded && (
          <button className={styles.closeBtn} onClick={onClose} aria-label="关闭">✕</button>
        )}
      </div>

      <div className={styles.tabs}>
          <button className={`${styles.tab} ${tab === "orgs" ? styles.tabActive : ""}`} onClick={() => setTab("orgs")}>组织成员</button>
          <button className={`${styles.tab} ${tab === "sso" ? styles.tabActive : ""}`} onClick={() => setTab("sso")}>SSO 连接</button>
        </div>

        {error && <div className={styles.errorBanner}>{error}</div>}

        <div className={styles.body}>
          {tab === "orgs" && (
            <>
              {/* 组织列表 */}
              <div className={styles.orgList}>
                {orgs === null && <div className={styles.loading}>加载中…</div>}
                {orgs?.map((o) => (
                  <button
                    key={o.id}
                    className={`${styles.orgItem} ${o.id === selectedOrg ? styles.orgItemActive : ""}`}
                    onClick={() => setSelectedOrg(o.id)}
                  >
                    <span className={styles.orgName}>{o.name}</span>
                    <span className={styles.orgSlug}>@{o.slug}</span>
                    <span className={styles.orgRole}>{ROLE_LABEL[o.role] ?? o.role}</span>
                  </button>
                ))}
                {orgs?.length === 0 && (
                  <div className={styles.empty}>还没有加入任何组织</div>
                )}
              </div>

              {/* 成员列表 */}
              {activeOrg && activeOrg.members.length > 0 && (
                <div className={styles.section}>
                  <h3 className={styles.sectionTitle}>{activeOrg.name} · 成员</h3>
                  <div className={styles.memberList}>
                    {activeOrg.members.map((m) => (
                      <div key={m.principalId} className={styles.memberRow}>
                        <span className={styles.memberName}>{m.displayName || m.handle}</span>
                        <span className={styles.memberHandle}>@{m.handle}</span>
                        <span className={`${styles.memberRole} ${m.role === "owner" ? styles.roleOwner : ""}`}>
                          {ROLE_LABEL[m.role] ?? m.role}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 创建组织 */}
              <div className={styles.section}>
                <h3 className={styles.sectionTitle}>创建新组织</h3>
                <div className={styles.createForm}>
                  <input
                    className={styles.input}
                    placeholder="slug（如 acme-corp）"
                    value={newSlug}
                    onChange={(e) => setNewSlug(e.target.value)}
                  />
                  <input
                    className={styles.input}
                    placeholder="组织名称"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                  <button className={styles.primaryBtn} onClick={createOrg} disabled={creating || !newSlug || !newName}>
                    {creating ? "创建中…" : "创建"}
                  </button>
                </div>
              </div>
            </>
          )}

          {tab === "sso" && (
            <>
              {!selectedOrg ? (
                <div className={styles.empty}>请先在「组织成员」中选择一个组织</div>
              ) : (
                <>
                  <div className={styles.section}>
                    <h3 className={styles.sectionTitle}>SSO 连接 · {activeOrg?.name}</h3>
                    {connections.length === 0 ? (
                      <div className={styles.empty}>还未配置 SSO 连接</div>
                    ) : (
                      <div className={styles.connList}>
                        {connections.map((c) => (
                          <div key={c.id} className={styles.connCard}>
                            <div className={styles.connRow}>
                              <span className={styles.connName}>{c.name}</span>
                              <span className={`${styles.kindBadge} ${c.kind === "oidc" ? styles.kindOidc : styles.kindSaml}`}>
                                {c.kind.toUpperCase()}
                              </span>
                              {!c.enabled && <span className={styles.disabledBadge}>已禁用</span>}
                            </div>
                            {c.issuerUrl && <div className={styles.connDetail}>Issuer: {c.issuerUrl}</div>}
                            {c.metadataUrl && <div className={styles.connDetail}>Metadata: {c.metadataUrl}</div>}
                            {c.domains.length > 0 && (
                              <div className={styles.connDetail}>邮箱域: {c.domains.join(", ")}</div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                  <SsoForm token={token} organizationId={selectedOrg} onCreated={() => {
                    callOp<{ connections: SsoConnection[] }>("sso.listConnections", { organizationId: selectedOrg }, token)
                      .then((d) => setConnections(d.connections))
                      .catch(() => {});
                  }} />
                </>
              )}
            </>
          )}
        </div>
      </div>
  );

  if (embedded) return inner;

  return (
    <div className={styles.overlay} onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      {inner}
    </div>
  );
}

function SsoForm({ token, organizationId, onCreated }: { token: string; organizationId: string; onCreated: () => void }) {
  const [kind, setKind] = useState<"oidc" | "saml">("oidc");
  const [name, setName] = useState("");
  const [issuerUrl, setIssuerUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [metadataUrl, setMetadataUrl] = useState("");
  const [domains, setDomains] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setErr(null);
    try {
      await callOp("sso.upsertConnection", {
        organizationId,
        kind,
        name: name.trim(),
        issuerUrl: issuerUrl.trim() || undefined,
        clientId: clientId.trim() || undefined,
        clientSecret: clientSecret.trim() || undefined,
        metadataUrl: metadataUrl.trim() || undefined,
        domains: domains.split(",").map((d) => d.trim()).filter(Boolean),
      }, token);
      setName(""); setIssuerUrl(""); setClientId(""); setClientSecret(""); setMetadataUrl(""); setDomains("");
      onCreated();
    } catch (e: unknown) {
      setErr((e as Error)?.message ?? "保存失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.section}>
      <h3 className={styles.sectionTitle}>添加 SSO 连接</h3>
      {err && <div className={styles.errorBanner}>{err}</div>}
      <div className={styles.ssoForm}>
        <div className={styles.kindToggle}>
          <button className={`${styles.kindBtn} ${kind === "oidc" ? styles.kindBtnActive : ""}`} onClick={() => setKind("oidc")}>OIDC</button>
          <button className={`${styles.kindBtn} ${kind === "saml" ? styles.kindBtnActive : ""}`} onClick={() => setKind("saml")}>SAML</button>
        </div>
        <input className={styles.input} placeholder="连接名称（如 公司 Okta）" value={name} onChange={(e) => setName(e.target.value)} />
        {kind === "oidc" ? (
          <>
            <input className={styles.input} placeholder="Issuer URL（如 https://accounts.google.com）" value={issuerUrl} onChange={(e) => setIssuerUrl(e.target.value)} />
            <input className={styles.input} placeholder="Client ID" value={clientId} onChange={(e) => setClientId(e.target.value)} />
            <input className={styles.input} type="password" placeholder="Client Secret" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} />
          </>
        ) : (
          <input className={styles.input} placeholder="Metadata URL" value={metadataUrl} onChange={(e) => setMetadataUrl(e.target.value)} />
        )}
        <input className={styles.input} placeholder="允许的邮箱域（逗号分隔，如 acme.com,acme.cn）" value={domains} onChange={(e) => setDomains(e.target.value)} />
        <button className={styles.primaryBtn} onClick={save} disabled={saving || !name}>
          {saving ? "保存中…" : "保存连接"}
        </button>
      </div>
    </div>
  );
}
