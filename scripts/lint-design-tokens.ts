#!/usr/bin/env tsx
/**
 * scripts/lint-design-tokens.ts — 设计令牌静态扫描（里程碑 D0）
 *
 * 规则来源：docs/08-design-system-parity-roadmap.md §3「设计基准（D0 产出，全里程碑共同遵守）」
 *   §3.1 字号阶梯（禁止裸值、禁止半像素）
 *   §3.2 间距阶梯（4px 栅格，废除 3/5/7/9/10/11/14/18）
 *   §3.4 颜色语义（全仓禁止新增 hex，CodeBlockView 语法色为例外）
 *
 * 扫描范围：apps/web/src 下全部 *.module.css（其他 CSS 只作为变量定义源）。
 * 纯静态：无网络、无新增依赖、输出与文件系统遍历顺序无关（路径排序后处理）。
 *
 * 用法：
 *   pnpm tsx scripts/lint-design-tokens.ts                 # 报告模式，永远退出 0
 *   pnpm tsx scripts/lint-design-tokens.ts --strict        # 有违规时退出 1
 *   pnpm tsx scripts/lint-design-tokens.ts --json a.json   # 同时写出机器可读结果
 *   pnpm tsx scripts/lint-design-tokens.ts --top 20        # 违规最多的文件数（默认 10）
 *   pnpm tsx scripts/lint-design-tokens.ts --limit 20      # 每类打印条目上限（默认 5）
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 违规扫描根目录 */
const LINT_ROOTS = ["apps/web/src"];
/** 变量定义来源（CSS） */
const DEF_CSS_ROOTS = ["apps/web/src", "packages/ui/src"];
/** 变量定义来源（TS 字符串字面量，覆盖 style 对象与 setProperty） */
const DEF_TS_ROOTS = ["apps/web/src", "packages/ui/src"];

/** 不参与规则的 CSS（仍参与变量定义收集） */
const RULE_EXEMPT = new Set(["apps/web/src/styles/tokens.css"]);
/** inline-hex 白名单（roadmap §3.4：CodeBlockView 的语法色保留为待收敛存量） */
const HEX_EXEMPT = new Set(["apps/web/src/styles/tokens.css"]);
const HEX_EXEMPT_SUFFIX = ["CodeBlockView.module.css"];

const ALLOWED_FONT_SIZES = new Set([11, 12, 13, 14, 16, 20, 24, 30, 40]);
const BAD_SPACING = new Set([3, 5, 7, 9, 10, 11, 14, 18]);

const RULES = [
  "inline-hex",
  "font-size-raw",
  "padding-margin-raw",
  "gap-raw",
  "undefined-var",
] as const;
type Rule = (typeof RULES)[number];

const RULE_LABEL: Record<Rule, string> = {
  "inline-hex": "裸 hex 颜色（应改用 token）",
  "font-size-raw": "font-size 裸值 / 非阶梯字号",
  "padding-margin-raw": "padding / margin 落在废除档位 {3,5,7,9,10,11,14,18}",
  "gap-raw": "gap 落在废除档位 {3,5,7,9,10,11,14,18}",
  "undefined-var": "引用了未定义的 CSS 变量",
};

/* ------------------------------ 参数 ------------------------------ */

