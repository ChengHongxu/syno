#!/usr/bin/env node
/**
 * 首屏预算（M5-5）。
 *
 * 读 dist/index.html，从入口脚本出发沿「静态 import」递归走完整个首屏模块图，
 * 加上 <link rel="stylesheet"> 与 modulepreload，按 gzip -9 统计字节数。
 * 超预算或首屏图里混进了编辑器栈 / zod，就以非零码退出 —— `pnpm build` 会跟着失败，
 * 回归在合并前就能看到，而不是等用户说「打开变慢了」。
 *
 * 动态 import（lazy 面板、编辑器）不算首屏；另外单列「打开文档」的增量预算，
 * 防止编辑器 chunk 无限长胖。
 *
 * 用法：node scripts/check-budget.mjs [--json]
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

/** 单位 KB（gzip）。M5-5 落地时实测：首屏 JS 89 / CSS 6 / 打开文档 +293，留 15–20% 余量 */
export const BUDGET = {
  firstScreenJs: 110,
  firstScreenCss: 14,
  openDocJs: 330,
};

/** 这些 chunk 出现在首屏图里就是回归：它们只该在打开文档或点开面板时加载 */
const FORBIDDEN_FIRST_SCREEN = [/^editor-/, /^EditorPane-/, /^zod-/, /^edit-stamp-/, /^AgentPage-/];

const kb = (n) => n / 1024;
const gz = (file) => gzipSync(readFileSync(join(DIST, file)), { level: 9 }).length;

function staticImports(file) {
  const src = readFileSync(join(DIST, file), "utf8");
  const out = new Set();
  // 只认顶层静态导入：import{..}from"./x.js" 与副作用导入 import"./x.js"。
  // 动态 import("./x.js") 与 __vite__mapDeps 里的预载表不算
  for (const m of src.matchAll(/(?:^|[;\n}])\s*import\s*(?:[\w$*{}\s,]+from\s*)?["']\.\/([^"']+\.js)["']/g)) {
    out.add(`assets/${m[1]}`);
  }
  return [...out];
}

export function measure() {
  const indexPath = join(DIST, "index.html");
  if (!existsSync(indexPath)) throw new Error("dist/index.html 不存在，请先 vite build");
  const html = readFileSync(indexPath, "utf8");

  const entries = [...html.matchAll(/<script[^>]+type="module"[^>]+src="\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  const preloads = [...html.matchAll(/<link[^>]+rel="modulepreload"[^>]+href="\/(assets\/[^"]+\.js)"/g)].map((m) => m[1]);
  const css = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="\/(assets\/[^"]+\.css)"/g)].map((m) => m[1]);

  const js = new Set();
  const queue = [...entries, ...preloads];
  while (queue.length) {
    const f = queue.shift();
    if (js.has(f)) continue;
    js.add(f);
    queue.push(...staticImports(f));
  }

  const jsRows = [...js].map((f) => ({ file: f, gzip: gz(f) }));
  const cssRows = css.map((f) => ({ file: f, gzip: gz(f) }));

  // 打开文档的增量：EditorPane 及其静态依赖里，首屏没加载过的部分
  const assets = readdirSync(join(DIST, "assets"));
  const editorPane = assets.find((f) => /^EditorPane-.*\.js$/.test(f));
  const docJs = new Set();
  if (editorPane) {
    const q = [`assets/${editorPane}`];
    while (q.length) {
      const f = q.shift();
      if (docJs.has(f) || js.has(f)) continue;
      docJs.add(f);
      q.push(...staticImports(f));
    }
  }
  const docRows = [...docJs].map((f) => ({ file: f, gzip: gz(f) }));

  const sum = (rows) => rows.reduce((a, r) => a + r.gzip, 0);
  const violations = [];
  const totals = {
    firstScreenJs: kb(sum(jsRows)),
    firstScreenCss: kb(sum(cssRows)),
    openDocJs: kb(sum(docRows)),
  };
  for (const [k, limit] of Object.entries(BUDGET)) {
    if (totals[k] > limit) violations.push(`${k} ${totals[k].toFixed(1)} KB > 预算 ${limit} KB`);
  }
  for (const f of js) {
    const base = f.replace(/^assets\//, "");
    if (FORBIDDEN_FIRST_SCREEN.some((re) => re.test(base))) {
      violations.push(`首屏模块图里出现了 ${base}（应按需加载）`);
    }
  }
  return { totals, budget: BUDGET, jsRows, cssRows, docRows, violations };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const r = measure();
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    const line = (label, rows) => {
      console.log(`\n${label}`);
      for (const row of rows.sort((a, b) => b.gzip - a.gzip)) {
        console.log(`  ${kb(row.gzip).toFixed(1).padStart(7)} KB  ${row.file}`);
      }
    };
    line("首屏 JS（入口 + 静态依赖）", r.jsRows);
    line("首屏 CSS（阻塞渲染）", r.cssRows);
    line("打开文档的增量 JS", r.docRows);
    console.log("\n合计（gzip）");
    for (const [k, v] of Object.entries(r.totals)) {
      const ok = v <= r.budget[k];
      console.log(`  ${ok ? "✓" : "✗"} ${k.padEnd(15)} ${v.toFixed(1).padStart(7)} KB / 预算 ${r.budget[k]} KB`);
    }
  }
  if (r.violations.length) {
    console.error(`\n✗ 首屏预算未通过：\n  - ${r.violations.join("\n  - ")}`);
    process.exit(1);
  }
  if (!process.argv.includes("--json")) console.log("\n✓ 首屏预算通过");
}
