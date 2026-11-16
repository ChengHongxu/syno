import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** token 与空间 ID 优先取环境变量，其次读仓库根的 .tokens（与 verify-editor 一致）。 */
function readTokens(): { pat: string; spaceId?: string } {
  const fromEnv = { pat: process.env.HUMAN_PAT, spaceId: process.env.SPACE_ID };
  if (fromEnv.pat) return { pat: fromEnv.pat, spaceId: fromEnv.spaceId };
  try {
    const text = readFileSync(join(process.cwd(), ".tokens"), "utf-8");
    const get = (k: string) =>
      text.split("\n").find((l) => l.startsWith(`${k}=`))?.slice(k.length + 1).trim();
    const pat = get("HUMAN_PAT");
    if (pat) return { pat, spaceId: get("SPACE_ID") };
  } catch {
    // 没有 .tokens 就走下面的报错
  }
  throw new Error("缺少 token：设置 HUMAN_PAT，或在仓库根目录准备 .tokens（HUMAN_PAT=…）");
}

const { pat: PAT, spaceId } = readTokens();
if (!spaceId) throw new Error("缺少空间 ID：设置 SPACE_ID，或在 .tokens 里写 SPACE_ID=…");
const SPACE_ID = spaceId;
const BASE = "http://localhost:8787";

async function op(name: string, body: unknown) {
  const res = await fetch(`${BASE}/api/ops/${name}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${PAT}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${name} failed ${res.status}: ${text}`);
  }
  return res.json();
}

// 创建文档
async function createDoc(title: string, blocks: unknown[]) {
  const { node } = await op("node.create", { spaceId: SPACE_ID, type: "doc", title, blocks });
  console.log(`✓ 创建文档「${title}」 ${node.id}`);
  return node;
}

await createDoc("格式演示 — 标题与段落", [
  { type: "heading", props: { level: 1 }, text: "一级标题" },
  { type: "heading", props: { level: 2 }, text: "二级标题" },
  { type: "heading", props: { level: 3 }, text: "三级标题" },
  { type: "paragraph", text: "这是一段正文。Syno 采用块树结构存储内容，每个块独立可溯源，支持逐块回滚与作者标注。" },
  { type: "paragraph", text: "第二段落。段落之间有适当间距，行高 1.65，阅读体验接近 Notion。" },
]);

await createDoc("格式演示 — 列表", [
  { type: "heading", props: { level: 2 }, text: "无序列表" },
  {
    type: "bulletList",
    children: [
      { type: "listItem", children: [{ type: "paragraph", text: "苹果" }] },
      { type: "listItem", children: [{ type: "paragraph", text: "香蕉" }] },
      {
        type: "listItem",
        children: [
          { type: "paragraph", text: "橙子（嵌套列表）" },
          {
            type: "bulletList",
            children: [
              { type: "listItem", children: [{ type: "paragraph", text: "脐橙" }] },
              { type: "listItem", children: [{ type: "paragraph", text: "血橙" }] },
            ],
          },
        ],
      },
    ],
  },
  { type: "heading", props: { level: 2 }, text: "有序列表" },
  {
    type: "orderedList",
    children: [
      { type: "listItem", children: [{ type: "paragraph", text: "第一步：确认需求" }] },
      { type: "listItem", children: [{ type: "paragraph", text: "第二步：设计方案" }] },
      { type: "listItem", children: [{ type: "paragraph", text: "第三步：实施验证" }] },
    ],
  },
]);

await createDoc("格式演示 — 待办事项", [
  { type: "heading", props: { level: 2 }, text: "本周任务" },
  {
    type: "taskList",
    children: [
      { type: "taskItem", props: { checked: true },  children: [{ type: "paragraph", text: "完成 M0 地基（操作注册表、鉴权、审计链）" }] },
      { type: "taskItem", props: { checked: true },  children: [{ type: "paragraph", text: "完成 M1 编辑器（Tiptap + Yjs 实时协作）" }] },
      { type: "taskItem", props: { checked: true },  children: [{ type: "paragraph", text: "完成提案审批系统前端" }] },
      { type: "taskItem", props: { checked: false }, children: [{ type: "paragraph", text: "改进编辑器 UI（参考 Notion）" }] },
      { type: "taskItem", props: { checked: false }, children: [{ type: "paragraph", text: "添加深色主题支持" }] },
      { type: "taskItem", props: { checked: false }, children: [{ type: "paragraph", text: "M2：Agent 写作与人机协作" }] },
    ],
  },
]);

await createDoc("格式演示 — 引用与代码", [
  { type: "heading", props: { level: 2 }, text: "引用块" },
  { type: "blockquote", children: [
    { type: "paragraph", text: "知识不是存储的，而是在使用中生长的。" },
  ]},
  { type: "blockquote", children: [
    { type: "paragraph", text: "The best way to predict the future is to invent it. — Alan Kay" },
  ]},
  { type: "heading", props: { level: 2 }, text: "行内代码" },
  {
    type: "paragraph",
    content: [
      { type: "text", text: "使用 " },
      { type: "text", text: "node.create", marks: ["code"] },
      { type: "text", text: " 操作创建文档，使用 " },
      { type: "text", text: "node.setBlocks", marks: ["code"] },
      { type: "text", text: " 更新块内容。" },
    ],
  },
  { type: "heading", props: { level: 2 }, text: "代码块" },
  {
    type: "codeBlock",
    props: { language: "typescript" },
    text: `// 通过 API 创建文档
const res = await fetch('/api/ops/node.create', {
  method: 'POST',
  headers: { Authorization: \`Bearer \${token}\` },
  body: JSON.stringify({
    spaceId: 'your-space-id',
    type: 'doc',
    title: '新文档',
    blocks: [
      { type: 'paragraph', text: 'Hello, Syno!' }
    ],
  }),
});`,
  },
]);

await createDoc("格式演示 — 富文本样式", [
  { type: "heading", props: { level: 2 }, text: "文字样式" },
  {
    type: "paragraph",
    content: [
      { type: "text", text: "普通文字、" },
      { type: "text", text: "加粗文字", marks: ["bold"] },
      { type: "text", text: "、" },
      { type: "text", text: "斜体文字", marks: ["italic"] },
      { type: "text", text: "、" },
      { type: "text", text: "加粗斜体", marks: ["bold", "italic"] },
      { type: "text", text: "、" },
      { type: "text", text: "删除线", marks: ["strike"] },
      { type: "text", text: "、" },
      { type: "text", text: "下划线", marks: ["underline"] },
      { type: "text", text: "。" },
    ],
  },
  { type: "heading", props: { level: 2 }, text: "链接" },
  {
    type: "paragraph",
    content: [
      { type: "text", text: "访问 " },
      { type: "text", text: "Tiptap 文档", marks: [{ type: "link", attrs: { href: "https://tiptap.dev" } }] },
      { type: "text", text: " 了解编辑器扩展开发。" },
    ],
  },
]);

console.log("\n✅ 所有测试文档创建完成");
console.log("   打开 http://localhost:5173 使用以下 token 登录：");
console.log(`   ${PAT}`);
