#!/usr/bin/env tsx
/**
 * 简化版 Markdown 粘贴测试 - 直接通过 URL 打开文档
 */

import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** token 优先取 TOKEN，其次读仓库根的 .tokens（与 verify-editor 一致） */
function readToken(): string {
  if (process.env.TOKEN) return process.env.TOKEN;
  try {
    const line = readFileSync(join(process.cwd(), '.tokens'), 'utf-8')
      .split('\n')
      .find((l) => l.startsWith('HUMAN_PAT='));
    const token = line?.slice('HUMAN_PAT='.length).trim();
    if (token) return token;
  } catch {
    // 没有 .tokens 就走下面的报错
  }
  throw new Error('缺少 token：设置 TOKEN，或在仓库根目录准备 .tokens（HUMAN_PAT=…）');
}

const TOKEN = readToken();

async function main() {
  const markdown = readFileSync('/tmp/markdown-test.md', 'utf-8');
  console.log(`测试内容: ${markdown.length} 字符，${markdown.split('\n').length} 行\n`);

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.setViewportSize({ width: 1400, height: 900 });

  try {
    // 登录
    await page.goto('http://localhost:5173');
    await page.fill('input[type="password"]', TOKEN);
    await page.click('button[type="submit"]');
    await page.waitForTimeout(2000);
    console.log('✓ 登录成功');

    // 通过 URL 直接导航到某个文档（假设有一个可访问的文档 ID）
    // 或者使用导入功能
    console.log('使用顶栏导入功能...');

    // 点击导入按钮
    await page.click('button:has-text("导入"), [aria-label*="导入"]');
    await page.waitForTimeout(1000);

    // 如果出现文件选择对话框，模拟粘贴到可能出现的文本框
    const textArea = await page.locator('textarea, [contenteditable="true"]').first();
    const visible = await textArea.isVisible({ timeout: 3000 }).catch(() => false);

    if (visible) {
      console.log('✓ 找到输入区域');

      // 模拟粘贴事件
      await page.evaluate((text) => {
        const target = document.querySelector('textarea, [contenteditable="true"]');
        if (target) {
          const dataTransfer = new DataTransfer();
          dataTransfer.setData('text/plain', text);

          const pasteEvent = new ClipboardEvent('paste', {
            clipboardData: dataTransfer,
            bubbles: true,
            cancelable: true,
          });

          target.dispatchEvent(pasteEvent);
        }
      }, markdown);

      await page.waitForTimeout(3000);
      console.log('✓ 粘贴事件已触发');

      // 截图
      await page.screenshot({ path: '/tmp/syno-markdown-paste-full.png', fullPage: true });
      console.log('✓ 完整截图: /tmp/syno-markdown-paste-full.png');

      await textArea.screenshot({ path: '/tmp/syno-markdown-paste-editor.png' });
      console.log('✓ 编辑器截图: /tmp/syno-markdown-paste-editor.png');
    } else {
      console.log('⚠ 未找到输入区域，截取当前页面');
      await page.screenshot({ path: '/tmp/syno-import-page.png', fullPage: true });
      console.log('当前页面: /tmp/syno-import-page.png');
    }

  } finally {
    await browser.close();
  }
}

main().catch(console.error);
