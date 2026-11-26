// Appearance settings (Settings › appearance): pure parts. util.ts applies them to <html>; App.css reads the tokens.

export type WallPref = "bundled" | "none" | "custom";
export type RGB = [number, number, number];
export interface Appearance {
  /** Family hue of the palette (oklch hue, 0 to 360). */
  hue: number;
  /** Hue of the accent ("needs you now"). */
  accent: number;
  wall: WallPref;
  /** How much the wallpaper is greyed, 0 to 90 (%). */
  dim: number;
  /** Text size factor, one of TEXT_SCALES: the type scale and the heights of the parts that hold text (App.css --fz). */
  scale: number;
  /** Font family names put before the bundled ones; "" = bundled. */
  ui: string;
  mono: string;
  /** false = the opaque fallback (no blur under the wallpaper veil or the composer). */
  blur: boolean;
  /** A coarse sample of the custom wallpaper (sRGB triples), kept to size the veil per theme. */
  sample?: RGB[];
}
export const DEFAULT_APPEARANCE: Appearance = { hue: 240, accent: 80, wall: "bundled", dim: 0, scale: 1, ui: "", mono: "", blur: true };
/** None below 1: the smallest step (--f-s, 11px) is the floor of readable text (docs/design-theme.md D1). */
export const TEXT_SCALES = [1, 1.15, 1.3, 1.5];
export const BUNDLED_UI = "Zen Maru Gothic";
export const BUNDLED_MONO = "M PLUS 1 Code";

const clamp = (v: unknown, lo: number, hi: number, d: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);
/** Reads a stored value; anything missing or malformed falls back to the default. */
export function parseAppearance(raw: string | null): Appearance {
  let v: Partial<Appearance> = {};
  try {
    const p: unknown = raw ? JSON.parse(raw) : null;
    if (p && typeof p === "object") v = p as Partial<Appearance>;
  } catch {
    // keep the defaults
  }
  const d = DEFAULT_APPEARANCE;
  const sample = Array.isArray(v.sample) && v.sample.every((p) => Array.isArray(p) && p.length === 3 && p.every((c) => typeof c === "number")) ? v.sample : undefined;
  return {
    hue: clamp(v.hue, 0, 360, d.hue),
    accent: clamp(v.accent, 0, 360, d.accent),
    wall: v.wall === "none" || v.wall === "custom" || v.wall === "bundled" ? v.wall : d.wall,
    dim: clamp(v.dim, 0, 90, d.dim),
    scale: TEXT_SCALES.includes(v.scale as number) ? (v.scale as number) : d.scale,
    ui: typeof v.ui === "string" ? v.ui : d.ui,
    mono: typeof v.mono === "string" ? v.mono : d.mono,
    blur: typeof v.blur === "boolean" ? v.blur : d.blur,
    ...(sample ? { sample } : {}),
  };
}

/** A user-typed family list, safe to put in a CSS value: quotes and CSS syntax characters are dropped. */
export function fontStack(names: string): string {
  return names
    .split(",")
    .map((n) => n.replace(/["'\\;{}()<>]/g, "").trim())
    .filter(Boolean)
    .map((n) => `"${n}"`)
    .join(", ");
}

const lin = (c: number) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
export const luminance = ([r, g, b]: RGB) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
export const contrast = (a: RGB, b: RGB) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const mix = (over: RGB, under: RGB, a: number): RGB => [0, 1, 2].map((i) => over[i] * a + under[i] * (1 - a)) as RGB;

/** The smallest veil opacity (from `min`, in steps of 0.05, at most 0.95) at which `ink` keeps `target` contrast on
 *  every sampled wallpaper pixel under the veil. The parts on the wallpaper (sidebar, tray) rely on it. */
export function veilAlpha(sample: RGB[], veil: RGB, ink: RGB, min: number, target = 4.5): number {
  for (let a = Math.round(min * 20); a <= 19; a++) {
    const alpha = a / 20;
    if (sample.every((px) => contrast(ink, mix(veil, px, alpha)) >= target)) return alpha;
  }
  return 0.95;
}
