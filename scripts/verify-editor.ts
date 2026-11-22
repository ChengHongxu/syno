#!/usr/bin/env tsx
/**
 * 编辑器浏览器验收：打开、协作同步、输入、切文档、切回、刷新冷开。
 *
 * 这一组断言对应编辑器最容易被性能改造弄坏的路径——懒加载改成按需取模块、
 * 标题改成缓存先行、相邻文档预取，任何一个写错都是「点开没反应」或
 * 「切过去还是上一篇的标题」，单元测试看不见。
 *
 * 用法：
 *   pnpm dev            # 另开一个终端
 *   BASE=http://localhost:5173 pnpm verify:editor
 *
 * 文档选择：默认取侧栏里前两篇能打开编辑器的文档（集合/记录行会被跳过）。
 * 想测指定文档就给 DOC_A / DOC_B（节点 id）。标题会重复，所以一律按 id 选行。
 * token 从环境变量 TOKEN 取，没有则读当前目录的 .tokens（HUMAN_PAT）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright";

const BASE = process.env.BASE ?? "http://localhost:5173";

function readToken(): string {
  if (process.env.TOKEN) return process.env.TOKEN;
  try {
    const line = readFileSync(join(process.cwd(), ".tokens"), "utf-8")
      .split("\n")
      .find((l) => l.startsWith("HUMAN_PAT="));
    const token = line?.slice("HUMAN_PAT=".length).trim();
    if (token) return token;
  } catch {
    // 没有 .tokens 就走下面的报错
  }
  throw new Error("缺少 token：设置 TOKEN，或在仓库根目录准备 .tokens（HUMAN_PAT=…）");
}

const TOKEN = readToken();
const results: Array<{ name: string; ok: boolean; detail: string }> = [];
const check = (name: string, ok: boolean, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "✔" : "✘"} ${name}${detail ? " — " + detail : ""}`);
};

const rows = (page: Page) => page.locator('[aria-label="文档列表"] [role="option"][data-node-id]');

/** 按 id 点开一行，等编辑器挂载。集合行没有 .tiptap，等到超时即返回 false */
async function openDoc(page: Page, id: string): Promise<boolean> {
  await page.locator(`[aria-label="文档列表"] [role="option"][data-node-id="${id}"]`).click();
  return page
    .locator(".tiptap")
    .waitFor({ timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
}

/**
 * 侧栏里挑前两篇真文档。标题不可靠（同名文档、导入副本），集合行点开是表格而不是
 * 编辑器，所以靠「点开有没有 .tiptap」来判断，而不是猜标题。
 */
async function pickDocs(page: Page): Promise<[string, string]> {
  if (process.env.DOC_A && process.env.DOC_B) return [process.env.DOC_A, process.env.DOC_B];

  const ids = await rows(page).evaluateAll((els) =>
    els.map((el) => (el as HTMLElement).dataset.nodeId ?? "").filter(Boolean),
  );
  const found: string[] = [];
  for (const id of ids) {
    if (await openDoc(page, id)) {
      found.push(id);
      if (found.length === 2) break;
    }
  }
  if (found.length < 2) {
    throw new Error(`侧栏里只找到 ${found.length} 篇可打开的文档，至少需要两篇（DOC_A / DOC_B 可指定）`);
  }
  return [found[0]!, found[1]!];
}

async function main(): Promise<void> {
  const browser = await chromium.launch();

  /** 新开一个干净的 browser context（独立缓存与 sessionStorage），装上 token 进首页 */
  async function newPage(): Promise<{ page: Page; errs: string[] }> {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    const errs: string[] = [];
    page.on("pageerror", (e) => errs.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error") errs.push("console: " + m.text().slice(0, 200));
    });
    await page.addInitScript((t) => sessionStorage.setItem("syno_token", t), TOKEN);
    await page.goto(BASE, { waitUntil: "networkidle" });
    await rows(page).first().waitFor({ timeout: 20_000 });
    return { page, errs };
  }

  // 探测阶段：为了知道哪两行是文档，这里会把它们点开 —— 缓存和模块都热了。
  // 所以冷开必须另起一个 context 测，否则测到的是热路径。
  const probe = await newPage();
  const [docA, docB] = await pickDocs(probe.page);
  await probe.page.context().close();

  const { page, errs } = await newPage();

  // 1. 冷开：全新 context 里第一次打开该文档（模块未下载、元信息无缓存）
  const coldStart = Date.now();
  const opened = await openDoc(page, docA);
  const coldMs = Date.now() - coldStart;
  const coldBlocks = opened ? await page.locator(".tiptap > *").count() : 0;
  check("冷开（全新会话）", opened && coldBlocks > 0, `${coldMs}ms, ${coldBlocks} 块`);

  // 2. 协作连接进入稳定态（U1 后正常已同步状态不再常驻绿点/提示，仅异常/连接中渲染）
  await page
    .waitForFunction(
      () => {
        const el = document.querySelector('[aria-label="协作连接状态"]');
        if (!el) return true;
        const text = el.textContent ?? "";
        return text.includes("已同步") || el.getAttribute("data-state") === "synced";
      },
      null,
      { timeout: 15_000 },
    )
    .catch(() => {});
  const statusEl = page.locator('[aria-label="协作连接状态"]');
  const statusCount = await statusEl.count();
  const status = statusCount > 0 ? ((await statusEl.textContent())?.trim() ?? "") : "已静默同步";
  check("协作连接已建立", statusCount === 0 || status.includes("已同步"), status);

  // 3. 正文末尾输入，确认可编辑
  const before = await page.locator(".tiptap").evaluate((el) => el.textContent?.length ?? 0);
  await page.locator(".tiptap").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("验收输入");
  await page.waitForTimeout(400);
  const after = await page.locator(".tiptap").evaluate((el) => el.textContent?.length ?? 0);
  check("正文可编辑", after > before, `${before} → ${after}`);

  // 4. 切到另一篇再切回：切回后刚才的输入应当还在
  check("切换到另一篇", await openDoc(page, docB));
  const selected = await page
    .locator(`[aria-label="文档列表"] [role="option"][data-node-id="${docB}"]`)
    .getAttribute("aria-selected");
  check("侧栏高亮跟随", selected === "true", String(selected));

  await openDoc(page, docA);
  await page.waitForTimeout(400);
  const backText = await page.locator(".tiptap").evaluate((el) => el.textContent ?? "");
  check("切回后内容仍在（含刚才的输入）", backText.includes("验收输入"), `${backText.length} 字`);

  // 5. 刷新后直接打开：走冷路径（模块重新下载、缓存全空）
  await page.reload({ waitUntil: "networkidle" });
  await rows(page).first().waitFor({ timeout: 20_000 });
  const coldOk = await openDoc(page, docA);
  check("刷新后冷开", coldOk && (await page.locator(".tiptap > *").count()) > 0);

  check("无页面错误", errs.length === 0, errs.slice(0, 3).join(" | "));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await browser.close();
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
