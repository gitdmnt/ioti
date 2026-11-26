import { expect, test } from "bun:test";
import { DEFAULT_APPEARANCE, contrast, fontStack, parseAppearance, veilAlpha, type RGB } from "./appearance";

test("parseAppearance falls back to defaults and clamps", () => {
  expect(parseAppearance(null)).toEqual(DEFAULT_APPEARANCE);
  expect(parseAppearance("{broken")).toEqual(DEFAULT_APPEARANCE);
  expect(parseAppearance(JSON.stringify({ hue: 999, dim: -5, wall: "x", blur: "no", ui: 3 }))).toEqual({ ...DEFAULT_APPEARANCE, hue: 360, dim: 0 });
  expect(parseAppearance(JSON.stringify({ wall: "custom", sample: [[1, 2, 3]] })).sample).toEqual([[1, 2, 3]]);
  expect(parseAppearance(JSON.stringify({ sample: [[1, 2]] })).sample).toBeUndefined();
  expect(parseAppearance(JSON.stringify({ scale: 1.3 })).scale).toBe(1.3);
  expect(parseAppearance(JSON.stringify({ scale: 0.8 })).scale).toBe(1);
});

test("fontStack quotes names and drops CSS syntax", () => {
  expect(fontStack(" Inter , Noto Sans JP ")).toBe('"Inter", "Noto Sans JP"');
  expect(fontStack('a"; } body { x: (y)')).toBe('"a  body  x: y"');
  expect(fontStack("")).toBe("");
});

test("veilAlpha keeps the minimum on a friendly wallpaper and rises on a hostile one", () => {
  const veil: RGB = [205, 232, 255];
  const ink: RGB = [68, 86, 115];
  expect(veilAlpha([[220, 235, 250]], veil, ink, 0.35)).toBe(0.35);
  const a = veilAlpha([[0, 0, 0]], veil, ink, 0.35);
  expect(a).toBeGreaterThan(0.8);
  expect(a).toBeLessThanOrEqual(0.95);
  if (a < 0.95) expect(contrast(ink, [0, 1, 2].map((i) => veil[i] * a) as RGB)).toBeGreaterThanOrEqual(4.5);
});
