#!/usr/bin/env tsx
/**
 * 前端验证脚本：检查页面是否正常加载，无构建错误
 * 使用 curl 检查 HTML 响应，避免依赖浏览器
 */

import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const BASE_URL = process.env.PUBLIC_BASE_URL || 'http://localhost:5173';

async function main() {
  console.log('验证前端页面加载...\n');

  try {
    const { stdout } = await execAsync(`curl -s -w "\\nHTTP_CODE:%{http_code}" ${BASE_URL}`, {
      timeout: 5000,
    });

    const lines = stdout.split('\n');
    const httpCodeLine = lines.find(l => l.startsWith('HTTP_CODE:'));
    const httpCode = httpCodeLine ? parseInt(httpCodeLine.split(':')[1]!) : 0;
    const html = lines.slice(0, -1).join('\n');

    if (httpCode !== 200) {
      throw new Error(`HTTP ${httpCode}: 页面返回非 200 状态`);
    }

    // 检查是否包含基本 HTML 结构
    if (!html.includes('<html') || !html.includes('</html>')) {
      throw new Error('响应不是有效的 HTML 文档');
    }

    // 检查是否有 React root
    if (!html.includes('id="root"')) {
      throw new Error('HTML 中缺少 React 挂载点 #root');
    }

    // 检查是否有主模块脚本
    if (!html.includes('src="/src/main.tsx') && !html.includes('src="/src/main.js')) {
      throw new Error('HTML 中缺少主入口脚本');
    }

    console.log(`✓ HTTP 200 响应正常`);
    console.log(`✓ HTML 结构完整`);
    console.log(`✓ React 挂载点存在`);
    console.log(`✓ 入口脚本已加载`);

    // 额外检查：确保没有明显的错误文本
    const lowerHtml = html.toLowerCase();
    if (lowerHtml.includes('error') && lowerHtml.includes('transform failed')) {
      throw new Error('HTML 中包含构建错误信息');
    }

    console.log('\n🎉 前端验证通过');

  } catch (error) {
    console.error('\n❌ 前端验证失败:', error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

main();
