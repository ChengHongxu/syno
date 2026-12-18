import assert from 'node:assert/strict';
import { chromium, expect, type Browser, type Page } from '@playwright/test';

// Run against the web dev or preview server. All API responses come from fixtures.
const origin = process.env.SYNO_WEB_URL ?? 'http://127.0.0.1:5173';
const today = '2026-12-18';
const legacyDay = '2026-12-17';
const frozenTime = new Date('2026-12-18T16:15:00Z');
const updatedAt = '2026-12-17T21:00:00Z';
const space = { id: 'space', name: '工作区', defaults: {}, sortKey: 'a0' };
const otherSpace = { ...space, id: 'space-other', name: '项目空间', sortKey: 'a1' };
const taskViews = [
  { id: 'board', name: '看板', layout: 'kanban', groupBy: 'status' },
  { id: 'open', name: '全部待办', layout: 'list', filters: [{ field: 'status', op: 'neq', value: '已完成' }], sorts: [{ field: 'due', dir: 'asc' }] },
  { id: 'today', name: '今日到期', layout: 'list', filters: [{ field: 'due', op: 'eq', value: '$today' }, { field: 'status', op: 'neq', value: '已完成' }] },
];
const board = { id: 'board', title: '任务', type: 'collection', spaceId: space.id, props: { savedViews: taskViews } };
const fields = [
  { id: 'title', name: '名称', type: 'text', primary: true },
  { id: 'due', name: '到期日', type: 'date' },
  { id: 'status', name: '状态', type: 'status', options: [{ label: '待办', group: 'todo' }, { label: '已完成', group: 'complete' }] },
];
const task = { id: 'task', title: '发布前核对', collectionId: board.id, props: { title: '发布前核对', due: today, status: '待办' }, tags: [], sortKey: 'a0', updatedAt };
const journalFields = [fields[0], { id: 'journal_date', name: '日期', type: 'date' }];
const journal = { id: 'journal', title: '日记', type: 'collection', spaceId: space.id, props: { synoJournalDb: true, schema: { fields: journalFields } } };
const diaryRecord = (date: string) => ({
  id: `diary-${date}`, title: date === today ? '日记库里的日记' : date, type: 'record', spaceId: space.id,
  parentId: journal.id, collectionId: journal.id,
  props: { title: date === today ? '日记库里的日记' : date, journal_date: { start: date } } as Record<string, unknown>,
  tags: [], sortKey: date, updatedAt,
});
const legacy = { id: 'legacy', title: '旧版文档日记', type: 'doc', spaceId: space.id, props: { journalDate: legacyDay }, tags: [], updatedAt };
const diaryItem = (node: { id: string; title: string; spaceId: string }, journalDate: string, isLegacy: boolean) => ({
  id: node.id, title: node.title, spaceId: node.spaceId, spaceName: space.name, journalDate,
  tags: [], reviewState: 'draft', updatedAt, createdAt: updatedAt,
  parentId: isLegacy ? null : journal.id, nodeType: isLegacy ? 'doc' : 'record', isLegacy,
  collectionId: isLegacy ? null : journal.id, collectionTitle: isLegacy ? null : journal.title,
});
const journalBinding = {
  journalCollectionId: journal.id, journalCollectionSpaceId: space.id, journalCollectionTitle: journal.title, journalDateFieldId: 'journal_date',
};
const covers = ['/api/files/cover-4', '/api/files/cover-5'];
const journalConfig = {
  ...journalBinding, journalSpaceId: space.id, journalTag: '日记', journalTemplateId: null, legacyJournalCount: 1,
  taskCollectionId: board.id, taskCollectionSpaceId: space.id, taskCollectionTitle: board.title, taskStatusFieldId: 'status',
  taskDueDateFieldId: 'due', calendarShowLunar: false, calendarShowWeekNumbers: false,
};

