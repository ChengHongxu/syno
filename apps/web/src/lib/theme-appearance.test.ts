import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { getThemePresetTokens, type ThemePresetId } from "./theme-appearance.ts";

const inkTokens = ["--ink", "--ink-2", "--ink-3"] as const;
const surfaceTokens = ["--paper", "--surface", "--surface-sunk"] as const;
const presets: readonly ThemePresetId[] = ["paper-ink", "nordic-slate", "forest-sage", "warm-parchment"];

function readCssTokens(file: string) {
  const css = readFileSync(new URL(`../styles/${file}`, import.meta.url), "utf8");
  const declarations = css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/(--[a-z0-9-]+):\s*([^;]+);/gi);
  return Object.fromEntries(Array.from(declarations, ([, token, value]) => [token!, value!.trim()]));
}

function linearChannel(hex: string) {
  const srgb = Number.parseInt(hex, 16) / 255;
  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: string | undefined) {
  assert.ok(color && /^#[0-9a-f]{6}$/i.test(color), `Expected a six-digit hex color, got ${color}`);
  const red = linearChannel(color.slice(1, 3));
  const green = linearChannel(color.slice(3, 5));
  const blue = linearChannel(color.slice(5, 7));
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

const lightBase = readCssTokens("tokens.css");
const darkBase = { ...lightBase, ...readCssTokens("tokens.dark.css") };

for (const preset of presets) {
  const lightPreset = getThemePresetTokens(preset, "light");
  for (const mode of ["light", "dark"] as const) {
    test(`${preset} (${mode}) ink reaches WCAG AA on all three surfaces`, () => {
      // The user theme layer applies its root declarations before the mode-specific overrides.
      const tokens = mode === "light" ? { ...lightBase, ...lightPreset }
        : { ...darkBase, ...lightPreset, ...getThemePresetTokens(preset, mode) };
      for (const ink of inkTokens) {
        const inkLuminance = relativeLuminance(tokens[ink]);
        for (const surface of surfaceTokens) {
          const surfaceLuminance = relativeLuminance(tokens[surface]);
          const ratio = (Math.max(inkLuminance, surfaceLuminance) + 0.05) / (Math.min(inkLuminance, surfaceLuminance) + 0.05);
          assert.ok(ratio >= 4.5, `${ink} on ${surface}: ${ratio.toFixed(3)}:1`);
        }
      }
    });
  }
}
