export interface Oklch {
  l: number;
  c: number;
  h: number;
}

const HEX_PATTERN = /^#[0-9a-fA-F]{6}$/;

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseHex(hex: string): Rgb | null {
  if (!HEX_PATTERN.test(hex)) return null;
  const value = Number.parseInt(hex.slice(1), 16);
  return {
    r: ((value >> 16) & 0xff) / 255,
    g: ((value >> 8) & 0xff) / 255,
    b: (value & 0xff) / 255,
  };
}

function srgbToLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(channel: number): number {
  return channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
}

function normalizeHue(h: number): number {
  const wrapped = h % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function oklchToLinearRgb(l: number, c: number, h: number): { r: number; g: number; b: number } {
  const radians = (h * Math.PI) / 180;
  const a = c * Math.cos(radians);
  const bComponent = c * Math.sin(radians);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * bComponent;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * bComponent;
  const s_ = l - 0.0894841775 * a - 1.291485548 * bComponent;
  const l3 = l_ ** 3;
  const m3 = m_ ** 3;
  const s3 = s_ ** 3;
  return {
    r: 4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    g: -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    b: -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  };
}

function inGamut(rgb: { r: number; g: number; b: number }): boolean {
  const low = -1e-4;
  const high = 1 + 1e-4;
  return (
    rgb.r >= low && rgb.r <= high && rgb.g >= low && rgb.g <= high && rgb.b >= low && rgb.b <= high
  );
}

function channelToByte(channel: number): string {
  const byte = Math.round(clamp01(linearToSrgb(channel)) * 255);
  return byte.toString(16).padStart(2, '0');
}

export function hexToOklch(hex: string): Oklch | null {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  const lightness = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const bComponent = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
  const chroma = Math.hypot(a, bComponent);
  const hue = normalizeHue((Math.atan2(bComponent, a) * 180) / Math.PI);
  return { l: lightness, c: chroma, h: hue };
}

export function oklchToHex(color: Oklch): string {
  const l = clamp01(color.l);
  const h = normalizeHue(color.h);
  const chroma = Math.max(0, color.c);
  let rgb = oklchToLinearRgb(l, chroma, h);
  if (!inGamut(rgb)) {
    let lo = 0;
    let hi = chroma;
    for (let i = 0; i < 24; i += 1) {
      const mid = (lo + hi) / 2;
      if (inGamut(oklchToLinearRgb(l, mid, h))) lo = mid;
      else hi = mid;
    }
    rgb = oklchToLinearRgb(l, lo, h);
  }
  return `#${channelToByte(rgb.r)}${channelToByte(rgb.g)}${channelToByte(rgb.b)}`;
}

function relativeLuminance(hex: string): number | null {
  const rgb = parseHex(hex);
  if (!rgb) return null;
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const luminanceA = relativeLuminance(a);
  const luminanceB = relativeLuminance(b);
  if (luminanceA === null || luminanceB === null) return 1;
  const lighter = Math.max(luminanceA, luminanceB);
  const darker = Math.min(luminanceA, luminanceB);
  return (lighter + 0.05) / (darker + 0.05);
}

export function hueDistance(a: number, b: number): number {
  const difference = Math.abs(a - b) % 360;
  return difference > 180 ? 360 - difference : difference;
}

function toOklab(color: Oklch): { l: number; a: number; b: number } {
  const radians = (color.h * Math.PI) / 180;
  return {
    l: color.l,
    a: color.c * Math.cos(radians),
    b: color.c * Math.sin(radians),
  };
}

export function oklabDistance(a: Oklch, b: Oklch): number {
  const labA = toOklab(a);
  const labB = toOklab(b);
  return Math.hypot(labA.l - labB.l, labA.a - labB.a, labA.b - labB.b);
}
