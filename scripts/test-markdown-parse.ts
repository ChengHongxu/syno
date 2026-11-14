#!/usr/bin/env tsx
/**
 * 测试 markdownToInput 是否能成功解析测试文档
 */

import { readFileSync } from 'node:fs';
import { stripPastedFrontmatter } from '../packages/editor/src/clipboard.js';
import { markdownToInput } from '../packages/editor/src/markdown.js';

const markdown = readFileSync('/tmp/markdown-test.md', 'utf-8');
const stripped = stripPastedFrontmatter(markdown);

console.log('=== 测试 markdownToInput 解析 ===\n');

try {
  const input = markdownToInput(stripped);
  console.log(`✓ 解析成功: ${input.length} 个块\n`);

  console.log('前 10 个块:');
  input.slice(0, 10).forEach((block, i) => {
    const text = block.text?.slice(0, 40) || '';
    console.log(`  ${i + 1}. ${block.type.padEnd(12)} ${text}${text.length >= 40 ? '...' : ''}`);
  });

} catch (error) {
  console.error('✗ 解析失败:\n');
  console.error(error);
  console.error('\n这就是为什么粘贴后显示纯文本的原因！');
}
