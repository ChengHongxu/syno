#!/usr/bin/env tsx
/**
 * 直接验证粘贴处理逻辑 - 不依赖完整 UI
 */

import { readFileSync } from 'node:fs';
import { looksLikeMarkdown, stripPastedFrontmatter, pasteNodesFromText } from '../packages/editor/src/clipboard.js';
import { getSchema } from '../packages/editor/src/schema.js';

const markdown = readFileSync('/tmp/markdown-test.md', 'utf-8');

console.log('=== 粘贴内容分析 ===\n');
console.log(`总长度: ${markdown.length} 字符`);
console.log(`总行数: ${markdown.split('\n').length} 行\n`);

const stripped = stripPastedFrontmatter(markdown);
console.log(`去除 frontmatter 后: ${stripped.split('\n').length} 行\n`);

const isMarkdown = looksLikeMarkdown(stripped);
console.log(`识别为 Markdown: ${isMarkdown ? '✓ 是' : '✗ 否'}\n`);

if (isMarkdown) {
  console.log('=== 粘贴后将生成的块结构 ===\n');
  const nodes = pasteNodesFromText(markdown, getSchema());

  console.log(`生成块数量: ${nodes.length}\n`);
  console.log('前 30 个块类型:');

  nodes.slice(0, 30).forEach((node, i) => {
    const type = node.type.name;
    const text = node.textContent.slice(0, 50).replace(/\n/g, ' ');
    const preview = text ? ` - "${text}${text.length >= 50 ? '...' : ''}"` : '';
    console.log(`  ${String(i + 1).padStart(2)}. ${type.padEnd(15)}${preview}`);
  });

  if (nodes.length > 30) {
    console.log(`  ... 还有 ${nodes.length - 30} 个块`);
  }

  console.log('\n=== 块类型统计 ===\n');
  const typeCount: Record<string, number> = {};
  nodes.forEach(node => {
    typeCount[node.type.name] = (typeCount[node.type.name] || 0) + 1;
  });

  Object.entries(typeCount).sort((a, b) => b[1] - a[1]).forEach(([type, count]) => {
    console.log(`  ${type.padEnd(15)}: ${count}`);
  });

  console.log('\n✓ Markdown 粘贴将正确解析为结构化块，不会显示为纯文本');
} else {
  console.log('✗ 未识别为 Markdown，将按纯文本处理（每行一个段落）');
}