interface Options {
  strict: boolean;
  jsonPath: string | null;
  top: number;
  limit: number;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { strict: false, jsonPath: null, top: 10, limit: 5 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--strict") opts.strict = true;
    else if (arg === "--json") {
      const next = argv[++i];
      if (!next) throw new Error("--json 需要一个输出路径");
      opts.jsonPath = next;
    } else if (arg === "--top") {
      const next = argv[++i];
      const n = Number(next);
      if (!next || !Number.isFinite(n) || n < 1) throw new Error("--top 需要一个正整数");
      opts.top = Math.floor(n);
    } else if (arg === "--limit") {
      const next = argv[++i];
      const n = Number(next);
      if (!next || !Number.isFinite(n) || n < 1) throw new Error("--limit 需要一个正整数");
      opts.limit = Math.floor(n);
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}（--help 查看用法）`);
    }
  }
  return opts;
}

function printHelp(): void {
  console.log(`用法：tsx scripts/lint-design-tokens.ts [--strict] [--json <path>] [--top <n>] [--limit <n>]

  --strict        存在违规时退出码 1（默认报告模式退出码 0）
  --json <path>   写出机器可读结果 JSON
  --top <n>       打印违规最多的前 n 个文件（默认 10）
  --limit <n>     每类规则打印的条目上限（默认 5）

规则来源：docs/08-design-system-parity-roadmap.md §3 设计基准`);
}

/* ------------------------------ 文件遍历 ------------------------------ */

function walkFiles(relDir: string, exts: readonly string[]): string[] {
  const absDir = join(ROOT, relDir);
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const childRel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkFiles(childRel, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(childRel);
  }
  return out;
}

function collectFiles(roots: readonly string[], exts: readonly string[]): string[] {
  const all = new Set<string>();
  for (const root of roots) for (const file of walkFiles(root, exts)) all.add(file);
  return [...all].sort();
}

/* ------------------------------ CSS 解析 ------------------------------ */

interface Declaration {
  prop: string;
  value: string;
  line: number;
}

/** 把注释替换成空格（保留换行，行号不变） */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

const PROP_RE = /^-{0,2}[A-Za-z][A-Za-z0-9-]*$/;

/**
 * 轻量声明解析：跳过选择器与 at-rule prelude，只在块内收集 `prop: value`。
 * 不追求完整 CSS 语法，只保证行号与声明文本准确。
 */
function parseDeclarations(text: string): Declaration[] {
  const decls: Declaration[] = [];
  let line = 1;
  let depth = 0;
  let inComment = false;
  let quote: string | null = null;
  let paren = 0;
  let buf = "";
  let bufLine = 1;

  const reset = () => {
    buf = "";
    bufLine = line;
  };
  const push = () => {
    const raw = buf.replace(/\s+/g, " ").trim();
    if (!raw) return;
    const colon = raw.indexOf(":");
    if (colon <= 0) return;
    const prop = raw.slice(0, colon).trim();
    const value = raw.slice(colon + 1).trim();
    if (!PROP_RE.test(prop)) return;
    decls.push({ prop, value, line: bufLine });
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inComment) {
      if (ch === "*" && next === "/") {
        inComment = false;
        i++;
      } else if (ch === "\n") line++;
      continue;
    }
    if (quote) {
      buf += ch;
      if (ch === "\\") {
        const escaped = text[i + 1];
        if (escaped) {
          buf += escaped;
          if (escaped === "\n") line++;
          i++;
        }
        continue;
      }
      if (ch === quote) quote = null;
      else if (ch === "\n") line++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inComment = true;
      i++;
      continue;
    }
    if (ch === "\n") {
      line++;
      buf += ch;
      continue;
    }
    if (paren > 0) {
      if (ch === "(") paren++;
      else if (ch === ")") paren = Math.max(0, paren - 1);
      buf += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "(") {
      paren++;
      buf += ch;
      continue;
    }
    if (ch === "{") {
      depth++;
      reset();
      continue;
    }
    if (ch === "}") {
      if (depth > 0) {
        push();
        depth--;
      }
      reset();
      continue;
    }
    if (ch === ";") {
      if (depth > 0) push();
      reset();
      continue;
    }
    if (!buf.trim() && ch.trim()) bufLine = line;
    buf += ch;
  }
  // 文件末尾没有分号/右括号的声明（不规范，但尽量收进来）
  if (depth > 0) push();
  return decls;
}

/* ------------------------------ 变量定义集合 ------------------------------ */

function collectDefinitions(cssFiles: readonly string[], tsFiles: readonly string[]): Set<string> {
  const defined = new Set<string>();
  const CSS_DEF_RE = /(--[A-Za-z0-9_-]+)\s*:/g;
  for (const file of cssFiles) {
    const text = stripComments(readFileSync(join(ROOT, file), "utf-8"));
    for (const match of text.matchAll(CSS_DEF_RE)) defined.add(match[1]!);
  }
  const TS_DEF_RE = /(?:\bsetProperty\(\s*(["'`])(--[\w-]+)\1|(["'`])(--[\w-]+)\3\s*:)/g;
  for (const file of tsFiles) {
    const text = readFileSync(join(ROOT, file), "utf-8");
    for (const match of text.matchAll(TS_DEF_RE)) defined.add((match[2] ?? match[4])!);
  }
  return defined;
}

/* ------------------------------ 规则 ------------------------------ */

interface Violation {
  path: string;
  line: number;
  rule: Rule;
  detail: string;
}

function pxNumbers(value: string): number[] {
  return [...value.matchAll(/(\d*\.?\d+)px/g)].map((m) => Number(m[1]));
}

const CSS_WIDE_KEYWORDS = new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);

