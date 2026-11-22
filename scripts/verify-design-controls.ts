import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';
import { openScene, scenes } from './design-parity-scenes.js';

const token = process.env.HUMAN_PAT ?? /^HUMAN_PAT=(.+)$/m.exec(readFileSync('.tokens', 'utf8'))?.[1]?.trim();
assert.ok(token);
const output = '.tmp/design-parity/d7/focus-recheck';
mkdirSync(output, { recursive: true });
const selector = 'button,a[href],input,textarea,select,summary,[contenteditable="true"],[tabindex],[role="button"],[role="tab"],[role="option"],[role="checkbox"],[role="switch"],[role="menuitem"]';
const focusRingExemptSelector = '[contenteditable="true"],.ProseMirror,[data-focus-ring="none"]';
const browser = await chromium.launch();
try {
  for (const theme of ['light', 'dark'] as const) for (const width of [1000, 1280]) for (const scene of scenes) {
    const context = await browser.newContext({ viewport: { width, height: 760 }, colorScheme: theme, serviceWorkers: 'block' });
    try {
      await context.addInitScript(({ token, theme }) => {
        if (location.origin !== 'http://localhost:5175') return;
        sessionStorage.setItem('syno_token', token);
        localStorage.setItem('syno-theme', theme);
      }, { token, theme });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
      await (await openScene(page, scene)).waitFor();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await page.waitForLoadState('networkidle');
      await page.mouse.move(0, 0);
      await page.keyboard.press('Shift');
      const controls = await page.locator(selector).evaluateAll((elements, exemptSelector) => elements.flatMap((element, index) => {
        const rect = element.getBoundingClientRect();
        const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
        const right = Math.min(innerWidth, rect.right), bottom = Math.min(innerHeight, rect.bottom);
        if (right <= left || bottom <= top || !element.checkVisibility({opacityProperty:true,visibilityProperty:true})) return [];
        const hit = [0.1,0.5,0.9].some(x => [0.1,0.5,0.9].some(y => element.contains(document.elementFromPoint(left+(right-left)*x,top+(bottom-top)*y))));
        const marker = String(index);
        element.setAttribute('data-d7-control', marker);
        return [{
          marker,
          hit,
          tag: element.tagName,
          role: element.getAttribute('role'),
          testid: element.getAttribute('data-testid'),
          name: element.getAttribute('aria-label') || element.getAttribute('title') || element.textContent?.trim().slice(0,60),
          disabled: element.matches(':disabled,[aria-disabled="true"]'),
          focusRingExempt: element.matches(exemptSelector),
          tabIndex: (element as HTMLElement).tabIndex,
        }];
      }), focusRingExemptSelector);
      await cdp.send('DOM.enable');
      await cdp.send('CSS.enable');
      const {root} = await cdp.send('DOM.getDocument');
      const rows = [];
      for (const control of controls) {
        const target = `[data-d7-control="${control.marker}"]`;
        const {nodeId} = await cdp.send('DOM.querySelector', {nodeId:root.nodeId,selector:target});
        const states: Record<string, unknown> = {};
        const reach = await page.locator(target).evaluate(element => {
          const rect = element.getBoundingClientRect();
          const cover = document.elementFromPoint(Math.min(innerWidth-1,Math.max(0,rect.x+rect.width/2)),Math.min(innerHeight-1,Math.max(0,rect.y+rect.height/2)));
          const modal = [...document.querySelectorAll('[role="dialog"][aria-modal="true"],dialog:modal')].find(dialog => dialog.checkVisibility() && dialog.getBoundingClientRect().width);
          if (modal && !modal.contains(element)) return {kind:'modal-background', blocker:cover?.className.toString(),modal:modal.getAttribute('aria-label')};
          const positions: [Element,number,number][] = [];
          for (let parent=element.parentElement; parent; parent=parent.parentElement) {
            if (parent.scrollHeight>parent.clientHeight || parent.scrollWidth>parent.clientWidth) positions.push([parent,parent.scrollLeft,parent.scrollTop]);
          }
          (element as HTMLElement).scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
          const visible = element.getBoundingClientRect();
          const left=Math.max(0,visible.left),right=Math.min(innerWidth,visible.right),top=Math.max(0,visible.top),bottom=Math.min(innerHeight,visible.bottom);
          let hit = false;
          for (const x of [0.02,0.1,0.5,0.9,0.98]) for (const y of [0.02,0.1,0.5,0.9,0.98]) {
            if (right>left && bottom>top && element.contains(document.elementFromPoint(left+(right-left)*x,top+(bottom-top)*y))) hit=true;
          }
          const moved = positions.some(([parent,x,y])=>parent.scrollTop!==y || parent.scrollLeft!==x);
          const blocker = document.elementFromPoint((left+right)/2,(top+bottom)/2)?.className.toString();
          for (const [parent,x,y] of positions) parent.scrollTo({left:x,top:y,behavior:'instant'});
          return {kind:hit ? moved ? 'scrolled' : 'hit' : 'covered', blocker, moved};
        });
        if (nodeId && (control.hit || control.disabled || ['hit','scrolled'].includes(reach.kind))) {
          const phases = control.disabled
            ? { disabled: [] }
            : control.focusRingExempt
              ? { rest: [], hover: ['hover'], active: ['hover', 'active'] }
              : { rest: [], hover: ['hover'], active: ['hover', 'active'], focus: ['focus', 'focus-visible'] };
          for (const [phase, forcedPseudoClasses] of Object.entries(phases)) {
            await cdp.send('CSS.forcePseudoState', {nodeId,forcedPseudoClasses});
            states[phase] = await page.locator(target).evaluate(element => {
              const css = getComputedStyle(element);
              void css.color;
              for (const animation of element.getAnimations()) if (animation instanceof CSSTransition) animation.finish();
              return {bg:css.backgroundColor, ink:css.color, border:css.borderColor, shadow:css.boxShadow, outline:css.outline, offset:css.outlineOffset, opacity:css.opacity, transform:css.transform, durations:css.transitionDuration, properties:css.transitionProperty, accent:css.getPropertyValue('--accent').trim()};
            });
          }
          await cdp.send('CSS.forcePseudoState', {nodeId,forcedPseudoClasses:[]});
        }
        rows.push({...control,reach,states});
      }
      for (const row of rows) {
        if (row.disabled || row.role === 'dialog' || row.focusRingExempt || !['scrolled', 'hit'].includes(row.reach.kind)) continue;
        const target = page.locator(`[data-d7-control="${row.marker}"]`);
        row.states.keyboard = await target.evaluate(async element => {
          element.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
          (element as HTMLElement).focus({preventScroll:true});
          await new Promise(requestAnimationFrame);
          const css=getComputedStyle(element);
          for (const animation of element.getAnimations()) if (animation instanceof CSSTransition) animation.finish();
          return {focused:document.activeElement===element,visible:element.matches(':focus-visible'),outline:css.outline,shadow:css.boxShadow,duration:css.transitionDuration};
        });
      }
      writeFileSync(`${output}/${scene}-${theme}-${width}-controls.json`, JSON.stringify(rows,null,2));
      console.log(scene,theme,width,rows.length,rows.filter(row=>Object.keys(row.states).length).length);
    } finally { await context.close(); }
  }
} finally { await browser.close(); }
