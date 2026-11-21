import { writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import type { Page } from '@playwright/test';

function luminance(rgb: number[]) {
  const linear = rgb.map(channel => channel <= 10 ? channel / 3294.6 : ((channel / 255 + .055) / 1.055) ** 2.4);
  return .2126 * linear[0]! + .7152 * linear[1]! + .0722 * linear[2]!;
}

export async function sampleGlyphs(page: Page, prefix: string, violationSelectors: string[]) {
  const buttons = page.locator('button,[role="button"]');
  const measurements = [];
  const session = await page.context().newCDPSession(page);
  try {
    for (const button of await buttons.all()) {
      const label = await button.evaluate((element, selectors) => {
        const style = getComputedStyle(element);
        if (!element.checkVisibility({opacityProperty:true,visibilityProperty:true}) || style.backgroundColor !== 'rgb(35, 131, 226)') return null;
        const box = element.getBoundingClientRect();
        if (box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth) return null;
        const glyphs = [];
        const walker = document.createTreeWalker(element,NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const node = walker.currentNode;
          const range = document.createRange();
          let offset = 0;
          for (const char of node.textContent ?? '') {
            range.setStart(node,offset);
            offset += char.length;
            range.setEnd(node,offset);
            if (!char.trim()) continue;
            const rect = range.getBoundingClientRect();
            glyphs.push({char,x:rect.x-Math.floor(box.x),y:rect.y-Math.floor(box.y),w:rect.width,h:rect.height});
          }
        }
        return {glyphs,clip:{x:Math.floor(box.x+scrollX),y:Math.floor(box.y+scrollY),width:Math.ceil(box.width)+1,height:Math.ceil(box.height)+1,scale:4},selectors:selectors.filter(selector => element.matches(selector))};
      },violationSelectors);
      if (!label?.glyphs.length) continue;
      const {data} = await session.send('Page.captureScreenshot',{format:'png',clip:label.clip});
      const bytes = Buffer.from(data,'base64');
      const filename: string = `${prefix}-glyph-${measurements.length}.png`;
      writeFileSync(filename,bytes);
      const png = PNG.sync.read(bytes);
      const stroke = await button.evaluate(element => {
        const previous = element.getAttribute('style');
        (element as HTMLElement).style.webkitTextStrokeWidth = '0px';
        return previous;
      });
      let baseline: PNG;
      try {
        const capture = await session.send('Page.captureScreenshot',{format:'png',clip:label.clip});
        baseline = PNG.sync.read(Buffer.from(capture.data,'base64'));
      } finally {
        await button.evaluate((element, previous) => previous === null ? element.removeAttribute('style') : element.setAttribute('style',previous),stroke);
      }
      const pixel = (x:number,y:number) => Array.from(png.data.subarray(4*(y*png.width+x),4*(y*png.width+x)+3));
      const glyphs = label.glyphs.map(rect => {
        let edges = 0, minimum = Infinity, baselineMinimum = Infinity;
        for (let y=Math.ceil(rect.y*4); y<(rect.y+rect.h)*4; y++) for (let x=Math.ceil(rect.x*4); x<(rect.x+rect.w)*4; x++) {
          const fill = pixel(x,y);
          if (Math.min(...fill)<248) continue;
          for (const [dx,dy] of [[0,1],[1,0],[0,-1],[-1,0]] as const) {
            if (Math.min(...pixel(x+dx,y+dy))>=248) continue;
            let darkest = 1, controlDarkest = 1, reachedSurface = false;
            for (let step=1;step<=8;step++) {
              const neighbor = pixel(x+dx*step,y+dy*step);
              if (Math.min(...neighbor)>=248) break;
              darkest = Math.min(darkest,luminance(neighbor));
              const offset = 4*((y+dy*step)*png.width+x+dx*step);
              controlDarkest = Math.min(controlDarkest,luminance(Array.from(baseline.data.subarray(offset,offset+3))));
              if (neighbor[0]===35 && neighbor[1]===131 && neighbor[2]===226) { reachedSurface = true; break; }
            }
            if (!reachedSurface) continue;
            minimum = Math.min(minimum,(luminance(fill)+.05)/(darkest+.05));
            baselineMinimum = Math.min(baselineMinimum,(luminance(fill)+.05)/(controlDarkest+.05));
            edges++;
          }
        }
        return {char:rect.char,edges,minimum:Number.isFinite(minimum)?minimum:null,baselineMinimum:Number.isFinite(baselineMinimum)?baselineMinimum:null};
      });
      measurements.push({filename,selectors:label.selectors,glyphs,passed:glyphs.every(glyph => glyph.minimum !== null && glyph.minimum >= 4.5)});
    }
  } finally { await session.detach(); }
  return measurements;
}
