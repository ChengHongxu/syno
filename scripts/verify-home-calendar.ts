import assert from 'node:assert/strict';
import { chromium, expect, type Browser } from '@playwright/test';

// Run against the web dev or preview server. All API responses come from fixtures.
const origin = process.env.SYNO_WEB_URL ?? 'http://127.0.0.1:5173';
const today = '2026-12-18';
const frozenTime = new Date('2026-12-18T16:15:00Z');
const updatedAt = '2026-12-17T21:00:00Z';
const space = { id: 'space', name: '工作区', defaults: {}, sortKey: 'a0' };
const board = { id: 'board', title: '任务', type: 'collection', spaceId: space.id };
const fields = [
  { id: 'title', name: '名称', type: 'text', primary: true },
  { id: 'due', name: '到期日', type: 'date' },
];
const task = { id: 'task', title: '发布前核对', collectionId: board.id, props: { title: '发布前核对', due: today }, tags: [], sortKey: 'a0', updatedAt };
const covers = ['/api/files/cover-4', '/api/files/cover-5'];
const journalConfig = {
  journalSpaceId: space.id, taskCollectionId: board.id, taskCollectionSpaceId: space.id,
  taskDueDateFieldId: 'due', calendarShowLunar: false, calendarShowWeekNumbers: false,
};

async function openHome(browser: Browser, width: number, { pinned = false, urgent = false, gate = Promise.resolve() } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: 'dark', timezoneId: 'America/Denver', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const updates: unknown[] = [];
  const journalOpens: string[] = [];
  const coverRequests: string[] = [];
  const nodes = Array.from({ length: 5 }, (_, index) => ({
    id: `doc-${index + 1}`, title: `文档 ${index + 1}`, type: 'doc', updatedAt, spaceId: space.id,
    sortKey: `a${index}`, props: index >= 3 ? { cover: covers[index - 3] } : {},
  }));
  await page.clock.setFixedTime(frozenTime);
  await page.addInitScript((pin) => {
    localStorage.setItem('syno.home.widgets', JSON.stringify({ greeting: false, tasks: false }));
    localStorage.setItem('syno.home.calendarPinned', String(pin));
  }, pinned);
  await page.routeWebSocket('**/collab', socket => socket.close());
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    if (covers.includes(path)) {
      coverRequests.push(path);
      await route.fulfill({ contentType: 'image/png', body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAFsAAAAASUVORK5CYII=', 'base64',
      ) });
      return;
    }
    if (path === '/api/ops/journal.getConfig') await gate;
    if (path === '/api/ops/record.update') updates.push(body);
    if (path === '/api/ops/journal.getOrCreate') journalOpens.push(body.date);
    const counts = { proposals: 12, memoryCandidates: 0, mentions: 0, stale: 0, failedTasks: Number(urgent), total: urgent ? 13 : 12 };
    const data: Record<string, unknown> = {
      '/api/auth/status': { initialized: true, session: { id: 'test-session' } },
      '/api/ops/principal.whoami': { principal: { id: 'test-human', kind: 'human', handle: 'cheng' } },
      '/api/ops/workspace.get': { id: 'workspace', name: 'Syno' },
      '/api/ops/workspace.getAgentsFrozen': { workspaceId: 'workspace', frozen: false },
      '/api/ops/appearance.get': { themePreset: 'paper-ink' },
      '/api/ops/space.list': { spaces: [space] },
      '/api/ops/node.list': { nodes: [...nodes, board], nextCursor: null },
      '/api/ops/node.get': { node: body?.nodeId === task.id ? { ...task, type: 'record', spaceId: space.id } : nodes.find(node => node.id === body?.nodeId) },
      '/api/ops/node.backlinks': { backlinks: [] },
      '/api/ops/node.edges': { edges: [] },
      '/api/ops/principal.list': { principals: [] },
      '/api/ops/inbox.summary': { counts },
      '/api/ops/tag.list': { tags: [] },
      '/api/ops/journal.getConfig': journalConfig,
      '/api/ops/journal.listRange': { items: [] },
      '/api/ops/journal.getOrCreate': { node: { ...nodes[0], journalDate: body?.date }, created: false, prevDate: null, nextDate: null },
      '/api/ops/collection.query': { rows: [task], fields, savedViews: [], total: 1, nextCursor: null },
      '/api/ops/record.update': { record: { ...task, title: body?.values?.title, props: { ...task.props, ...body?.values } } },
    };
    await route.fulfill({ json: data[path] ?? {} });
  });
  await page.goto(new URL('/home', origin).href);
  const home = page.getByTestId('home-pane');
  const trigger = home.getByRole('button', { name: '日历', exact: true });
  await expect(trigger).toBeVisible();
  return {
    page, home, trigger, updates, journalOpens, coverRequests,
    popover: page.getByTestId('home-calendar-popover'), rail: page.getByTestId('home-calendar-rail'),
  };
}

