import type { Page } from '@playwright/test';

export interface GlyphMeasurement {
  filename: string;
  selectors: string[];
  glyphs: { char: string; edges: number; minimum: number | null; baselineMinimum: number | null }[];
  passed: boolean;
}

/**
 * U1 起主按钮底色 `--btn-primary-bg`（#196fd2）对白字原生满足 WCAG AA（4.95:1），
 * 已彻底移除 `-webkit-text-stroke` 描边字方案，对比度直接由 axe-core 校验；
 * 保留无副作用空实现以维持导出签名兼容。
 */
export async function sampleGlyphs(
  _page: Page,
  _prefix: string,
  _violationSelectors: string[],
): Promise<GlyphMeasurement[]> {
  return [];
}
