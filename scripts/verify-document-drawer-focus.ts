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
    for (const history of [false, true]) {
      const trigger = page.getByTestId(history ? 'topbar-more-btn' : 'topbar-comments-btn');
      const panel = page.getByTestId(history ? 'revision-history-drawer' : 'comments-drawer');
      const close = panel.getByRole('button', { name: history ? '关闭页面历史' : '关闭评论面板' });
      for (const method of width === 1000 ? ['Escape', 'button', 'backdrop'] : ['Escape', 'button']) {
        await trigger.click();
        if (history) await page.getByTestId('page-history-btn').click();
        await expect(panel).toBeVisible();
        if (width === 1000) {
          const dialog = page.getByRole('dialog', { name: history ? '页面历史版本' : '评论面板' });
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
        await expect(trigger, `${width}px ${history ? 'history' : 'comments'} ${method}`).toBeFocused();
      }
      console.log(`${width}px ${history ? '版本历史' : '评论'} 焦点验收通过`);
    }
    await page.close();
  }
} finally {
  await browser.close();
}
