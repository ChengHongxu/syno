import { createRequire } from 'node:module';
import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';
import type axe from 'axe-core';

const axePath = createRequire(import.meta.url).resolve('axe-core/axe.min.js');

export function paintedText(scene: string) {
  const samples: Record<string, Record<string, string>> = {};
  const editor = document.querySelector('[data-testid="editor-wrap"]');
  const comments = document.querySelector('[data-testid="comments-drawer"]');
  const editorRect = editor?.getBoundingClientRect();
  const commentRect = comments?.getBoundingClientRect();
  const beside = scene === 'comments' && editorRect && commentRect && editorRect.right <= commentRect.left + 1 &&
    Math.min(innerHeight, editorRect.bottom, commentRect.bottom) > Math.max(0, editorRect.top, commentRect.top);
  const regions = { editorAndShell: new Set<string>(), comments: new Set<string>() };
  let editorPainted = false;
  const helpers = {add(element: Element, content: string, rect: DOMRect, size: string) {
    const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
    if (left >= right || top >= bottom) return;
    for (let x = left + Math.min(1, (right-left)/2); x < right; x += 5) {
      const hit = document.elementFromPoint(x, (top + bottom) / 2);
      if (!hit || !element.contains(hit)) continue;
      (samples[size] ??= {})[`${element.tagName}.${element.getAttribute('class') ?? ''}`] = content.slice(0, 48);
      regions[comments?.contains(element) ? 'comments' : 'editorAndShell'].add(size);
      if (editor?.contains(element)) editorPainted = true;
      break;
    }
  }};
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  while (walker.nextNode()) {
    const text = walker.currentNode;
    const element = text.parentElement;
    if (!element || !text.textContent?.trim() || !element.checkVisibility({opacityProperty:true,visibilityProperty:true})) continue;
    range.selectNodeContents(text);
    for (const rect of range.getClientRects()) helpers.add(element, text.textContent.trim(), rect, getComputedStyle(element).fontSize);
  }
  for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')) {
    if (!field.checkVisibility({opacityProperty:true,visibilityProperty:true}) || ['checkbox','radio','hidden'].includes(field.type)) continue;
    if (field.value || field.placeholder) helpers.add(field, field.value || field.placeholder, field.getBoundingClientRect(), getComputedStyle(field,field.value ? null : '::placeholder').fontSize);
  }
  const split = Boolean(beside && editorPainted && regions.comments.size);
  return {samples, split, areas: split ? {editorAndShell:[...regions.editorAndShell],comments:[...regions.comments]} : {screen:Object.keys(samples)}, editorRect:editorRect?.toJSON(), commentRect:commentRect?.toJSON()};
}

export async function contrast(page: Page) {
  await page.addScriptTag({path:axePath});
  return page.evaluate(async () => {
    const engine = (window as unknown as {axe: typeof axe}).axe;
    const audit = await engine.run(document, {runOnly:['color-contrast']});
    const compact = [audit.violations,audit.incomplete].map(rules => rules.flatMap(rule => rule.nodes.map(node => ({selector:node.target, evidence:node.any.map(check => check.data), summary:node.failureSummary}))));
    return {violations:compact[0]!, incomplete:compact[1]!, passed:audit.passes.flatMap(rule => rule.nodes).length};
  });
}

export async function navigateColumns(page: Page, scene: string) {
  if (scene === 'table') {
    const tableView = page.getByTestId('table-view');
    const scroller = tableView.locator('[data-scroll-x="true"]').first();
    await expect(scroller).toBeVisible();
    const grid = scroller.locator('table');
    const headers = grid.locator('thead th');
    const allHeaders = await headers.allInnerTexts();
    expect(allHeaders.length).toBeGreaterThan(3);

    const primaryHeader = grid.locator('thead th[data-primary="true"]').first();
    await expect(primaryHeader).toBeVisible();
    await expect(primaryHeader).toHaveCSS('position', 'sticky');
    const primaryBefore = await primaryHeader.boundingBox();
    expect(primaryBefore).not.toBeNull();

    const scrollInfo = await scroller.evaluate((el) => {
      const before = el.scrollLeft;
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      el.scrollLeft = maxScroll;
      return {
        before,
        after: el.scrollLeft,
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
      };
    });
    expect(scrollInfo.scrollWidth).toBeGreaterThan(scrollInfo.clientWidth);
    expect(scrollInfo.after).toBeGreaterThan(0);

    const primaryAfter = await primaryHeader.boundingBox();
    expect(primaryAfter).not.toBeNull();
    expect(Math.abs(primaryAfter!.x - primaryBefore!.x)).toBeLessThanOrEqual(2);

    const last = headers.nth(-2);
    await expect(last).toBeInViewport();
    const lastTitle = await last.innerText();
    await last.getByRole('button').first().click();
    await expect(page.getByTestId('column-menu-popover')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('column-menu-popover')).toHaveCount(0);

    await primaryHeader.getByRole('button').first().click();
    await expect(page.getByTestId('column-menu-popover')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('column-menu-popover')).toHaveCount(0);

    await scroller.evaluate((el) => {
      el.scrollLeft = 0;
    });

    return {
      mode: 'scroll-x',
      headers: allHeaders,
      lastTitle,
      scrollInfo,
      primaryPinnedDelta: Math.abs(primaryAfter!.x - primaryBefore!.x),
    };
  }

  const grid = page.getByRole('grid');
  const next = page.getByRole('button', {name:'下一组列'});
  const previous = page.getByRole('button', {name:'上一组列'});
  const headers = grid.locator('thead th');
  const groups: string[][] = [];
  do {
    groups.push(await headers.allInnerTexts());
    if (await next.isDisabled()) break;
    await next.click();
    if (groups.length > 100) throw Error('列分组循环');
  } while (true);
  expect(groups.length).toBeGreaterThan(1);
  const last = headers.nth(-1);
  await expect(last).toBeInViewport();
  const lastTitle = await last.innerText();
  while (await previous.isEnabled()) await previous.click();
  await expect(headers.first()).toHaveText(groups[0]![0]!, {useInnerText:true});
  const row = grid.locator('tbody tr').first();
  await row.locator('td button').first().focus();
  const total = groups.reduce((sum, group) => sum + group.length - 1, 0);
  for (let index = 1; index < total; index++) await page.keyboard.press('ArrowRight');
  await expect(last).toHaveText(lastTitle, {useInnerText:true});
  await expect(row.locator('td button').last()).toBeFocused();
  await expect(row.locator('th')).toHaveCSS('position','sticky');
  for (let index = 1; index < total; index++) await page.keyboard.press('ArrowLeft');
  await expect(row.locator('td button').first()).toBeFocused();
  return {groups,lastTitle};
}

