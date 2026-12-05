import type { HalftoneColorMode, HalftoneDitherMethod, HalftonePreset } from './types';

export type RgbColor = [number, number, number];

export const CANONICAL_HALFTONE_GRID_W = 135;

export interface HalftoneRenderParams {
  dither: HalftoneDitherMethod;
  contrast: number;
  brightness: number;
  color_mode: HalftoneColorMode;
  fg_color: RgbColor;
  bg_color: RgbColor;
}

export const DEFAULT_HALFTONE_PARAMS: HalftoneRenderParams = {
  dither: 'floyd',
  contrast: 1.25,
  brightness: 0,
  color_mode: 'custom',
  fg_color: [15, 23, 42],
  bg_color: [255, 255, 255],
};

export function normalizeDitherMethod(raw?: string | null): HalftoneDitherMethod {
  const v = (raw || '').trim().toLowerCase();
  if (v === 'atkinson' || v === 'atk') return 'atkinson';
  if (v === 'bayer' || v === 'bayer4' || v === 'ordered') return 'bayer';
  if (v === 'threshold' || v === 'thresh' || v === 'binary') return 'threshold';
  return 'floyd';
}

export function normalizeColorMode(raw?: string | null): HalftoneColorMode {
  const v = (raw || '').trim().toLowerCase();
  if (v === 'bank' || v === 'brand' || v === 'auto') return 'bank';
  if (v === 'photo' || v === 'image' || v === 'rgb' || v === 'multicolor') return 'photo';
  return 'custom';
}

export function parseHexRgb(hex: string | null | undefined): RgbColor | null {
  if (!hex) return null;
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return [
      parseInt(clean[0], 16) * 17,
      parseInt(clean[1], 16) * 17,
      parseInt(clean[2], 16) * 17,
    ];
  }
  return null;
}