async function openHome(browser: Browser, width: number, {
  pinned = false, urgent = false, gate = Promise.resolve(), bound = true, tasks = false,
  initialPath = '/home', twoDates = false, undatedTask = false, skipMigration = false, migrationGate = Promise.resolve(),
} = {}) {
  const page = await browser.newPage({ viewport: { width, height: 900 }, colorScheme: 'dark', timezoneId: 'America/Denver', serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const updates: unknown[] = [];
  const journalOpens: Array<{ date: string; collectionId?: string; spaceId?: string }> = [];
  const initCalls: unknown[] = [];
  const migrationCalls: unknown[] = [];
  const taskQueries: unknown[] = [];
  const configCalls: unknown[] = [];
  const titleWrites: unknown[] = [];
  const diaryFields = twoDates ? [
    { ...journalFields[1], primary: true },
    { id: 'cover', name: '封面', type: 'text' },
    { id: 'memo', name: '备注', type: 'text' },
    { id: 'title', name: '标题', type: 'text' },
    { id: 'written_on', name: '记录日期', type: 'date' },
  ] : journalFields;
  const journalNode = { ...journal, props: { ...journal.props, schema: { fields: diaryFields } } };
  const binding = { ...journalBinding, journalDateFieldId: twoDates ? 'written_on' : 'journal_date' };
  let config = bound ? { ...journalConfig, ...binding } : {
    ...journalConfig, journalCollectionId: null, journalCollectionTitle: null, journalCollectionSpaceId: null, journalDateFieldId: null,
  };
  const coverRequests: string[] = [];
  const diaryUpdates = new Map<string, ReturnType<typeof diaryRecord>>();
  function readDiary(date: string) {
    const base = diaryRecord(date);
    return diaryUpdates.get(base.id) ?? (twoDates ? {
      ...base, props: { ...base.props, memo: '原始备注', written_on: date === today ? '2026-12-20' : date },
    } : base);
  }
  function displayedDate(record: ReturnType<typeof diaryRecord>) {
    const value = record.props[binding.journalDateFieldId];
    return typeof value === 'string' ? value : (value as { start: string }).start;
  }
  const nodes = Array.from({ length: 5 }, (_, index) => ({
    id: `doc-${index + 1}`, title: `文档 ${index + 1}`, type: 'doc', updatedAt, spaceId: space.id,
    sortKey: `a${index}`, props: index >= 3 ? { cover: covers[index - 3] } : {},
  }));
  await page.clock.setFixedTime(frozenTime);
  await page.addInitScript(({ pinned, tasks }) => {
    localStorage.setItem('syno.home.widgets', JSON.stringify({ greeting: false, tasks }));
    localStorage.setItem('syno.home.calendarPinned', String(pinned));
  }, { pinned, tasks });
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
    if (path === '/api/ops/journal.getConfig') {
      configCalls.push(body);
      await gate;
    }
    if (path === '/api/ops/node.updateTitle') titleWrites.push(body);
    if (path === '/api/ops/record.update') updates.push(body);
    if (path === '/api/ops/journal.getOrCreate') journalOpens.push(body);
    if (path === '/api/ops/collection.query' && body.collectionId === board.id) taskQueries.push(body);
    if (path === '/api/ops/journal.initJournalDb') {
      initCalls.push(body);
      config = { ...config, ...binding };
    }
    if (path === '/api/ops/journal.migrateLegacy') {
      migrationCalls.push(body);
      await migrationGate;
      if (!skipMigration) config = { ...config, ...binding, legacyJournalCount: 0 };
    }
    const converted = readDiary(legacyDay);
    const migratedDiary = { ...converted, id: legacy.id, title: legacy.title, props: { ...converted.props, title: legacy.title } };
    const findNode = (id: string) => {
      if (id === task.id) return { ...task, type: 'record', parentId: board.id, spaceId: space.id };
      if (id === legacy.id) return config.legacyJournalCount ? legacy : migratedDiary;
      if (id?.startsWith('diary-')) return readDiary(id.slice(6));
      return [journalNode, board, ...nodes].find(node => node.id === id);
    };
    let updatedRecord;
    if (path === '/api/ops/record.update') {
      const entry = body.recordId === task.id ? task : readDiary(body.recordId.slice(6));
      updatedRecord = { ...entry, title: body.values.title ?? entry.title, props: { ...entry.props, ...body.values } };
      if ('type' in entry) diaryUpdates.set(entry.id, { ...entry, ...updatedRecord });
    }
    const currentDiary = readDiary(today);
    const journalRows = body?.recordId ? [findNode(body.recordId)].filter(Boolean)
      : [currentDiary, ...(config.legacyJournalCount ? [] : [migratedDiary])];
    const counts = { proposals: 12, memoryCandidates: 0, mentions: 0, stale: 0, failedTasks: Number(urgent), total: urgent ? 13 : 12 };
    const data: Record<string, unknown> = {
      '/api/auth/status': { initialized: true, session: { id: 'test-session' } },
      '/api/ops/principal.whoami': { principal: { id: 'test-human', kind: 'human', handle: 'cheng' } },
      '/api/ops/workspace.get': { id: 'workspace', name: 'Syno' },
      '/api/ops/workspace.getAgentsFrozen': { workspaceId: 'workspace', frozen: false },
      '/api/ops/appearance.get': { themePreset: 'paper-ink' },
      '/api/ops/space.list': { spaces: [space, otherSpace] },
      '/api/ops/node.list': { nodes: [...nodes, board, ...(config.journalCollectionId ? [journalNode] : []),
        ...(body?.excludeTypes?.includes('record') ? [] : [currentDiary])], nextCursor: null },
      '/api/ops/node.get': { node: findNode(body?.nodeId), doc: null },
      '/api/ops/node.getBatch': { nodes: (body?.nodeIds ?? []).map(findNode).filter(Boolean) },
      '/api/ops/template.list': { templates: [] },
      '/api/ops/node.backlinks': { backlinks: [] },
      '/api/ops/node.edges': { edges: [] },
      '/api/ops/principal.list': { principals: [] },
      '/api/ops/inbox.summary': { counts },
      '/api/ops/tag.list': { tags: [] },
      '/api/ops/journal.getConfig': config,
      '/api/ops/journal.initJournalDb': { config, collection: journalNode, created: true },
      '/api/ops/journal.migrateLegacy': skipMigration
        ? { config, migrated: 0, skipped: 1, cleanedFolders: 0 }
        : { config, migrated: 1, skipped: 0, cleanedFolders: 3 },
      '/api/ops/journal.listRange': { items: [diaryItem(config.legacyJournalCount ? legacy : migratedDiary, legacyDay, config.legacyJournalCount > 0),
        diaryItem(currentDiary, displayedDate(currentDiary), false)].filter(({ journalDate }) =>
        body?.from <= journalDate && journalDate <= body?.to && (!body.spaceId || body.spaceId === space.id)) },
      '/api/ops/journal.getOrCreate': { node: body?.date ? readDiary(body.date) : null, created: false, prevDate: null, nextDate: null },
      '/api/ops/collection.query': { rows: body?.collectionId === journal.id ? journalRows : [task],
        fields: body?.collectionId === journal.id ? diaryFields : undatedTask ? fields.filter(field => field.type !== 'date') : fields,
        savedViews: body?.collectionId === board.id ? taskViews : [], total: body?.collectionId === journal.id ? journalRows.length : 1, nextCursor: null },
      '/api/ops/record.update': { record: updatedRecord },
    };
    const mutated = ['/api/ops/journal.initJournalDb', '/api/ops/journal.migrateLegacy', '/api/ops/record.update'].includes(path);
    await route.fulfill({ json: data[path] ?? {}, headers: mutated ? { 'x-syno-op-mutated': '1' } : undefined });
  });
  await page.goto(new URL(initialPath, origin).href);
  const home = page.getByTestId('home-pane');
  const trigger = home.getByRole('button', { name: '日历', exact: true });
  if (initialPath === '/home') await expect(trigger).toBeVisible();
  return {
    page, home, trigger, updates, journalOpens, initCalls, migrationCalls, taskQueries, configCalls, titleWrites, coverRequests,
    popover: page.getByTestId('home-calendar-popover'), rail: page.getByTestId('home-calendar-rail'),
  };
}