function isBoxSpacing(prop: string): boolean {
  return /^(padding|margin)(-(top|right|bottom|left|(inline|block)(-(start|end))?))?$/.test(prop);
}

function isGapProp(prop: string): boolean {
  return prop === "gap" || prop === "row-gap" || prop === "column-gap";
}

function snippet(prop: string, value: string): string {
  const raw = `${prop}: ${value}`;
  return raw.length > 100 ? `${raw.slice(0, 97)}...` : raw;
}

function checkHex(fileRel: string, line: number, prop: string, value: string): string | null {
  if (HEX_EXEMPT.has(fileRel)) return null;
  if (HEX_EXEMPT_SUFFIX.some((suffix) => fileRel.endsWith(suffix))) return null;
  const match = value.match(/#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])/);
  if (!match) return null;
  return snippet(prop, value);
}

function varNames(value: string): string[] {
  const names: string[] = [];
  let index = 0;
  while (index < value.length) {
    const start = value.indexOf("var(", index);
    if (start < 0) break;
    let depth = 0;
    let end = start + 3;
    for (; end < value.length; end++) {
      const ch = value[end]!;
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) break;
      }
    }
    const inner = value.slice(start + 4, end);
    const comma = inner.indexOf(",");
    const first = (comma >= 0 ? inner.slice(0, comma) : inner).trim();
    if (first.startsWith("--")) names.push(first);
    // 跳过整个 var(...)（含 fallback），按 roadmap 忽略第二参数
    index = end + 1;
  }
  return names;
}

