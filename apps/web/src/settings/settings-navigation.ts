import { SPACE_LABEL, WORKSPACE_LABEL } from "../lib/domain-labels.ts";

type SettingsSection =
  | "account" | "preferences" | "shortcuts"
  | "general" | "spaces" | "members" | "tags" | "permissions"
  | "templates" | "automations" | "mcpApps"
  | "webhooks" | "portability" | "audit" | "ops";

export type SettingsTab = SettingsSection | "agents" | "import" | "export";

interface SettingsItem {
  id: SettingsSection;
  label: string;
  keywords: string;
}

export const SETTINGS_GROUPS: ReadonlyArray<{ label: string; scope: string; items: readonly SettingsItem[] }> = [
  {
    label: "个人账户",
    scope: "仅影响当前登录账号",
    items: [
      { id: "account", label: "个人资料与安全", keywords: "账号 姓名 邮箱 密码 会话 令牌 account profile security" },
      { id: "preferences", label: "外观与偏好", keywords: "偏好设置 主题 浅色 深色 跟随系统 强调色 笔迹色 字体 appearance theme font" },
      { id: "shortcuts", label: "快捷键", keywords: "键盘 组合键 自定义快捷键 录制 shortcut keyboard keybinding" },
    ],
  },
  {
    label: WORKSPACE_LABEL,
    scope: `影响整个${WORKSPACE_LABEL}的成员、${SPACE_LABEL}与默认配置`,
    items: [
      { id: "general", label: `${WORKSPACE_LABEL}概览`, keywords: "通用 基本信息 名称 统计 general workspace" },
      { id: "spaces", label: `${SPACE_LABEL}管理`, keywords: "新建 改名 图标 归档 恢复 删除 协作准则 space" },
      { id: "members", label: "成员管理", keywords: "人员 人类 团队 邀请 停用 members people users" },
      { id: "tags", label: "标签管理", keywords: "重命名 合并 移除 tags" },
      { id: "permissions", label: "权限与授权", keywords: "角色 诊断 访问控制 块级 permissions roles acl grants" },
    ],
  },
  {
    label: "扩展与自动化",
    scope: "模板、自动化规则与沙箱扩展",
    items: [
      { id: "templates", label: "模板与 Prompt", keywords: "template skill 变量 提示词" },
      { id: "automations", label: "自动化规则", keywords: "automation 触发器 定时 派单 cron dsl 工作流" },
      { id: "mcpApps", label: "MCP Apps", keywords: "widget iframe sandbox sep-1865 扩展 插件 沙箱 组件" },
    ],
  },
  {
    label: "开发者与运维",
    scope: "集成订阅、数据迁移、审计与运维",
    items: [
      { id: "webhooks", label: "事件订阅", keywords: "webhook 回调 推送通知" },
      { id: "portability", label: "数据导入与导出", keywords: "全库 打包 vault obsidian notion markdown zip import export" },
      { id: "audit", label: "审计导出", keywords: "日志 变更 哈希链 jsonl csv audit" },
      { id: "ops", label: "备份与升级", keywords: "恢复 迁移 校验 backup restore upgrade" },
    ],
  },
];

export function normalizeSettingsTab(tab: string | undefined): SettingsTab {
  if (tab === "agents" || tab === "import" || tab === "export") return tab;
  return SETTINGS_GROUPS.flatMap((group) => group.items).find((item) => item.id === tab)?.id ?? "general";
}

export function filterSettingsGroups(query: string) {
  const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return SETTINGS_GROUPS;
  return SETTINGS_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => {
      const text = `${group.label} ${item.label} ${item.id} ${item.keywords}`.toLocaleLowerCase();
      return terms.every((term) => text.includes(term));
    }),
  })).filter((group) => group.items.length > 0);
}

export function singleMatchingSettingsTab(groups: ReturnType<typeof filterSettingsGroups>) {
  return groups.length === 1 && groups[0]?.items.length === 1 ? groups[0].items[0]?.id : undefined;
}

export function settingsSection(tab: SettingsTab) {
  return tab === "import" || tab === "export" ? "portability" : tab;
}