export async function reviewStates(page: Page, scene: string) {
  const roots: Record<string,string> = {home:'home-pane',table:'table-view',board:'kanban-view',comments:'comments-drawer',history:'revision-history-drawer',search:'search-palette'};
  const root = scene === 'document' ? page.locator('body') : roots[scene] ? page.getByTestId(roots[scene]!).first() : ['audit','permissions','billing'].includes(scene) ? page.getByTestId(`settings-panel-${scene}`) : page.getByRole('dialog').last();
  const control = scene === 'document' ? page.getByTestId('topbar-comments-btn') : root.locator('button:enabled:visible').first();
  const style = () => control.evaluate(element => {
    const css = getComputedStyle(element);
    return {name:element.getAttribute('aria-label') || element.textContent,focusVisible:element.matches(':focus-visible'),hover:element.matches(':hover'),pressed:element.matches(':active'),transform:css.transform,outline:[css.outlineStyle,css.outlineColor,css.outlineWidth],shadow:css.boxShadow,bg:css.backgroundColor,ink:css.color,duration:css.transitionDuration};
  });
  const first = root.locator('button:enabled:visible,a[href]:visible,input:enabled:visible,textarea:enabled:visible,[tabindex="0"]:visible').first();
  await first.focus();
  const order = [];
  const seen = new Set<number>();
  let boundary = '';
  while (!boundary) {
    const item = await root.evaluate(host => {
      const element = document.activeElement as HTMLElement;
      if (!host.contains(element) || element === document.body) return null;
      return {index:Array.prototype.indexOf.call(host.querySelectorAll('*'),element),label:element.getAttribute('aria-label') || element.dataset.testid || element.innerText.trim().slice(0,60) || element.tagName,focusVisible:element.matches(':focus-visible')};
    });
    if (!item) boundary='exit';
    else if (seen.has(item.index)) boundary='cycle';
    else { seen.add(item.index); order.push(item); await page.keyboard.press('Tab'); }
  }
  await control.focus();
  await page.keyboard.press('Shift+Tab');
  const before = await page.locator(':focus').allTextContents();
  await page.keyboard.press('Tab');
  const focused = await style();
  await page.mouse.move(0,0);
  await page.waitForTimeout(150);
  const rest = await style();
  await control.hover();
  await page.waitForTimeout(150);
  const hovered = await style();
  await page.mouse.down();
  await page.waitForTimeout(150);
  const active = await style();
  await page.mouse.move(0,0);
  await page.mouse.up();
  if (scene === 'comments') await page.getByTestId('page-comment-input').fill('');
  const disabled = await (scene === 'document' ? page.locator('body') : root).locator('button:disabled:visible').evaluateAll(elements => elements.map(element => ({name:element.getAttribute('aria-label') || element.textContent,opacity:getComputedStyle(element).opacity})));
  let empty: string | null = null;
  if (['search','permissions','table','board'].includes(scene)) {
    const collection = scene === 'board' ? page.getByTestId('inline-database-block').filter({has:page.getByTestId('kanban-view')}).first() : page.locator('body');
    if (scene === 'table' || scene === 'board') await collection.getByRole('button',{name:'搜索',exact:true}).click();
    const input = scene === 'search' ? page.getByTestId('search-palette-input') : collection.getByLabel(scene === 'permissions' ? '筛选空间、目录或文档' : '搜索记录');
    await input.fill('D7-无匹配-6b94ceab');
    const state = page.locator('.ui-empty').filter({hasText:/没有匹配|没有符合/}).first();
    await expect(state).toBeVisible();
    empty = await state.innerText();
  }
  if (['comments','inbox','share'].includes(scene)) {
    const tabs = scene === 'comments' ? [/已解决/] : scene === 'inbox' ? [/失败任务/,/过期知识/,/提及/] : [/发布/];
    for (const name of tabs) {
      await root.getByRole('tab',{name}).click();
      await page.waitForLoadState('networkidle');
      const texts = await root.locator('.ui-empty:visible').allInnerTexts();
      if (texts.length) { empty = texts.join('\n'); break; }
    }
  }
  return {order,boundary,before,focused,rest,hovered,active,disabled,empty};
}
