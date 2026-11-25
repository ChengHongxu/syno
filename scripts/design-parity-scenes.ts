import { expect, type Page } from '@playwright/test';

const origin = 'http://localhost:5175';
export const scenes = ['document', 'home', 'table', 'board', 'comments', 'history', 'share', 'search', 'inbox', 'permissions', 'billing', 'audit'] as const;
type Scene = typeof scenes[number];

export async function openScene(page: Page, scene: Scene) {
  const nodes = { document: process.env.D7_DOC ?? '01M7Y59ZX5JP6R46PXG087B5WC', table: process.env.D7_TABLE ?? '01M7V75EVYWS0WE14DNV5M58W3', board: process.env.D7_BOARD ?? '01M7VMMS6N6QWGMHEP7KVFQED3' };
  const node = nodes[scene === 'table' || scene === 'board' ? scene : 'document'];
  await page.goto(`${origin}/?n=${encodeURIComponent(node)}`);
  await page.bringToFront();
  await page.reload({ waitUntil: 'networkidle' });
  const id = (name: string) => page.getByTestId(name);
  if (scene === 'table') return id('table-view').locator('tr[data-row]').first();
  if (scene === 'board') {
    const board = id('inline-database-block').getByTestId('kanban-view').first();
    await board.scrollIntoViewIfNeeded();
    return board.locator('[data-card-id]').first();
  }
  const editor = id('editor-wrap').locator('.ProseMirror');
  await editor.waitFor();
  switch (scene) {
    case 'document':
      for (const action of [page.getByLabel('公开分享', { exact: true }), id('topbar-comments-btn'), id('topbar-favorite-btn'), id('topbar-more-btn')]) await expect(action).toBeInViewport();
      return editor;
    case 'comments':
      await id('topbar-comments-btn').click();
      await id('page-comment-input').fill('核对发布前的评论');
      return id('comment-thread').first();
    case 'history': await id('topbar-more-btn').click(); await id('page-history-btn').click(); return id('revision-item').first();
    case 'share': await page.getByLabel('公开分享', { exact: true }).click(); return page.getByRole('dialog').getByRole('button', { name: '邀请', exact: true });
    case 'search': await page.keyboard.press('Control+k'); await id('search-palette-input').fill('D6'); return id('search-palette').getByRole('listbox').getByRole('option').first();
  }
  const opener = page.getByRole('button', { name: '打开侧栏', exact: true });
  if (await opener.isVisible()) await opener.click();
  if (scene === 'home') { await id('sidebar-home').click(); return id('home-pane'); }
  if (scene === 'inbox') { await page.getByRole('button', { name: /^收件箱，/ }).click(); return page.getByRole('dialog').locator('h3 button').first(); }
  await id('sidebar-workspace-menu').click();
  await id('workspace-menu-settings').click();
  await id(`settings-tab-${scene}`).click();
  const panel = id(`settings-panel-${scene}`);
  if (scene === 'permissions') {
    await panel.getByRole('tablist').getByRole('tab').first().waitFor();
    return panel.getByTestId('permissions-loaded').locator('select, button').first();
  }
  if (scene === 'billing') return panel.locator('[class*="usageStat"]').first();
  return panel.locator('#audit-from-input');
}