function scanCssFile(fileRel: string, text: string, defined: Set<string>): Violation[] {
  const out: Violation[] = [];
  const exempt = RULE_EXEMPT.has(fileRel);
  for (const decl of parseDeclarations(text)) {
    if (!exempt) {
      const hex = checkHex(fileRel, decl.line, decl.prop, decl.value);
      if (hex) out.push({ path: fileRel, line: decl.line, rule: "inline-hex", detail: hex });

      if (decl.prop === "font-size") {
        const value = decl.value.replace(/\s*!important$/i, "").trim();
        const isVar = /^var\(/i.test(value);
        const isKeyword = CSS_WIDE_KEYWORDS.has(value.toLowerCase());
        const pixels = /^(\d+(?:\.\d+)?)px$/i.exec(value);
        const ok = isVar || isKeyword || (pixels && ALLOWED_FONT_SIZES.has(Number(pixels[1])));
        if (!ok) {
          out.push({
            path: fileRel,
            line: decl.line,
            rule: "font-size-raw",
            detail: snippet(decl.prop, decl.value),
          });
        }
      }

      if (isBoxSpacing(decl.prop)) {
        const bad = pxNumbers(decl.value).filter((n) => BAD_SPACING.has(n));
        if (bad.length > 0) {
          out.push({
            path: fileRel,
            line: decl.line,
            rule: "padding-margin-raw",
            detail: snippet(decl.prop, decl.value),
          });
        }
      }

      if (isGapProp(decl.prop)) {
        const bad = pxNumbers(decl.value).filter((n) => BAD_SPACING.has(n));
        if (bad.length > 0) {
          out.push({
            path: fileRel,
            line: decl.line,
            rule: "gap-raw",
            detail: snippet(decl.prop, decl.value),
          });
        }
      }
    }

    for (const name of varNames(decl.value)) {
      if (!defined.has(name)) {
        out.push({
          path: fileRel,
          line: decl.line,
          rule: "undefined-var",
          detail: `${name} · ${snippet(decl.prop, decl.value)}`,
        });
      }
    }
  }
  return out;
}

/* ------------------------------ 输出 ------------------------------ */

interface FileCount {
  path: string;
  total: number;
  byRule: Record<Rule, number>;
}

function emptyRuleCounts(): Record<Rule, number> {
  return { "inline-hex": 0, "font-size-raw": 0, "padding-margin-raw": 0, "gap-raw": 0, "undefined-var": 0 };
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));

  const cssFiles = collectFiles(LINT_ROOTS, [".module.css"]);
  const defCssFiles = collectFiles(DEF_CSS_ROOTS, [".css"]);
  const defTsFiles = collectFiles(DEF_TS_ROOTS, [".ts", ".tsx"]);
  const defined = collectDefinitions(defCssFiles, defTsFiles);

  const violations: Violation[] = [];
  const fileCounts = new Map<string, FileCount>();
  for (const file of cssFiles) {
    const text = readFileSync(join(ROOT, file), "utf-8");
    const found = scanCssFile(file, text, defined);
    if (found.length === 0) continue;
    violations.push(...found);
    const entry = fileCounts.get(file) ?? {
      path: file,
      total: 0,
      byRule: emptyRuleCounts(),
    };
    for (const violation of found) entry.byRule[violation.rule]++;
    entry.total += found.length;
    fileCounts.set(file, entry);
  }

  violations.sort(
    (a, b) => a.path.localeCompare(b.path, "en") || a.line - b.line || a.rule.localeCompare(b.rule, "en"),
  );

  const counts = emptyRuleCounts();
  for (const violation of violations) counts[violation.rule]++;
  const total = violations.length;
  const status = total === 0 ? "PASS" : "FAIL";

  // —— 文本报告 ——
  console.log("设计令牌扫描（D0）· 规则来源 docs/08-design-system-parity-roadmap.md §3");
  console.log(
    `扫描 ${cssFiles.length} 个 CSS 文件（${LINT_ROOTS.join(", ")}/**/*.module.css；tokens.css 仅作定义源）`,
  );
  console.log(
    `定义变量 ${defined.size} 个（来源 ${defCssFiles.length} 个 CSS + ${defTsFiles.length} 个 TS/TSX）\n`,
  );

  const ruleWidth = Math.max(...RULES.map((rule) => rule.length));
  for (const rule of RULES) {
    console.log(`${rule.padEnd(ruleWidth)}  ${String(counts[rule]).padStart(5)}  ${RULE_LABEL[rule]}`);
    const samples = violations.filter((v) => v.rule === rule).slice(0, opts.limit);
    for (const sample of samples) {
      console.log(`    ${sample.path}:${sample.line}  ${sample.detail}`);
    }
    if (counts[rule] > samples.length) {
      console.log(`    … 其余 ${counts[rule] - samples.length} 条（--limit 调整打印条数）`);
    }
  }

  console.log(`\n总违规 ${total}`);
  const ranked = [...fileCounts.values()]
    .sort((a, b) => b.total - a.total || a.path.localeCompare(b.path, "en"))
    .slice(0, opts.top);
  if (ranked.length > 0) {
    console.log(`\n违规最多的 ${ranked.length} 个文件：`);
    for (const entry of ranked) {
      console.log(`  ${String(entry.total).padStart(5)}  ${entry.path}`);
    }
  }
  console.log(`\n${status}${total > 0 ? `（${total} 条违规）` : ""}`);

  if (opts.jsonPath) {
    const payload = {
      schema: "syno.design-tokens.v2",
      status,
      total,
      rules: counts,
      scannedCssFiles: cssFiles.length,
      definitionSources: { css: defCssFiles.length, ts: defTsFiles.length, variables: defined.size },
      files: [...fileCounts.values()]
        .sort((a, b) => b.total - a.total || a.path.localeCompare(b.path, "en"))
        .map((entry) => ({ path: entry.path, total: entry.total, byRule: entry.byRule })),
      violations: violations.map((v) => ({
        path: v.path,
        line: v.line,
        rule: v.rule,
        detail: v.detail,
      })),
    };
    const jsonPath = resolve(ROOT, opts.jsonPath);
    mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
    console.log(`JSON 已写入 ${relative(ROOT, jsonPath).split("\\").join("/")}`);
  }

  if (opts.strict && total > 0) process.exit(1);
}

main();