const browser = await chromium.launch();
try {
  {
    let releaseConfig!: () => void;
    const gate = new Promise<void>(resolve => { releaseConfig = resolve; });
    const { page, trigger, popover, journalOpens } = await openHome(browser, 1440, { gate });
    await trigger.click();
    const skeleton = popover.getByRole('status', { name: '正在加载月历配置…' });
    await expect(skeleton).toBeVisible();
    const box = await skeleton.boundingBox();
    assert.ok(box);
    await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
    await expect(popover.locator('[data-day]')).toHaveCount(0);
    assert.deepEqual(journalOpens, []);
    releaseConfig();
    const date = popover.locator(`[data-day="${today}"] button`);
    await expect(date).toBeVisible();
    await expect(popover.locator('[data-weeks]')).toHaveCount(0);
    await date.dblclick();
    await expect.poll(() => journalOpens).toEqual([today]);
    await page.context().close();
    console.log('PASS slow config holds the grid until settled and double-click opens the expected date');
  }

  for (const revalidationFails of [true, false]) {
    const { page, trigger, popover, journalOpens } = await openHome(browser, 1440);
    const date = popover.locator(`[data-day="${today}"] button`);
    await trigger.click();
    await expect(date).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();

    let respond!: () => void;
    const responseGate = new Promise<void>(resolve => { respond = resolve; });
    await page.route('**/api/ops/journal.getConfig', async route => {
      await responseGate;
      if (revalidationFails) await route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: '配置暂不可用' } } });
      else await route.fulfill({ json: { ...journalConfig, calendarShowLunar: true, calendarShowWeekNumbers: true } });
    }, { times: 1 });
    await page.clock.setFixedTime(new Date(frozenTime.getTime() + 11_000));
    const request = page.waitForRequest('**/api/ops/journal.getConfig');
    await trigger.click();
    await request;
    await expect(date).toBeVisible();
    await expect(popover.getByRole('status', { name: '正在加载月历配置…' })).toHaveCount(0);

    const before = await date.boundingBox();
    assert.ok(before);
    const point = { x: before.x + before.width / 2, y: before.y + before.height / 2 };
    await page.mouse.click(point.x, point.y);
    respond();
    if (revalidationFails) {
      await expect(popover.getByRole('alert')).toContainText('配置暂不可用');
      assert.deepEqual(await date.boundingBox(), before);
    } else {
      await expect(popover.locator('[data-weeks]')).toBeVisible();
      await popover.evaluate(element => element.addEventListener('dblclick', event => {
        if (event.target instanceof Element) element.setAttribute('data-observed-double-click', event.target.closest('[data-day]')?.getAttribute('data-day') ?? '');
      }, { capture: true, once: true }));
    }
    const secondDay = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-day]')?.getAttribute('data-day'), point);
    assert.ok(secondDay);
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.up({ clickCount: 2 });
    if (!revalidationFails) {
      assert.notEqual(secondDay, today);
      await expect(popover).toHaveAttribute('data-observed-double-click', secondDay);
      assert.deepEqual(journalOpens, []);
      await date.dblclick();
    }
    await expect.poll(() => journalOpens).toEqual([today]);
    await page.context().close();
  }
  console.log('PASS warm reopen keeps the grid visible, 503 preserves its coordinates, and preference changes cannot open the wrong date');

  for (const width of [1200, 1199]) {
    const { page, trigger, popover, rail, updates } = await openHome(browser, width, { pinned: true });
    const startsInRail = width === 1200;
    const original = startsInRail ? rail : popover;
    if (!startsInRail) await trigger.click();
    await original.getByRole('button', { name: task.title, exact: true }).click();
    const peek = page.getByTestId('record-peek');
    const title = peek.locator('[data-peek-title]');
    const draft = `跨断点标题 ${width}`;
    await title.fill(draft);
    const input = await title.elementHandle();
    await page.setViewportSize({ width: startsInRail ? 1199 : 1200, height: 900 });
    await expect.poll(() => page.evaluate(() => innerWidth)).toBe(startsInRail ? 1199 : 1200);
    await expect(original).toBeVisible();
    await expect(title).toBeFocused();
    await expect(title).toHaveValue(draft);
    assert.ok(await input!.evaluate(element => element === document.activeElement));
    assert.deepEqual(updates, []);
    await page.keyboard.press('Escape');
    await expect(peek).toBeHidden();
    await expect(original).toBeHidden();
    await expect.poll(() => updates).toEqual([{ recordId: task.id, values: { title: draft } }]);
    if (startsInRail) {
      await expect(trigger).toHaveAttribute('aria-haspopup', 'dialog');
      await expect(trigger).toBeFocused();
    } else await expect(rail).toBeVisible();
    await page.context().close();
  }
  console.log('PASS both breakpoint directions retain and save the RecordPeek draft, with focus returned when the rail disappears');

  {
    const { page, trigger, popover, updates } = await openHome(browser, 1440);
    await trigger.click();
    await popover.getByRole('button', { name: task.title, exact: true }).click();
    const peek = page.getByTestId('record-peek');
    await peek.getByTestId('peek-mode-toggle').click();
    const title = peek.locator('[data-peek-title]');
    const draft = '遮罩关闭前编辑的标题';
    await title.fill(draft);
    await expect(title).toBeFocused();
    assert.deepEqual(updates, []);
    await page.getByTestId('peek-center-backdrop').click({ position: { x: 8, y: 8 } });
    await expect(peek).toBeHidden();
    await expect(popover).toBeVisible();
    await expect.poll(() => updates).toEqual([{ recordId: task.id, values: { title: draft } }]);
    await page.context().close();
    console.log('PASS closing centered RecordPeek by its backdrop flushes the focused title draft');
  }

  {
    const { page, home, trigger, popover } = await openHome(browser, 1440);
    const year = popover.locator('.select-trigger').first();
    for (const closeChild of ['outside click', 'Escape']) {
      await trigger.hover();
      await year.click();
      await expect(year).toHaveAttribute('aria-expanded', 'true');
      await page.mouse.move(640, 830);
      await page.waitForTimeout(220);
      await expect(popover).toBeVisible();
      if (closeChild === 'outside click') await page.mouse.click(640, 830);
      else await page.keyboard.press('Escape');
      await expect(year).toHaveAttribute('aria-expanded', 'false');
      await page.waitForTimeout(220);
      await expect(popover).toBeVisible();
      await page.mouse.move(650, 830);
      await expect(popover).toBeHidden();
    }
    await trigger.hover();
    await popover.getByRole('button', { name: task.title, exact: true }).click();
    const peek = page.getByTestId('record-peek');
    await expect(peek).toBeVisible();
    await page.mouse.move(640, 830);
    await page.keyboard.press('Escape');
    await expect(peek).toBeHidden();
    await page.waitForTimeout(220);
    await expect(popover).toBeVisible();
    await page.mouse.move(650, 830);
    await expect(popover).toBeHidden();
    console.log('PASS hovering calendar resumes dismissal on mouse movement after child closure');

    const customize = home.getByRole('button', { name: '自定义首页' });
    const menu = page.getByRole('menu', { name: '自定义首页' });
    await customize.click();
    await trigger.hover();
    await page.waitForTimeout(160);
    await expect(menu).toBeVisible();
    await expect(popover).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    // Arm the hover timeout before the menu opens to exercise the second stack check.
    await page.mouse.move(640, 830);
    await customize.focus();
    await trigger.hover();
    await page.keyboard.press('Enter');
    await expect(menu).toBeVisible();
    await page.waitForTimeout(160);
    await expect(popover).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await page.context().close();
    console.log('PASS customization menu prevents new and already scheduled calendar hovers');
  }

  for (const urgent of [false, true]) {
    const { page, home, coverRequests } = await openHome(browser, 1024, { urgent });
    const badge = page.getByTestId('sidebar-inbox').locator('span[aria-hidden]');
    if (urgent) await expect(badge).toHaveAttribute('data-urgent', 'true');
    else await expect(badge).not.toHaveAttribute('data-urgent');
    const background = await badge.evaluate(element => {
      const style = getComputedStyle(element);
      return { fill: style.backgroundColor, tint: style.backgroundImage, ring: style.boxShadow };
    });
    assert.match(background.fill, /^rgb\(/);
    assert.match(background.tint, /^linear-gradient\(/);
    assert.equal(background.ring, `${background.fill} 0px 0px 0px 2px`);
    if (!urgent) {
      const cards = home.locator('[data-home-node-id]:visible');
      await expect(cards).toHaveCount(3);
      await page.waitForLoadState('networkidle');
      assert.deepEqual(coverRequests, []);
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(cards).toHaveCount(5);
      await expect.poll(() => [...coverRequests].sort()).toEqual(covers);
    }
    await page.context().close();
  }
  console.log('PASS normal and urgent inbox badges have an opaque base and hidden covers fetch only after reveal');
} finally {
  await browser.close();
}
