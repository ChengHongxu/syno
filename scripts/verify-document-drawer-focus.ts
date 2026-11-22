import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';
import { openScene } from './design-parity-scenes.js';

const token = process.env.HUMAN_PAT ?? /^HUMAN_PAT=(.+)$/m.exec(readFileSync('.tokens', 'utf8'))?.[1]?.trim();
assert.ok(token);
const browser = await chromium.launch();
try {
  for (const width of [1000, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 760 }, serviceWorkers: 'block' });
    await page.addInitScript(token => {
      if (location.origin === 'http://localhost:5175') sessionStorage.setItem('syno_token', token);
    }, token);
    const editor = await openScene(page, 'document');

    // 1. 侧边文档抽屉（评论面板 & 页面动态）：1000px 为模态抽屉（含焦点陷阱与遮罩点击），1280px 为非模态停靠侧栏
    const sideDrawers = [
      {
        label: '评论',
        triggerId: 'topbar-comments-btn',
        panelId: 'comments-drawer',
        dialogName: '评论面板',
        closeName: '关闭评论面板',
      },
      {
        label: '页面动态',
        triggerId: 'topbar-edited-time',
        panelId: 'audit-drawer',
        dialogName: '页面动态',
        closeName: '关闭页面动态',
      },
    ] as const;

    for (const drawer of sideDrawers) {
      const trigger = page.getByTestId(drawer.triggerId);
      const panel = page.getByTestId(drawer.panelId);
      const close = panel.getByRole('button', { name: drawer.closeName });
      for (const method of width === 1000 ? ['Escape', 'button', 'backdrop'] : ['Escape', 'button']) {
        await trigger.click();
        await expect(panel).toBeVisible();
        if (width === 1000) {
          const dialog = page.getByRole('dialog', { name: drawer.dialogName });
          await expect(dialog).toHaveAttribute('aria-modal', 'true');
          await expect(close).toBeFocused();
          await page.keyboard.press('Shift+Tab');
          await expect.poll(() => dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
          await expect(close).not.toBeFocused();
          await page.keyboard.press('Tab');
          await expect(close).toBeFocused();
        } else {
          await expect(page.getByRole('dialog')).toHaveCount(0);
          await editor.click();
          await expect(editor).toBeFocused();
          await expect(panel).toBeVisible();
          await close.focus();
        }
        if (method === 'Escape') await page.keyboard.press('Escape');
        else if (method === 'backdrop') await page.mouse.click(10, 100);
        else await close.click();
        await expect(panel).toHaveCount(0);
        await expect(trigger, `${width}px ${drawer.label} ${method}`).toBeFocused();
      }
      console.log(`${width}px ${drawer.label} 焦点验收通过`);
    }

    // 2. 全屏页面历史模态视图（U2）：1000px 与 1280px 均为全屏 dialog，聚焦关闭按钮、捕获 Tab 循环、关闭归还焦点
    {
      const trigger = page.getByTestId('topbar-more-btn');
      const panel = page.getByTestId('revision-history-drawer');
      const dialog = page.getByRole('dialog', { name: '页面历史版本' });
      const close = panel.getByRole('button', { name: '关闭页面历史' });
      for (const method of ['Escape', 'button'] as const) {
        await trigger.click();
        await page.getByTestId('page-history-btn').click();
        await expect(panel).toBeVisible();
        await expect(dialog).toHaveAttribute('aria-modal', 'true');
        await expect(close).toBeFocused();
        await panel.getByTestId('revision-restore-btn').waitFor();
        await expect(close).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect.poll(() => dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
        await expect(close).not.toBeFocused();
        await page.keyboard.press('Tab');
        await expect(close).toBeFocused();
        // 从最后一个可聚焦项按 Tab 应循环回到对话框内部首个元素
        await page.keyboard.press('Tab');
        await expect.poll(() => dialog.evaluate(el => el.contains(document.activeElement))).toBe(true);
        await expect(close).not.toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(close).toBeFocused();

        if (method === 'Escape') await page.keyboard.press('Escape');
        else await close.click();
        await expect(panel).toHaveCount(0);
        await expect(trigger, `${width}px history ${method}`).toBeFocused();
      }
      console.log(`${width}px 版本历史 焦点验收通过`);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
