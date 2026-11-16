/**
 * 单向本地镜像：把空间持续写出为 vault/ 目录。
 *
 * 只写不读。外部对 vault 的改动不会回流，想反向同步走「导入提案」。
 * 这条规则是刻意的：双向同步要解决冲突、删除判定、重命名追踪，
 * 每一件都能吃掉数周，而它并不能让笔记变得更好用。
 *
 * 文件布局（与 Obsidian vault 直接兼容）：
 *   vault/<空间名>/<文档标题>.md
 *   vault/<空间名>/<集合名>/<记录标题>.md      ← record 渲染成字段清单
 *   vault/_attachments/                        ← 附件（M1 暂不产出）
 *
 * 三条边界：
 * 1. 文件名去重靠 ID 兜底：两篇同名文档直接覆盖会悄悄丢内容，
 *    所以重名时追加 ID 前缀。
 * 2. 写到临时文件再 rename。中途崩溃不会留下半截 .md，
 *    而半截文件在被 grep 时是最难分辨的假信息。
 * 3. 路径必须校验。标题里的 `../` 能把文件写到 vault 外面，
 *    这不是理论问题 —— 标题来自用户输入与 Agent 输出。
 */
import { mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { Pool } from "pg";
import { isBlockTree, type BlockTree } from "@syno/blocks";
import { treeToMarkdown } from "@syno/editor";

export interface MirrorNode {
  id: string;
  type: string;
  title: string;
  props: Record<string, unknown>;
  doc: unknown;
  parentId: string | null;
  spaceId: string;
  spaceName: string;
  sortKey: string;
}

export interface MirrorResult {
  root: string;
  written: number;
  skipped: number;
  /** 本次删掉的旧文件（上一轮写过、这一轮不再存在） */
  removed: number;
  files: string[];
}

/**
 * 上一轮写过哪些文件。落盘但不暴露给用户：它只为「精确删除」服务。
 *
 * 为什么要清单而不是「删掉目录里所有多余的 .md」：vault 很可能会被
 * 人放进别的工具打开，用户也可能自己往里搁笔记。只有我们亲手写过的
 * 文件才归我们删；清单之外的任何文件一律不碰。
 */
const MANIFEST = ".syno-mirror.json";

interface Manifest {
  spaceId: string;
  files: string[];
}

/**
 * 把一个空间写出到 `root` 目录。
 *
 * 不做增量对比：一次全量重写。vault 是投影，不是工作区；几百个
 * 文件的全量写通常在百毫秒级，换来的是「目录内容永远等于当前真相」。
 * 真正需要增量的场景（上万文档）应该换成熟的任务队列，而不是在这里猜。
 */
export async function mirrorSpace(pool: Pool, spaceId: string, root: string): Promise<MirrorResult> {
  const dir = resolve(root);
  await mkdir(dir, { recursive: true });

  const nodes = await loadNodes(pool, spaceId);
  const files: string[] = [];
  let skipped = 0;

  // 先按父节点分组，保证集合下的 record 写进集合目录
  const byParent = new Map<string | null, MirrorNode[]>();
  for (const n of nodes) {
    const list = byParent.get(n.parentId) ?? [];
    list.push(n);
    byParent.set(n.parentId, list);
  }

  const used = new Set<string>();

  const walk = async (parentId: string | null, current: string): Promise<void> => {
    for (const node of byParent.get(parentId) ?? []) {
      if (node.type === "view") {
        skipped++; // 视图是查询结果，不是内容，不落盘
        continue;
      }
      if (node.type === "collection") {
        const sub = uniquePath(used, current, safeName(node.title || "未命名集合"));
        await mkdir(sub, { recursive: true });
        await walk(node.id, sub);
        continue;
      }

      const body = renderNode(node);
      if (body === null) {
        skipped++;
        continue;
      }

      const file = uniquePath(used, current, `${safeName(node.title || "无标题")}.md`);
      await writeAtomic(file, body);
      // 相对 vault 根，而不是当前目录：清单要能跨层级定位文件
      files.push(toPosix(relative(dir, file)));
    }
  };

  await walk(null, dir);

  const removed = await pruneStale(dir, spaceId, files);
  await writeManifest(dir, spaceId, files);

  return { root: dir, written: files.length, skipped, removed, files };
}

/**
 * 删除上一轮写过、这一轮已经不存在的文件。
 *
 * 只删清单里记录过的路径 —— 用户往 vault 里放的东西不在清单上，
 * 所以不会被误删。文件被删空的集合目录顺手收掉，但根目录永远保留。
 */
async function pruneStale(dir: string, spaceId: string, keep: string[]): Promise<number> {
  const prev = await readManifest(dir, spaceId);
  if (!prev) return 0;

  const live = new Set(keep);
  let removed = 0;
  const touchedDirs = new Set<string>();

  for (const rel of prev.files) {
    if (live.has(rel)) continue;
    const abs = resolve(dir, rel);
    // 清单可能被手工改过，穿越到 vault 外的路径一律不删
    if (!isInsideRoot(dir, abs)) continue;
    try {
      await unlink(abs);
      removed++;
      touchedDirs.add(resolve(abs, ".."));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }

  for (const d of touchedDirs) await pruneEmptyDirs(dir, d);
  return removed;
}

/** 自下而上收掉空目录，遇到非空目录或 vault 根就停 */
async function pruneEmptyDirs(root: string, start: string): Promise<void> {
  let current = start;
  while (current !== root && isInsideRoot(root, current)) {
    const entries = await readdir(current);
    if (entries.length > 0) return;
    await rmdir(current);
    current = resolve(current, "..");
  }
}

async function readManifest(dir: string, spaceId: string): Promise<Manifest | null> {
  try {
    const raw = await readFile(join(dir, MANIFEST), "utf8");
    const parsed = JSON.parse(raw) as Partial<Manifest>;
    // 换了空间就当作没有清单：宁可多留一轮，也不要拿别人的清单删自己的文件
    if (parsed.spaceId !== spaceId || !Array.isArray(parsed.files)) return null;
    return { spaceId, files: parsed.files.filter((f): f is string => typeof f === "string") };
  } catch {
    return null;
  }
}

async function writeManifest(dir: string, spaceId: string, files: string[]): Promise<void> {
  const manifest: Manifest = { spaceId, files: [...files].sort() };
  await writeAtomic(join(dir, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");
}

function toPosix(p: string): string {
  return sep === "/" ? p : p.split(sep).join("/");
}

/** 落盘内容：doc 是 Markdown 正文；record 是字段清单；其余是占位。 */
function renderNode(node: MirrorNode): string | null {
  if (node.type === "doc") {
    const tree: BlockTree | null = isBlockTree(node.doc) ? node.doc : null;
    if (!tree) return `# ${node.title || "无标题"}\n`;
    const body = treeToMarkdown(tree);
    // 空文档也写成带标题的文件，否则整个文档在 vault 里消失
    return body.trim() ? body : `# ${node.title || "无标题"}\n`;
  }

  if (node.type === "record") {
    const lines = [`# ${node.title || "未命名记录"}`, ""];
    for (const [key, value] of Object.entries(node.props)) {
      if (value === undefined || value === null || value === "") continue;
      const text = Array.isArray(value) ? value.join(", ") : String(value);
      lines.push(`- **${key}**: ${text}`);
    }
    return lines.join("\n") + "\n";
  }

  // file / link / canvas：M1 只留占位，不要在没有实现时假装同步
  return `# ${node.title || "未命名"}\n\n<!-- 类型 ${node.type} 暂未镜像到 Markdown -->\n`;
}

async function loadNodes(pool: Pool, spaceId: string): Promise<MirrorNode[]> {
  const res = await pool.query<{
    id: string;
    type: string;
    title: string;
    props: Record<string, unknown>;
    doc: unknown;
    parent_id: string | null;
    space_id: string;
    space_name: string;
    sort_key: string;
  }>(
    `select n.id, n.type, n.title, n.props, n.doc, n.parent_id, n.space_id,
            s.name as space_name, n.sort_key
       from nodes n
       join spaces s on s.id = n.space_id
      where n.space_id = $1 and n.deleted_at is null
      order by n.sort_key collate "C"`,
    [spaceId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    props: r.props,
    doc: r.doc,
    parentId: r.parent_id,
    spaceId: r.space_id,
    spaceName: r.space_name,
    sortKey: r.sort_key,
  }));
}

/**
 * 文件名清洗。
 * Windows 保留字符、路径分隔符、控制字符都要去掉；再裁长度，
 * 否则长标题 + 目录深度可能超过文件系统 PATH_MAX。
 */
export function safeName(name: string): string {
  const cleaned = name
    .replace(/[\/\\:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "") // 前导点会变成隐藏文件
    .trim();
  const cut = cleaned.slice(0, 80).trim() || "无标题";
  return cut === "." || cut === ".." ? "无标题" : cut;
}

/**
 * 给每个空间分配一个目录名。
 *
 * 空间名不是唯一键（测试数据里能轻松建出六个「M0 验收」），而目录名是。
 * 重名时追加 ID 尾号而不是序号：序号取决于遍历顺序，删掉一个空间就会
 * 让其余空间的目录整体改名，vault 里已经建立的链接（[[笔记/某文档]]）
 * 会全部断掉。ID 尾号对同一个空间永远不变。
 */
export function assignSpaceDirs(spaces: { id: string; name: string }[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const s of spaces) {
    const base = safeName(s.name);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }

  const used = new Set<string>();
  const out = new Map<string, string>();
  for (const s of spaces) {
    const base = safeName(s.name);
    let dir = (counts.get(base) ?? 0) > 1 ? `${base}-${s.id.slice(-6)}` : base;
    // 尾号也撞上（同 ID 后缀不同空间）时兜一层序号，保证一定唯一
    const stem = dir;
    let n = 2;
    while (used.has(dir)) dir = `${stem} (${n++})`;
    used.add(dir);
    out.set(s.id, dir);
  }
  return out;
}

/** 同名去重：第二次出现时加序号，避免不同文档互相覆盖 */
function uniquePath(used: Set<string>, dir: string, base: string): string {
  const isDir = !base.endsWith(".md");
  const stem = isDir ? base : base.slice(0, -3);
  const ext = isDir ? "" : ".md";

  let candidate = join(dir, `${stem}${ext}`);
  let n = 2;
  while (used.has(candidate)) {
    candidate = join(dir, `${stem} (${n})${ext}`);
    n++;
  }
  used.add(candidate);
  return candidate;
}

/**
 * 原子写：先写同目录临时文件，再 rename。
 * 同目录是为了让 rename 落在同一文件系统上（跨设备 rename 会失败）。
 */
async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, file);
}

/**
 * 校验一个候选输出路径确实在 vault 根目录里。
 * 导出为纯函数便于测试：路径穿越是必须挡住的真实风险。
 */
export function isInsideRoot(root: string, candidate: string): boolean {
  const r = resolve(root);
  const c = resolve(candidate);
  return c === r || c.startsWith(r + sep);
}