export function formatHexRgb(rgb: RgbColor): string {
  return `#${rgb.map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Clamps foreground luminance (Y <= 120) so banking QR scanners keep 100% decode reliability.
 */
export function clampDarkRgb(rgb: RgbColor): RgbColor {
  const [r, g, b] = rgb;
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  const maxLuma = 120;
  if (luma > maxLuma && luma > 1) {
    const factor = maxLuma / luma;
    return [Math.round(r * factor), Math.round(g * factor), Math.round(b * factor)];
  }
  return [r, g, b];
}

const BANK_BRAND_COLORS: Record<string, RgbColor> = {
  MB: [20, 30, 210],
  MBB: [20, 30, 210],
  VCB: [0, 108, 60],
  TCB: [200, 16, 46],
  BIDV: [0, 82, 155],
  ICB: [0, 100, 178],
  TPB: [106, 27, 154],
  VPB: [0, 148, 68],
  ACB: [0, 90, 170],
  VBA: [164, 29, 36],
  VIB: [0, 92, 185],
  OCB: [0, 130, 68],
  STB: [0, 98, 172],
  MSB: [232, 92, 13],
  SHB: [230, 96, 0],
  LPB: [204, 120, 0],
  HDB: [200, 16, 46],
  SEAB: [190, 22, 34],
  TIMO: [96, 38, 158],
  CAKE: [219, 39, 119],
  MOMO: [165, 0, 100],
};

export function getBankBrandRgb(bankCode: string | null | undefined): RgbColor {
  const upper = (bankCode || '').trim().toUpperCase();
  return BANK_BRAND_COLORS[upper] ?? [15, 23, 42];
}

/**
 * Alignment pattern center coordinates for QR version (1..=40).
 */
export function alignmentPatternCenters(version: number): number[] {
  if (version < 2) return [];
  const count = Math.min(7, Math.floor(version / 7) + 2);
  const size = version * 4 + 17;
  const first = 6;
  const last = size - 7;
  if (count === 2) return [first, last];
  const coords = new Array<number>(count);
  coords[0] = first;
  const span = last - first;
  const step = (Math.ceil(span / (count - 1)) + 1) & ~1;
  for (let i = 1; i < count - 1; i++) {
    coords[i] = last - (count - 1 - i) * step;
  }
  coords[count - 1] = last;
  return coords;
}

/**
 * Returns true if module `(x, y)` belongs to Finder Patterns, Separators, Dark Module, or Alignment Patterns.
 */
export function isProtectedQrModule(
  x: number,
  y: number,
  size: number,
  centers?: number[],
): boolean {
  if ((x < 8 && y < 8) || (x + 8 >= size && y < 8) || (x < 8 && y + 8 >= size)) {
    return true;
  }
  if (x === 8 && y + 8 === size) {
    return true;
  }
  const c = centers ?? alignmentPatternCenters(Math.floor(Math.max(0, size - 17) / 4));
  for (let i = 0; i < c.length; i++) {
    const cy = c[i];
    for (let j = 0; j < c.length; j++) {
      const cx = c[j];
      if ((cx < 8 && cy < 8) || (cx + 8 >= size && cy < 8) || (cx < 8 && cy + 8 >= size)) {
        continue;
      }
      if (x >= Math.max(0, cx - 2) && x <= cx + 2 && y >= Math.max(0, cy - 2) && y <= cy + 2) {
        return true;
      }
    }
  }
  return false;
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function isValidBase64Body(b64: string): boolean {
  return b64.length > 0 && b64.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(b64);
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.trim();
  if (!isValidBase64Body(clean)) {
    return new Uint8Array(0);
  }
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(clean, 'base64'));
  }
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return new Uint8Array(0);
  }
}

export function packDarkBits(bits: boolean[]): string {
  const byteLen = Math.ceil(bits.length / 8);
  const bytes = new Uint8Array(byteLen);
  for (let i = 0; i < bits.length; i++) {
    if (bits[i]) {
      bytes[i >> 3] |= 1 << (7 - (i & 7));
    }
  }
  return `b64:${bytesToBase64(bytes)}`;
}

export function unpackDarkBits(encoded: string, expectedLen: number): boolean[] {
  const clean = encoded.trim();
  let bytes: Uint8Array;
  if (clean.startsWith('b64:')) {
    bytes = base64ToBytes(clean.slice(4));
  } else {
    const hexLen = Math.floor(clean.length / 2);
    bytes = new Uint8Array(hexLen);
    for (let i = 0; i < hexLen; i++) {
      bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
    }
  }
  const bits = new Array<boolean>(expectedLen).fill(false);
  for (let i = 0; i < expectedLen; i++) {
    const bIdx = i >> 3;
    if (bIdx < bytes.length) {
      bits[i] = (bytes[bIdx] & (1 << (7 - (i & 7)))) !== 0;
    }
  }
  return bits;
}

export function packRgbGrid(rgb: RgbColor[]): string {
  const bytes = new Uint8Array(rgb.length * 3);
  for (let i = 0; i < rgb.length; i++) {
    bytes[i * 3] = rgb[i][0];
    bytes[i * 3 + 1] = rgb[i][1];
    bytes[i * 3 + 2] = rgb[i][2];
  }
  return `b64:${bytesToBase64(bytes)}`;
}

export function unpackRgbGrid(encoded: string | undefined, expectedLen: number): RgbColor[] | undefined {
  if (!encoded) return undefined;
  const clean = encoded.trim();
  if (!clean.startsWith('b64:')) return undefined;
  const bytes = base64ToBytes(clean.slice(4));
  if (bytes.length < expectedLen * 3) return undefined;
  const out = new Array<RgbColor>(expectedLen);
  for (let i = 0; i < expectedLen; i++) {
    out[i] = [bytes[i * 3], bytes[i * 3 + 1], bytes[i * 3 + 2]];
  }
  return out;
}

export function extractPhotoRgbGrid(rgba: Uint8ClampedArray, gridW: number): RgbColor[] {
  const total = gridW * gridW;
  const out = new Array<RgbColor>(total);
  for (let i = 0; i < total; i++) {
    const base = i * 4;
    const alpha = (rgba[base + 3] ?? 255) / 255;
    const r = Math.round(rgba[base] * alpha + 15 * (1 - alpha));
    const g = Math.round(rgba[base + 1] * alpha + 23 * (1 - alpha));
    const b = Math.round(rgba[base + 2] * alpha + 42 * (1 - alpha));
    out[i] = clampDarkRgb([r, g, b]);
  }
  return out;
}

export function ditherRgbaToHalftone(
  rgba: Uint8ClampedArray,
  gridW: number,
  params: Pick<HalftoneRenderParams, 'dither' | 'contrast' | 'brightness'>,
): boolean[] {
  const contrast = Math.max(0.2, Math.min(3.0, params.contrast));
  const brightness = Math.max(-0.8, Math.min(0.8, params.brightness));
  const total = gridW * gridW;
  const luma = new Float32Array(total);

  for (let i = 0; i < total; i++) {
    const base = i * 4;
    const alpha = (rgba[base + 3] ?? 255) / 255;
    const r = rgba[base] * alpha + 255 * (1 - alpha);
    const g = rgba[base + 1] * alpha + 255 * (1 - alpha);
    const b = rgba[base + 2] * alpha + 255 * (1 - alpha);
    const raw = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    luma[i] = Math.max(0, Math.min(1, (raw - 0.5) * contrast + 0.5 + brightness));
  }

  const dark = new Array<boolean>(total).fill(false);

  if (params.dither === 'threshold') {
    for (let i = 0; i < total; i++) dark[i] = luma[i] < 0.5;
    return dark;
  }

  if (params.dither === 'bayer') {
    const bayer = [
      [0, 8, 2, 10],
      [12, 4, 14, 6],
      [3, 11, 1, 9],
      [15, 7, 13, 5],
    ];
    for (let y = 0; y < gridW; y++) {
      for (let x = 0; x < gridW; x++) {
        const threshold = (bayer[y & 3][x & 3] + 0.5) / 16;
        dark[y * gridW + x] = luma[y * gridW + x] < threshold;
      }
    }
    return dark;
  }

  if (params.dither === 'atkinson') {
    const offsets = [
      [1, 0],
      [2, 0],
      [-1, 1],
      [0, 1],
      [1, 1],
      [0, 2],
    ];
    for (let y = 0; y < gridW; y++) {
      for (let x = 0; x < gridW; x++) {
        const idx = y * gridW + x;
        const old = luma[idx];
        const next = old < 0.5 ? 0 : 1;
        dark[idx] = next === 0;
        const err = (old - next) / 8;
        for (const [dx, dy] of offsets) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx >= 0 && nx < gridW && ny >= 0 && ny < gridW) {
            const nIdx = ny * gridW + nx;
            luma[nIdx] = Math.max(0, Math.min(1, luma[nIdx] + err));
          }
        }
      }
    }
    return dark;
  }

  // Floyd-Steinberg with serpentine scan
  for (let y = 0; y < gridW; y++) {
    const serpentine = y % 2 === 1;
    const dir = serpentine ? -1 : 1;
    for (let step = 0; step < gridW; step++) {
      const x = serpentine ? gridW - 1 - step : step;
      const idx = y * gridW + x;
      const old = luma[idx];
      const next = old < 0.5 ? 0 : 1;
      dark[idx] = next === 0;
      const err = old - next;
      const neighbors: Array<[number, number, number]> = [
        [dir, 0, 7 / 16],
        [-dir, 1, 3 / 16],
        [0, 1, 5 / 16],
        [dir, 1, 1 / 16],
      ];
      for (const [dx, dy, weight] of neighbors) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx >= 0 && nx < gridW && ny >= 0 && ny < gridW) {
          const nIdx = ny * gridW + nx;
          luma[nIdx] = Math.max(0, Math.min(1, luma[nIdx] + err * weight));
        }
      }
    }
  }
  return dark;
}

export function buildDefaultHalftoneArtGrid(
  gridW = CANONICAL_HALFTONE_GRID_W,
  params: Pick<HalftoneRenderParams, 'dither' | 'contrast' | 'brightness'> = DEFAULT_HALFTONE_PARAMS,
): boolean[] {
  const rgba = new Uint8ClampedArray(gridW * gridW * 4);
  const center = gridW / 2;
  const maxR = center * 1.15;
  for (let y = 0; y < gridW; y++) {
    for (let x = 0; x < gridW; x++) {
      const dx = x - center;
      const dy = y - center;
      const dist = Math.sqrt(dx * dx + dy * dy) / maxR;
      const wave = Math.cos(dist * Math.PI * 5.5) * 0.22 + (1 - dist * 0.6);
      const v = Math.max(0.12, Math.min(0.92, wave));
      const idx = (y * gridW + x) * 4;
      rgba[idx] = Math.round(v * 225);
      rgba[idx + 1] = Math.min(255, Math.round(v * 242));
      rgba[idx + 2] = Math.min(255, Math.round(v * 255));
      rgba[idx + 3] = 255;
    }
  }
  return ditherRgbaToHalftone(rgba, gridW, params);
}

export function sanitizeHalftonePreset(raw: unknown): HalftonePreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const presetId = String(obj.preset_id || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 48);
  const bitsPack = typeof obj.bits_pack === 'string' ? obj.bits_pack.trim() : '';
  const gridW = Math.max(63, Math.min(270, Math.floor(Number(obj.grid_w) || CANONICAL_HALFTONE_GRID_W)));
  const validBitsPack = bitsPack.startsWith('b64:')
    ? isValidBase64Body(bitsPack.slice(4))
    : bitsPack.length > 0 && bitsPack.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(bitsPack);
  if (!presetId || !validBitsPack || bitsPack.length > 65536) return null;

  const rawRgbPack = typeof obj.rgb_pack === 'string' ? obj.rgb_pack.trim() : '';
  const rgbPack =
    rawRgbPack &&
    rawRgbPack.length <= 300000 &&
    rawRgbPack.startsWith('b64:') &&
    isValidBase64Body(rawRgbPack.slice(4))
      ? rawRgbPack
      : undefined;

  const parsedFg = typeof obj.fg === 'string' ? parseHexRgb(obj.fg) : null;
  const parsedBg = typeof obj.bg === 'string' ? parseHexRgb(obj.bg) : null;

  return {
    preset_id: presetId,
    name: String(obj.name || presetId).trim().slice(0, 60) || presetId,
    grid_w: gridW,
    dither: normalizeDitherMethod(typeof obj.dither === 'string' ? obj.dither : undefined),
    contrast: Math.max(0.2, Math.min(3.0, Number(obj.contrast) || 1.25)),
    brightness: Math.max(-0.8, Math.min(0.8, Number(obj.brightness) || 0)),
    color_mode: normalizeColorMode(typeof obj.color_mode === 'string' ? obj.color_mode : undefined),
    fg: parsedFg ? formatHexRgb(parsedFg) : '#0f172a',
    bg: parsedBg ? formatHexRgb(parsedBg) : '#ffffff',
    bits_pack: bitsPack,
    ...(rgbPack ? { rgb_pack: rgbPack } : {}),
    created_at: typeof obj.created_at === 'string' && obj.created_at ? obj.created_at : new Date().toISOString(),
  };
}
