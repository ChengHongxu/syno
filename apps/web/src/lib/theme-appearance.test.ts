import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildUserThemeCss, getThemePresetTokens, type ThemePresetId } from "./theme-appearance.ts";

const inkTokens = ["--ink", "--ink-2", "--ink-3"] as const;
const surfaceTokens = ["--paper", "--surface", "--surface-sunk"] as const;
const primaryBgTokens = ["--btn-primary-bg", "--btn-primary-bg-hover"] as const;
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
const whiteLuminance = relativeLuminance("#ffffff");

for (const preset of presets) {
  const lightPreset = getThemePresetTokens(preset, "light");
  const css = buildUserThemeCss({ themePreset: preset, customTokens: {} });
  test(`${preset} restores the default button colors when the custom accent is cleared`, () => {
    assert.equal(buildUserThemeCss({ themePreset: preset, customTokens: { "--accent": "" } }), css);
  });
  test(`${preset} keeps its preset primary button colors without a custom accent`, () => {
    assert.doesNotMatch(css, /@supports/);
    for (const token of primaryBgTokens) {
      const declarations = [...css.matchAll(new RegExp(`${token}: ([^;]+);`, "g"))];
      assert.deepEqual(declarations.map(([, value]) => value), lightPreset[token] ? [lightPreset[token]] : []);
    }
  });
  for (const mode of ["light", "dark"] as const) {
    // The user theme layer applies its root declarations before the mode-specific overrides.
    const tokens = mode === "light" ? { ...lightBase, ...lightPreset }
      : { ...darkBase, ...lightPreset, ...getThemePresetTokens(preset, mode) };
    test(`${preset} (${mode}) ink reaches WCAG AA on all three surfaces`, () => {
      for (const ink of inkTokens) {
        const inkLuminance = relativeLuminance(tokens[ink]);
        for (const surface of surfaceTokens) {
          const surfaceLuminance = relativeLuminance(tokens[surface]);
          const ratio = (Math.max(inkLuminance, surfaceLuminance) + 0.05) / (Math.min(inkLuminance, surfaceLuminance) + 0.05);
          assert.ok(ratio >= 4.5, `${ink} on ${surface}: ${ratio.toFixed(3)}:1`);
        }
      }
    });
    test(`${preset} (${mode}) primary button backgrounds reach WCAG AA with white ink`, () => {
      assert.equal(tokens["--on-accent"], "#ffffff");
      for (const token of primaryBgTokens) {
        const ratio = (whiteLuminance + 0.05) / (relativeLuminance(tokens[token]) + 0.05);
        assert.ok(ratio >= 4.5, `${token}: ${ratio.toFixed(3)}:1`);
      }
    });
  }
}

// Five PreferencesPanel swatches and supported custom color forms.
const accentColors = [
  "#2383e2", "#2d6a4f", "#b45309", "#6d28d9", "#be123c",
  "#ffffff", "#0f08", "rgb(255, 240, 128)", "hsl(60 100% 50% / 0.5)", "oklch(90% 0.45 120)", "rebeccapurple",
];
for (const accent of accentColors) {
  test(`custom accent ${accent} emits shared primary button overrides`, () => {
    for (const themePreset of presets) {
      const css = buildUserThemeCss({ themePreset, customTokens: { "--accent": accent } });
      assert.deepEqual([...css.matchAll(/--accent: ([^;]+);/g)].map(([, value]) => value), [accent, accent, accent]);
      const override = css.match(/@supports \(color: ([^\n]+)\) \{\n  :root \{\n    --btn-primary-bg: ([^;]+);\n    --btn-primary-bg-hover: ([^;]+);/);
      assert.ok(override, `${themePreset} needs one mode-independent button override`);
      const [, supportedColor, background, hover] = override;
      assert.equal(supportedColor, background);
      assert.ok(background?.startsWith(`color(from rgb(from ${accent} `));
      const luminanceCap = Number(background?.match(/min\(y, ([\d.]+)\)/)?.[1]);
      assert.ok((whiteLuminance + 0.05) / (luminanceCap + 0.05) >= 4.5);
      assert.equal(hover, "color-mix(in srgb-linear, var(--btn-primary-bg) 75%, black)");
    }
  });
}

test("rejected custom accents and direct primary button overrides leave the theme unchanged", () => {
  const themePreset = "forest-sage";
  const css = buildUserThemeCss({
    themePreset,
    customTokens: {
      "--accent": "#fff; color: red",
      "--btn-primary-bg": "#ffffff",
      "--btn-primary-bg-hover": "#ffffff",
    },
  });
  assert.equal(css, buildUserThemeCss({ themePreset, customTokens: {} }));
});
