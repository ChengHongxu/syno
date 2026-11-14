#!/usr/bin/env tsx
/**
 * 测试 Markdown 粘贴识别逻辑
 */

import { readFileSync } from 'node:fs';
import { looksLikeMarkdown, stripPastedFrontmatter } from '../packages/editor/src/clipboard.js';
import { markdownToInput } from '../packages/editor/src/markdown.js';

const content = readFileSync('/tmp/markdown-test.md', 'utf-8');

console.log('=== 原始内容 ===');
console.log(`总行数: ${content.split('\n').length}`);
console.log(`前 10 行:\n${content.split('\n').slice(0, 10).join('\n')}\n`);

console.log('=== 去除 frontmatter 后 ===');
const stripped = stripPastedFrontmatter(content);
console.log(`剩余行数: ${stripped.split('\n').length}`);
console.log(`前 10 行:\n${stripped.split('\n').slice(0, 10).join('\n')}\n`);

console.log('=== Markdown 识别 ===');
const isMarkdown = looksLikeMarkdown(stripped);
console.log(`looksLikeMarkdown: ${isMarkdown}\n`);

if (isMarkdown) {
  console.log('=== 解析为块 ===');
  try {
    const blocks = markdownToInput(stripped);
    console.log(`成功解析出 ${blocks.length} 个顶层块`);
    console.log('前 5 个块类型:');
    blocks.slice(0, 5).forEach((b, i) => {
      console.log(`  ${i + 1}. ${b.type}${b.text ? ` - "${b.text.slice(0, 30)}..."` : ''}`);
    });
  } catch (e) {
    console.error('解析失败:', e);
  }
} else {
  console.log('未识别为 Markdown，会按纯文本处理（每行一个段落）');
}