const pagePath = (id: string) => `/spaces/${space.id}/pages/${id}`;

async function openJournalPreferences(page: Page) {
  await page.getByTestId('sidebar-settings').click();
  const settings = page.getByTestId('workspace-settings-modal');
  await settings.getByRole('button', { name: '打开设置', exact: true }).click();
  return settings;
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
    await expect.poll(() => journalOpens).toEqual([{ date: today }]);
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
    await expect.poll(() => journalOpens).toEqual([{ date: today }]);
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

  {
    const { page, home, trigger, popover, rail, journalOpens, migrationCalls, taskQueries } = await openHome(browser, 1440);
    await trigger.hover();
    await expect(popover.getByRole('link', { name: /日记库里的日记/ })).toBeVisible();
    await popover.locator(`[data-day="${legacyDay}"] button`).click();
    await expect(popover.getByRole('link', { name: /旧版文档日记/ })).toBeVisible();
    await popover.locator(`[data-day="${today}"] button`).click();
    await expect(home.locator('[data-home-node-id^="diary-"]')).toHaveCount(0);
    await popover.getByRole('button', { name: '固定到右侧' }).click();
    await expect(rail).toBeVisible();
    await rail.getByRole('link', { name: /日记库里的日记/ }).click();
    await expect(page.getByTestId('record-full-page')).toHaveAttribute('data-record-id', diaryRecord(today).id);
    const context = page.getByTestId('journal-context-bar');
    await expect(context.getByRole('button', { name: /2026-12-18/ })).toBeVisible();
    await context.getByRole('button', { name: /后一天/ }).click();
    await expect.poll(() => journalOpens).toEqual([{ date: '2026-12-19', collectionId: journal.id }]);
    await expect(context.getByRole('button', { name: /2026-12-19/ })).toBeVisible();
    await expect(context.getByRole('link', { name: '前往日历' })).toHaveAttribute('href', '/calendar?date=2026-12-19');
    await context.getByRole('link', { name: '前往日历' }).click();
    const calendar = page.getByTestId('journal-calendar-page');
    await calendar.getByRole('button', { name: '回到今天' }).click();
    const summary = calendar.getByRole('region', { name: '当日摘要' });
    const layers = calendar.getByRole('group', { name: '日历图层' });
    const diaryLayer = layers.getByRole('button', { name: '日记', exact: true });
    const taskLayer = layers.getByRole('button', { name: '任务', exact: true });
    await expect(calendar.getByRole('link', { name: /日记库里的日记/ })).toHaveCount(2);
    await expect(calendar.getByRole('link', { name: /旧版文档日记/ })).toBeVisible();
    await expect(calendar.getByRole('button', { name: task.title, exact: true })).toHaveCount(2);
    await diaryLayer.click();
    await expect(diaryLayer).toHaveAttribute('aria-pressed', 'false');
    await expect(calendar.getByRole('link', { name: /日记库里的日记|旧版文档日记/ })).toHaveCount(0);
    await expect(calendar.getByRole('button', { name: task.title, exact: true })).toHaveCount(2);
    await diaryLayer.click();
    await taskLayer.click();
    await expect(taskLayer).toHaveAttribute('aria-pressed', 'false');
    await expect(calendar.getByRole('button', { name: task.title, exact: true })).toHaveCount(0);
    await expect(summary.getByRole('heading', { name: '到期任务' })).toHaveCount(0);
    const beforeMonthChange = taskQueries.length;
    await calendar.getByRole('button', { name: '下一月' }).click();
    await expect(calendar.locator('[data-day="2027-01-18"]')).toBeVisible();
    await page.waitForLoadState('networkidle');
    assert.equal(taskQueries.length, beforeMonthChange);
    await calendar.getByRole('button', { name: '回到今天' }).click();
    await expect(calendar.getByRole('link', { name: /日记库里的日记/ })).toHaveCount(2);
    await calendar.getByRole('button', { name: '一键迁入日记库' }).click();
    await expect.poll(() => migrationCalls).toEqual([{}]);
    await expect(calendar.getByRole('button', { name: '一键迁入日记库' })).toHaveCount(0);
    await expect(page.getByText('已迁入 1 篇，清理 3 个空目录')).toBeVisible();
    await calendar.getByRole('link', { name: /旧版文档日记/ }).click();
    await expect(page.getByTestId('record-full-page')).toHaveAttribute('data-record-id', legacy.id);
    await expect(context.getByRole('button', { name: new RegExp(legacyDay) })).toBeVisible();
    await context.getByRole('link', { name: '前往日历' }).click();
    await calendar.getByLabel('空间筛选').click();
    await page.getByRole('option', { name: otherSpace.name }).click();
    await calendar.getByRole('button', { name: '今日日记' }).click();
    await expect.poll(() => journalOpens.at(-1)).toEqual({ date: today, spaceId: otherSpace.id });
    await page.context().close();
    console.log('PASS home diary record, same-collection day navigation, calendar layers, migration, and space-filtered creation');
  }

  {
    const { page, initCalls, migrationCalls } = await openHome(browser, 1440, { bound: false });
    await page.getByTestId('home-pane').getByRole('button', { name: '日历', exact: true }).click();
    await page.getByTestId('home-calendar-popover').getByRole('link', { name: '进入完整日历' }).click();
    await page.getByTestId('journal-calendar-page').getByRole('button', { name: '日记、日历与任务设置' }).click();
    const dialog = page.getByRole('dialog', { name: '日记、日历与任务' });
    const journalSelect = dialog.getByLabel('主日记数据库');
    await expect(journalSelect).toContainText('未绑定（首次记日记时自动创建）');
    await expect(dialog.getByLabel('主任务数据库')).toContainText('任务 · 工作区');
    await expect(dialog.getByLabel('默认新建空间')).toBeVisible();
    await dialog.getByLabel('默认日记标签').fill('工作日志');
    await dialog.getByRole('button', { name: '一键新建默认日记数据库' }).click();
    await expect.poll(() => initCalls).toEqual([{ spaceId: space.id }]);
    await expect(journalSelect).toContainText('日记 · 工作区');
    await expect(page.getByText('已创建日记数据库', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('默认新建空间')).toHaveCount(0);
    await expect(dialog.getByLabel('默认日记标签')).toHaveValue('工作日志');
    await dialog.getByRole('button', { name: '一键迁入日记库' }).click();
    await expect.poll(() => migrationCalls).toEqual([{ collectionId: journal.id }]);
    await expect(dialog.getByRole('button', { name: '一键迁入日记库' })).toHaveCount(0);
    await expect(dialog.getByLabel('默认日记标签')).toHaveValue('工作日志');
    await page.context().close();
    console.log('PASS symmetric settings initialize and bind the journal database, migrate to it, and preserve unsaved edits');
  }

  {
    const { page, migrationCalls } = await openHome(browser, 1440, { initialPath: '/calendar' });
    await page.getByTestId('journal-calendar-page').getByRole('button', { name: '日记、日历与任务设置' }).click();
    const dialog = page.getByRole('dialog', { name: '日记、日历与任务' });
    const migrate = dialog.getByRole('button', { name: '一键迁入日记库' });
    await expect(migrate).toBeEnabled();
    await dialog.getByLabel('主日记数据库').click();
    await page.getByRole('option', { name: '未绑定（首次记日记时自动创建）' }).click();
    await expect(migrate).toBeDisabled();
    await dialog.getByLabel('默认新建空间').click();
    await page.getByRole('option', { name: otherSpace.name }).click();
    await expect(migrate).toBeDisabled();
    await expect(dialog.getByText('请先保存日记数据库设置后再迁移')).toBeVisible();
    await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeEnabled();
    assert.deepEqual(migrationCalls, []);
    await page.context().close();
    console.log('PASS settings require saving an unbound collection and changed default space before migration');
  }

  {
    const { page, configCalls } = await openHome(browser, 1440, { initialPath: pagePath(task.id), undatedTask: true });
    await expect(page.getByTestId('record-full-page').getByRole('textbox', { name: '名称', exact: true })).toHaveValue(task.title);
    await page.waitForLoadState('networkidle');
    assert.deepEqual(configCalls, []);
    await expect(page.getByTestId('journal-context-bar')).toHaveCount(0);
    await page.context().close();
    console.log('PASS ordinary records without date fields do not fetch journal settings');
  }

  {
    let releaseConfig!: () => void;
    const gate = new Promise<void>(resolve => { releaseConfig = resolve; });
    const diary = diaryRecord(today);
    const secondDay = '2026-12-20';
    const movedDay = '2026-12-21';
    const newTitle = '改过标题的日记';
    const { page, updates, titleWrites, configCalls } = await openHome(browser, 1440, {
      initialPath: pagePath(diary.id), twoDates: true, gate,
    });
    const record = page.getByTestId('record-full-page');
    const context = page.getByTestId('journal-context-bar');
    const title = record.locator('[data-peek-title]');
    await expect(title).toHaveValue(diary.title);
    await expect.poll(() => configCalls.length).toBe(1);
    await expect(context).toHaveCount(0);
    releaseConfig();
    await expect(context.getByRole('button', { name: new RegExp(secondDay) })).toBeVisible();
    await title.fill(newTitle);
    await title.press('Enter');
    await expect.poll(() => updates).toEqual([{ recordId: diary.id, values: { title: newTitle } }]);
    await expect(record.getByRole('textbox', { name: '备注' })).toHaveValue('原始备注');
    assert.deepEqual(titleWrites, []);

    // Warm the range cache before editing the record and returning to that same range.
    await context.getByRole('link', { name: '前往日历' }).click();
    const calendar = page.getByTestId('journal-calendar-page');
    const oldCell = calendar.locator(`[data-day="${secondDay}"]`);
    await oldCell.getByRole('link', { name: newTitle }).click();
    const dayProperty = record.locator('[data-field-id="written_on"]');
    await dayProperty.getByRole('button', { name: /记录日期/ }).click();
    const picker = page.getByRole('dialog', { name: '记录日期 日期选择器' });
    await picker.getByRole('button', { name: movedDay, exact: true }).click();
    await picker.getByRole('button', { name: '确定', exact: true }).click();
    await expect.poll(() => updates.at(-1)).toEqual({ recordId: diary.id, values: { written_on: movedDay } });
    await expect(context.getByRole('button', { name: new RegExp(movedDay) })).toBeVisible();
    await context.getByRole('link', { name: '前往日历' }).click();
    await expect(calendar.locator(`[data-day="${movedDay}"]`).getByRole('link', { name: newTitle })).toBeVisible();
    await expect(oldCell.getByRole('link', { name: newTitle })).toHaveCount(0);
    await page.context().close();
    console.log('PASS record title respects schema, journal navigation waits for the bound second date, and date edits refresh the calendar');
  }

  for (const id of [legacy.id, journal.id]) {
    const activeLegacy = id === legacy.id;
    const initialPath = pagePath(id) + (activeLegacy ? '' : '?view=table');
    const { page, migrationCalls } = await openHome(browser, 1440, { initialPath });
    const collection = page.getByTestId('collection-root');
    const migratedRow = collection.getByRole('row', { name: new RegExp(legacy.title), includeHidden: true });
    if (activeLegacy) await expect(page.getByTestId('editor-wrap')).toBeVisible();
    else {
      await expect(collection.getByRole('row', { name: new RegExp(diaryRecord(today).title) })).toBeVisible();
      await expect(migratedRow).toHaveCount(0);
    }
    const settings = await openJournalPreferences(page);
    await settings.getByRole('button', { name: '一键迁入日记库' }).click();
    await expect.poll(() => migrationCalls).toEqual([{ collectionId: journal.id }]);
    await expect(settings.getByRole('button', { name: '一键迁入日记库' })).toHaveCount(0);
    if (activeLegacy) await expect(page.getByTestId('record-full-page')).toHaveAttribute('data-record-id', legacy.id);
    else await expect(migratedRow).toHaveCount(1);
    await settings.getByRole('button', { name: /关闭.*设置/ }).click();
    await expect(page).toHaveURL(new URL(initialPath, origin).href);
    if (activeLegacy) {
      await expect(page.getByTestId('editor-wrap')).toHaveCount(0);
      await expect(page.getByTestId('journal-context-bar').getByRole('button', { name: new RegExp(legacyDay) })).toBeVisible();
    } else await expect(migratedRow).toBeVisible();
    await page.context().close();
  }
  console.log('PASS migration refreshes the active legacy page type and mounted destination rows under the settings overlay');

  {
    let releaseMigration!: () => void;
    const migrationGate = new Promise<void>(resolve => { releaseMigration = resolve; });
    const { page, migrationCalls } = await openHome(browser, 1440, {
      initialPath: '/calendar', skipMigration: true, migrationGate,
    });
    const calendar = page.getByTestId('journal-calendar-page');
    const button = calendar.getByRole('button', { name: '一键迁入日记库' });
    await button.click();
    await expect.poll(() => migrationCalls).toEqual([{}]);
    await expect(button).toBeDisabled();
    const settings = await openJournalPreferences(page);
    const settingsButton = settings.getByRole('button', { name: '一键迁入日记库' });
    await expect(settingsButton).toBeDisabled();
    releaseMigration();
    const warning = page.locator('.toast-warning');
    await expect(warning).toContainText('已迁入 0 篇，清理 0 个空目录');
    await expect(warning).toContainText('跳过 1 篇，原文保留在原处');
    await expect(settingsButton).toBeEnabled();
    await settings.getByRole('button', { name: /关闭.*设置/ }).click();
    await expect(button).toBeEnabled();
    await expect(calendar.locator(`[data-day="${legacyDay}"]`).getByRole('link', { name: legacy.title })).toBeVisible();
    assert.deepEqual(migrationCalls, [{}]);
    await page.context().close();
    console.log('PASS calendar and settings share the migration lock and warn when all legacy diaries are skipped');
  }

  {
    const { page, home } = await openHome(browser, 1440, { tasks: true });
    const taskTabs = home.getByRole('tablist', { name: '任务视图' });
    const names = ['看板', '全部待办', '今日到期'];
    await expect(taskTabs.getByRole('tab')).toHaveText(names);
    await taskTabs.getByRole('tab', { name: '今日到期' }).click();
    await expect(home.getByTestId('home-task-board').getByText(task.title, { exact: true })).toBeVisible();
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '任务', exact: true }).click();
    const fullTabs = page.getByTestId('journal-tasks-page').getByRole('tablist', { name: '数据库视图' });
    await expect(fullTabs.getByRole('tab')).toHaveText(names);
    await fullTabs.getByRole('tab', { name: '全部待办' }).click();
    await expect(page.getByTestId('journal-tasks-page').getByText(task.title, { exact: true })).toBeVisible();
    await page.context().close();
    console.log('PASS home and full-page task database show the three saved execution views');
  }
} finally {
  await browser.close();
}
