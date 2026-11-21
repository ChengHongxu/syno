import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';
import { openScene } from './design-parity-scenes.js';

const origin = 'http://localhost:5175';
const output = '.tmp/design-parity/d7';
mkdirSync(output, { recursive: true });
const token = process.env.HUMAN_PAT ?? /^HUMAN_PAT=(.+)$/m.exec(readFileSync('.tokens', 'utf8'))?.[1]?.trim();
assert.ok(token);
const counts = { total: 0, proposals: 0, mentions: 0, stale: 0, failedTasks: 0 };
const fixture = {
  home: { 'node.list': { nodes: [], nextCursor: null } },
  inbox: { 'inbox.summary': { counts }, 'inbox.list': { counts, mentions: [], staleNodes: [], failedTasks: [] }, 'proposal.list': { proposals: [] } },
};
const categories = [ ['待批提案', '暂无待审批提案'], ['提及', '没有未读提及'], ['过期知识', '暂无过期知识'], ['失败任务', '没有待处理的失败任务'] ] as const;
const browser = await chromium.launch();
try {
  for (const theme of ['light', 'dark'] as const) for (const width of [1000, 1280]) for (const scene of ['home', 'inbox'] as const) {
    const context = await browser.newContext({ viewport: { width, height: 760 }, colorScheme: theme, serviceWorkers: 'block' });
    const prefix = `${output}/${scene}-${theme}-${width}-fixture`;
    const requests: Record<string, number> = {};
    const observed: string[] = [];
    try {
      for (const [operation, payload] of Object.entries(fixture[scene])) {
        await context.route(`${origin}/api/ops/${operation}`, async route => {
          assert.equal(route.request().method(), 'POST');
          requests[operation] = (requests[operation] ?? 0) + 1;
          await route.fulfill({ json: payload });
        });
      }
      await context.addInitScript(({ origin, token, theme }) => {
        if (location.origin === origin) {
          sessionStorage.setItem('syno_token', token);
          localStorage.setItem('syno-theme', theme);
        }
      }, { origin, token, theme });
      const page = await context.newPage();
      const session = await context.newCDPSession(page);
      await session.send('Network.enable');
      await session.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.goto(origin);
      await page.bringToFront();
      await page.reload({ waitUntil: 'networkidle' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      const sidebar = page.getByRole('button', { name: '打开侧栏', exact: true });
      if (await sidebar.isVisible()) await sidebar.click();
      if (scene === 'home') {
        await page.getByTestId('sidebar-home').click();
        const empty = page.getByTestId('home-pane').locator('.ui-empty');
        await expect(empty).toContainText('工作空间还没有页面');
        for (const name of ['新建文档', '导入 Markdown']) await expect(empty.getByRole('button', { name })).toBeEnabled();
        observed.push(await empty.innerText());
        await page.screenshot({ path: `${prefix}.png` });
      } else {
        await page.getByRole('button', { name: /^收件箱，/ }).click();
        const drawer = page.getByRole('dialog');
        for (const [category, message] of categories) {
          await drawer.getByRole('tablist', { name: '收件箱分类' }).getByRole('tab', { name: new RegExp(category) }).click();
          const empty = drawer.locator('.ui-empty');
          await expect(empty).toBeVisible();
          await expect(empty).toContainText(message);
          observed.push(await empty.innerText());
          await page.screenshot({ path: `${prefix}-${category}.png` });
        }
      }
      for (const operation of Object.keys(fixture[scene])) assert.ok(requests[operation], operation);
      writeFileSync(`${prefix}.json`, JSON.stringify({ scene, theme, width, fixture: fixture[scene], requests, observed }, null, 2));
      console.log(scene, theme, width, observed.length, 'empty branches passed');
    } finally { await context.close(); }
  }
  const context = await browser.newContext({ viewport: { width: 1280, height: 760 }, serviceWorkers: 'block' });
  try {
    const page = await context.newPage();
    await page.addInitScript(token => {
      if (location.origin === 'http://localhost:5175') {
        sessionStorage.setItem('syno_token', token);
        localStorage.setItem('syno-theme', 'light');
      }
    }, token);
    const session = await context.newCDPSession(page);
    await session.send('Network.enable');
    await session.send('Network.setCacheDisabled', { cacheDisabled:true });
    await (await openScene(page, 'audit')).waitFor();
    const panel = page.getByTestId('settings-panel-audit');
    await panel.locator('#audit-op-input').fill('d7.no-such-operation');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      panel.getByRole('button', {name:/下载审计导出文件/}).click(),
    ]);
    const filename = await download.path();
    assert.ok(filename);
    const content = readFileSync(filename, 'utf8');
    assert.equal(content, '// no audit records matched the filter\n');
    const status = panel.getByRole('status');
    await expect(status).toContainText('已下载');
    await page.screenshot({ path:`${output}/audit-empty-export.png` });
    console.log('audit real export', download.suggestedFilename(), content.trim(), await status.innerText());
  } finally { await context.close(); }
} finally { await browser.close(); }
