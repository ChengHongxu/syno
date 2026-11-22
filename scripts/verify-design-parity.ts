import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';
import { openScene, scenes } from './design-parity-scenes.js';
import { paintedText, contrast, navigateColumns, reviewStates } from './design-parity-review.js';

const output = '.tmp/design-parity/d7';
const origin = 'http://localhost:5175';
const token = process.env.HUMAN_PAT ?? /^HUMAN_PAT=(.+)$/m.exec(readFileSync('.tokens', 'utf8'))?.[1]?.trim();
assert.ok(token, 'HUMAN_PAT required');

function inspectPage() {
  const failures: string[] = [];
  const buttons: { name: string; height: number; primary: boolean; background: string }[] = [];
  const sizes: Record<string, number> = {};
  const textSizes = new Set<string>();
  const scrollChecks: object[] = [];
  const probe = document.createElement('span');
  probe.style.backgroundColor = 'var(--btn-primary-bg)';
  document.body.append(probe);
  const primaryBg = getComputedStyle(probe).backgroundColor;
  probe.remove();
  for (const element of document.querySelectorAll('*')) {
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const css = getComputedStyle(element);
    const classAttr = element.getAttribute('class') ?? '';
    const name = `${element.localName}.${classAttr} ${element.getAttribute('data-testid') ?? ''}`;
    const controlKind = element.getAttribute('data-control-kind');
    const exemptControl = controlKind === 'canvas-icon' || controlKind === 'card';
    const exemptFont =
      exemptControl ||
      Boolean(element.closest('[data-control-kind="canvas-icon"]')) ||
      Boolean(
        element.closest('[data-control-kind="card"]') &&
          (element.closest('[aria-hidden="true"], [aria-hidden=""]') !== null ||
            element.matches('svg, svg *') ||
            /icon|glyph|emoji|symbol/i.test(classAttr)),
      );
    sizes[css.fontSize] = (sizes[css.fontSize] ?? 0) + 1;
    if (rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth && [...element.childNodes].some(node => node.nodeType === Node.TEXT_NODE && node.textContent?.trim())) textSizes.add(css.fontSize);
    if (!exemptFont && ![11,12,13,14,16,20,24,30,40].includes(parseFloat(css.fontSize))) failures.push(`font ${css.fontSize} ${name}`);
    const allowScrollX = element !== document.scrollingElement && element.getAttribute('data-scroll-x') === 'true';
    if ((element === document.scrollingElement || ['auto','scroll','overlay'].includes(css.overflowX)) && element.scrollWidth > element.clientWidth) {
      const start = element.scrollLeft;
      element.scrollLeft = element.scrollWidth;
      const headers = element.querySelectorAll('thead th');
      const last = headers[headers.length - 1]?.getBoundingClientRect();
      const lastColumnReached = last ? last.right <= rect.right + 1 && last.left >= rect.left - 1 : null;
      scrollChecks.push({ name, width: element.clientWidth, scrollWidth: element.scrollWidth, end: element.scrollLeft, columns: headers.length, lastColumnReached, exempt: allowScrollX });
      element.scrollLeft = start;
      if (!allowScrollX) {
        failures.push(`overflow ${element.scrollWidth}/${element.clientWidth} ${name}`);
      } else if (headers.length > 0 && lastColumnReached === false) {
        failures.push(`scroll-x unreachable last column ${name}`);
      }
    }
    if (element.matches('button,[role="button"]')) {
      const splitHost = element.closest('[data-control-kind="split-primary"]');
      const effectiveBg =
        css.backgroundColor === 'rgba(0, 0, 0, 0)' && splitHost
          ? getComputedStyle(splitHost).backgroundColor
          : css.backgroundColor;
      const isSplitSecondary = controlKind === 'split-secondary';
      const primary = !isSplitSecondary && (/primary/i.test(classAttr) || effectiveBg === primaryBg);
      buttons.push({ name, height: rect.height, primary, background: effectiveBg });
      if (!exemptControl && ![24,28,32].includes(rect.height)) failures.push(`height ${rect.height} ${name}`);
      if (primary && effectiveBg !== primaryBg) failures.push(`primary ${effectiveBg} ${name}`);
    }
  }
  const primaries = buttons.filter(button => button.primary);
  if (primaries.length > 1) failures.push(`primary count ${primaries.length}: ${primaries.map(button => button.name).join(', ')}`);
  const rows = [...document.querySelectorAll('tr[data-row], [role="grid"] tbody tr')].map(row => row.getBoundingClientRect().height);
  const dialogs = document.querySelectorAll('[role="dialog"]:modal, [role="dialog"][aria-modal="true"]').length;
  return { failures, buttons, sizes, textSizes: [...textSizes], rows, dialogs, scrollChecks };
}

mkdirSync(output, { recursive: true });
const browser = await chromium.launch();
let failed = 0;
try {
  for (const theme of ['light', 'dark'] as const) for (const width of [1000, 1280]) for (const scene of scenes) {
    const run = `${scene}-${theme}-${width}`;
    const context = await browser.newContext({ viewport: { width, height: 760 }, colorScheme: theme, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const errors: string[] = [];
    const reviewFailures: string[] = [];
    page.on('console', message => { if (message.type() === 'error') errors.push(`console.error ${message.text()}`); });
    page.on('pageerror', error => errors.push(`pageerror ${error.message}`));
    context.on('response', response => { if (response.status() >= 500) errors.push(`HTTP ${response.status()} ${new URL(response.url()).pathname}`); });
    let result: ReturnType<typeof inspectPage> | undefined;
    try {
      const session = await context.newCDPSession(page);
      await session.send('Network.enable');
      await session.send('Network.setCacheDisabled', { cacheDisabled: true });
      await page.addInitScript(({ origin, theme, token }) => {
        if (location.origin !== origin) return;
        sessionStorage.setItem('syno_token', token);
        localStorage.setItem('syno-theme', theme);
      }, { origin, theme, token });
      await (await openScene(page, scene)).waitFor();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.waitForLoadState('networkidle');
      await page.evaluate(() => document.fonts.ready);
      result = await page.evaluate(inspectPage);
      await page.screenshot({ path: `${output}/${run}.png` });
      const typography = await page.evaluate(paintedText, scene);
      const { samples } = typography;
      result.textSizes = Object.keys(samples);
      const colors = await contrast(page);
      writeFileSync(`${output}/${run}-review.json`, JSON.stringify({ samples, typography, colors }, null, 2));
      for (const [area, sizes] of Object.entries(typography.areas)) {
        if (sizes.length > 4) reviewFailures.push(`§3 ${area} 字号 ${sizes.join(', ')}`);
      }
      for (const issue of colors.violations) {
        reviewFailures.push(`axe 对比度 ${issue.selector}`);
      }
      if (scene === 'table' || scene === 'permissions') {
        const navigation = await navigateColumns(page, scene);
        writeFileSync(`${output}/${run}-columns.json`, JSON.stringify(navigation, null, 2));
      }
      const states = await reviewStates(page, scene);
      writeFileSync(`${output}/${run}-states.json`, JSON.stringify(states,null,2));
    } catch (error) { errors.push(String(error)); }
    await context.close();
    const count = errors.length + (result?.failures.length ?? 0) + reviewFailures.length;
    writeFileSync(`${output}/${run}.json`, JSON.stringify({ scene, theme, width, errors, result, reviewFailures }, null, 2));
    console.log(run, 'D7',result?.failures.length,'errors',errors.length,'review',reviewFailures.length);
    if (count) failed++;
  }
} finally { await browser.close(); }
assert.equal(failed, 0, `${failed}/48 scenes failed`);
