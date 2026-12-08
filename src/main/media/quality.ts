// One quality system shared by Offline, Hybrid and Online modes.
// The requested output size never depends on the network mode: each engine renders at the size its model is
// good at, then the result is upscaled (AI upscaler when available, otherwise Lanczos) to the exact target,
// and the real pixel size is read back from the file before anything is reported.

export type Quality = 'draft' | 'standard' | 'high' | 'ultra';
export const QUALITIES: Quality[] = ['draft', 'standard', 'high', 'ultra'];

/** Long side of the delivered image for each preset (draft = whatever the engine renders natively). */
export const QUALITY_LONG: Record<Quality, number> = { draft: 0, standard: 1024, high: 2048, ultra: 3840 };
export const QUALITY_LABEL: Record<Quality, string> = { draft: 'Draft (native)', standard: 'Standard 1024', high: 'High 2048', ultra: 'Ultra 4K' };

/** Width:height ratio as a number, from "16:9", "4:5", "2.39:1" … */
export function ratioOf(aspect: string): number {
  const m = String(aspect).match(/^\s*(\d+(?:\.\d+)?)\s*[:x×/]\s*(\d+(?:\.\d+)?)\s*$/);
  const r = m ? Number(m[1]) / Number(m[2]) : 1;
  return Number.isFinite(r) && r > 0.2 && r < 5 ? r : 1;
}

const r8 = (n: number) => Math.max(64, Math.round(n / 8) * 8);
const r64 = (n: number) => Math.max(256, Math.round(n / 64) * 64);

/**
 * Delivered size for a quality preset and aspect ratio.
 * standard: ≈1024² pixels (1024×1024 square, 1344×768-class for wide); high/ultra: long side 2048 / 3840.
 */
export function targetSize(quality: Quality, ratio: number, native?: { width: number; height: number }): { width: number; height: number } {
  if (quality === 'draft') return native ?? baseSize(512, ratio);
  if (quality === 'standard') { const k = Math.sqrt((1024 * 1024) / ratio); return { width: r8(ratio * k), height: r8(k) }; }
  const L = QUALITY_LONG[quality];
  return ratio >= 1 ? { width: L, height: r8(L / ratio) } : { width: r8(L * ratio), height: L };
}

/** Generation size near `base`² pixels with the right ratio, in multiples of 64 (what SD-family models need). */
export function baseSize(base: number, ratio: number): { width: number; height: number } {
  const k = Math.sqrt((base * base) / ratio);
  return { width: r64(ratio * k), height: r64(k) };
}

/** Native training resolution of a checkpoint: SD 1.5-class = 512, SDXL / Flux / SD3 = 1024. */
export function nativeBase(checkpoint: string | undefined): 512 | 1024 {
  return checkpoint && /xl|sdxl|pony|illustrious|flux|sd3|turbo_v2/i.test(checkpoint) ? 1024 : 512;
}

export interface LocalPlan {
  /** first-pass latent size */
  base: { width: number; height: number };
  /** second "hires fix" pass: latent upscale factor (1 = none) */
  hires: number;
  /** pixels after VAE decode */
  decoded: { width: number; height: number };
  /** final upscale: AI model, Lanczos resample, or none */
  upscale: 'model' | 'lanczos' | 'none';
  target: { width: number; height: number };
}

/**
 * How a local Stable Diffusion engine reaches the target:
 *  base pass at the model's native size → optional 1.5× hires-fix pass (adds real detail, costs VRAM/time)
 *  → 4× AI upscaler (tiled, so it fits in 4 GB) → exact resize to the target.
 * lowMemory skips the hires pass at very large targets' base sizes beyond what a 4 GB card can denoise comfortably.
 */
export function planLocal(target: { width: number; height: number }, native: 512 | 1024, opts: { upscaler: boolean; lowMemory: boolean; baseOverride?: number; noHires?: boolean }): LocalPlan {
  const ratio = target.width / target.height;
  const nativePx = opts.baseOverride ?? native;
  // base pass: native size, but never larger than the target itself
  const tLong = Math.max(target.width, target.height);
  const basePx = Math.min(nativePx, Math.max(256, Math.round(Math.sqrt(target.width * target.height))));
  const base = baseSize(basePx, ratio);
  const bLong = Math.max(base.width, base.height);
  // hires fix when the target is clearly bigger than the base pass (and the card can take the second pass)
  const maxHiresLong = opts.lowMemory ? (native === 1024 ? 1280 : 1152) : native === 1024 ? 1792 : 1280;
  let hires = 1;
  if (tLong >= bLong * 1.4 && !opts.noHires) hires = Math.min(1.5, maxHiresLong / bLong);
  if (hires < 1.2) hires = 1;
  const decoded = hires > 1 ? { width: r8(base.width * hires), height: r8(base.height * hires) } : base;
  const dLong = Math.max(decoded.width, decoded.height);
  const upscale: LocalPlan['upscale'] = tLong <= dLong ? (tLong === dLong && target.width === decoded.width && target.height === decoded.height ? 'none' : 'lanczos') : opts.upscaler ? 'model' : 'lanczos';
  return { base, hires, decoded, upscale, target };
}

/** Real pixel size of a PNG / JPEG / WebP / GIF buffer (null when unknown). */
export function imageDims(buf: Buffer): { width: number; height: number } | null {
  if (!buf || buf.length < 24) return null;
  // PNG: IHDR
  if (buf.readUInt32BE(0) === 0x89504e47) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  // GIF
  if (buf.toString('ascii', 0, 3) === 'GIF') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  // WebP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const fmt = buf.toString('ascii', 12, 16);
    if (fmt === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (fmt === 'VP8L') { const b = buf.readUInt32LE(21); return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; }
    if (fmt === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  }
  // JPEG: walk markers to a SOFn
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const mk = buf[i + 1];
      if (mk === 0xd8 || mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      i += 2 + len;
    }
  }
  return null;
}

/** Friendly description of a delivered resolution: "3840×2160 (4K UHD)". */
export function describeSize(w: number, h: number): string {
  const L = Math.max(w, h);
  const tag = L >= 3840 ? '4K' : L >= 2048 ? '2K+' : L >= 1536 ? 'high-res' : L >= 1024 ? 'standard' : 'small';
  return `${w}×${h} (${tag})`;
}

/** Quality keywords in a request ("in 4k", "high res", "ultra hd", "wallpaper") → preset, else undefined. */
export function qualityFromText(text: string): Quality | undefined {
  const t = text.toLowerCase();
  if (/\b(4k|uhd|ultra[- ]?hd|ultra[- ]?high|2160p|3840)\b/.test(t)) return 'ultra';
  if (/\b(2k|1440p|high[- ]?res(olution)?|hi[- ]?res|hd wallpaper|full ?hd|1080p|2048)\b/.test(t)) return 'high';
  if (/\b(draft|quick|rough|fast)\b/.test(t)) return 'draft';
  return undefined;
}

/** Aspect keywords ("portrait", "phone wallpaper", "landscape", "16:9") → ratio string. */
export function aspectFromText(text: string): string | undefined {
  const t = text.toLowerCase();
  const m = t.match(/\b(\d{1,2}(?:\.\d+)?)\s*[:x×]\s*(\d{1,2}(?:\.\d+)?)\b/);
  if (m) return `${m[1]}:${m[2]}`;
  if (/\b(phone wallpaper|story|reel|tiktok|vertical)\b/.test(t)) return '9:16';
  if (/\b(instagram portrait|4:5)\b/.test(t)) return '4:5';
  if (/\bportrait\b/.test(t)) return '2:3';
  if (/\b(desktop wallpaper|landscape|widescreen|cinematic|youtube thumbnail|banner)\b/.test(t)) return '16:9';
  if (/\bsquare\b/.test(t)) return '1:1';
  return undefined;
}
