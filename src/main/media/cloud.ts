// Online media engines. Keys come from .env / HUD Settings → Media. Each function returns raw bytes.
import type { ImageRequest, VideoRequest, MediaResult, Aspect } from './common';
import { download, poll, extFromMime } from './common';
import { ratioOf } from './quality';
import { getKey, KeyName } from '../config';

export type CloudImage = 'openai' | 'gemini' | 'stability' | 'fal' | 'replicate' | 'luma';
export type CloudVideo = 'gemini' | 'fal' | 'replicate' | 'luma' | 'runway';

const need = (k: KeyName, label: string) => { const v = getKey(k); if (!v) throw new Error(`${label} API key missing — add ${k} in Settings → Media (or .env).`); return v; };
interface Opts { model: string; signal?: AbortSignal; onTick?: (s: number) => void; quality?: OpenAIQuality }
export type OpenAIQuality = 'low' | 'medium' | 'high' | 'auto';
/** App quality → gpt-image quality (draft is cheapest; high/ultra ask for the best the model paints). */
export const openaiQuality = (q: string | undefined): OpenAIQuality => (q === 'draft' ? 'low' : q === 'high' || q === 'ultra' ? 'high' : 'medium');
/** Aspect ratios Gemini native image models accept in generationConfig.imageConfig. */
export const GEMINI_ASPECTS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
export function geminiImageConfig(aspect?: string): any {
  const g: any = { responseModalities: ['TEXT', 'IMAGE'] };
  if (aspect && GEMINI_ASPECTS.includes(aspect)) g.imageConfig = { aspectRatio: aspect };
  return g;
}
function geminiImagePart(j: any, engine: string): MediaResult {
  const part = (j.candidates?.[0]?.content?.parts ?? []).find((x: any) => x.inlineData?.data || x.inline_data?.data);
  const inl = part?.inlineData ?? part?.inline_data;
  if (!inl) throw new Error('Gemini returned no image (the request may have been declined by Google).');
  return { buf: Buffer.from(inl.data, 'base64'), ext: extFromMime(inl.mimeType ?? inl.mime_type ?? null, 'png'), engine };
}

async function jsonOrThrow(r: Response, label: string) {
  const text = await r.text();
  let j: any; try { j = JSON.parse(text); } catch { j = { raw: text }; }
  if (!r.ok) throw new Error(`${label} error ${r.status}: ${String(j?.error?.message ?? j?.message ?? j?.detail ?? j?.error ?? j?.raw ?? text).slice(0, 300)}`);
  return j;
}

const openaiSize = (a: Aspect) => { const r = ratioOf(a); return r >= 1.2 ? '1536x1024' : r <= 0.83 ? '1024x1536' : '1024x1024'; };
const falImageSize = (a: Aspect) => ({ '1:1': 'square_hd', '16:9': 'landscape_16_9', '9:16': 'portrait_16_9', '4:3': 'landscape_4_3', '3:4': 'portrait_4_3' } as const)[a];

// ================================================================== zero-key public engine
/** Pollinations.ai public text-to-image endpoint (no account, no key; safe=true keeps their NSFW filter on). */
export function pollinationsUrl(r: Pick<ImageRequest, 'prompt' | 'negative' | 'width' | 'height' | 'seed'>, model = 'flux') {
  // the free tier renders up to ~1440 px on the long side: keep the aspect ratio, upscale afterwards
  const k = Math.min(1, 1440 / Math.max(r.width, r.height));
  const w = Math.max(256, Math.round((r.width * k) / 8) * 8), h = Math.max(256, Math.round((r.height * k) / 8) * 8);
  const q = new URLSearchParams({ width: String(w), height: String(h), seed: String(r.seed % 2147483647), nologo: 'true', safe: 'true', private: 'true', model });
  if (r.negative) q.set('negative_prompt', r.negative.slice(0, 300));
  return `https://image.pollinations.ai/prompt/${encodeURIComponent(r.prompt.slice(0, 1500))}?${q}`;
}

export async function freeImage(r: ImageRequest, signal?: AbortSignal): Promise<MediaResult> {
  let lastErr = '';
  for (const model of ['flux', 'turbo']) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 120_000);
      signal?.addEventListener('abort', () => ac.abort(), { once: true });
      const res = await fetch(pollinationsUrl(r, model), { signal: ac.signal, headers: { 'User-Agent': 'SAMMI-Desktop' } }).finally(() => clearTimeout(t));
      const mime = res.headers.get('content-type');
      if (!res.ok || !/^image\//.test(mime ?? '')) { lastErr = `HTTP ${res.status}`; continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 2000) { lastErr = 'empty image'; continue; }
      return { buf, ext: extFromMime(mime, 'jpg'), engine: `Pollinations ${model} (free)`, width: r.width, height: r.height };
    } catch (e: any) { if (signal?.aborted) throw e; lastErr = e?.message ?? String(e); }
  }
  throw new Error('the free online image service is busy (' + lastErr + ')');
}

// ================================================================== images
export async function cloudImage(p: CloudImage, r: ImageRequest, o: Opts): Promise<MediaResult> {
  // providers only know the classic ratios: ask for the nearest one, the result is cropped/upscaled to the exact target afterwards
  const CLASSIC = ['1:1', '16:9', '9:16', '4:3', '3:4'];
  if (!CLASSIC.includes(r.aspect)) { const want = ratioOf(r.aspect); r = { ...r, aspect: CLASSIC.reduce((b, c) => (Math.abs(Math.log(ratioOf(c) / want)) < Math.abs(Math.log(ratioOf(b) / want)) ? c : b)) }; }
  switch (p) {
    case 'openai': {
      const key = need('OPENAI_API_KEY', 'OpenAI');
      const body: any = { model: o.model, prompt: r.negative ? `${r.prompt}\nAvoid: ${r.negative}` : r.prompt, n: 1, size: openaiSize(r.aspect) };
      if (/^gpt-image/i.test(o.model)) { body.quality = o.quality ?? 'medium'; body.output_format = 'png'; }
      if (/dall-e/.test(o.model)) { body.response_format = 'b64_json'; body.size = r.aspect === '16:9' ? '1792x1024' : r.aspect === '9:16' ? '1024x1792' : '1024x1024'; }
      const j = await jsonOrThrow(await fetch('https://api.openai.com/v1/images/generations', { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: o.signal }), 'OpenAI Images');
      const d = j.data?.[0];
      if (d?.b64_json) return { buf: Buffer.from(d.b64_json, 'base64'), ext: 'png', engine: `OpenAI ${o.model}` };
      if (d?.url) { const x = await download(d.url, {}, o.signal); return { buf: x.buf, ext: extFromMime(x.mime, 'png'), engine: `OpenAI ${o.model}` }; }
      throw new Error('OpenAI returned no image');
    }
    case 'gemini': {
      const key = need('GEMINI_API_KEY', 'Gemini');
      const base = `https://generativelanguage.googleapis.com/v1beta/models/${o.model}`;
      if (/^imagen/i.test(o.model)) {
        const j = await jsonOrThrow(await fetch(`${base}:predict`, { method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ instances: [{ prompt: r.prompt }], parameters: { sampleCount: 1, aspectRatio: r.aspect } }), signal: o.signal }), 'Gemini Imagen');
        const b64 = j.predictions?.[0]?.bytesBase64Encoded;
        if (!b64) throw new Error('Imagen returned no image (the prompt may have been blocked by Google).');
        return { buf: Buffer.from(b64, 'base64'), ext: extFromMime(j.predictions[0].mimeType ?? null, 'png'), engine: `Google ${o.model}` };
      }
      // Gemini native image models (e.g. gemini-2.5-flash-image)
      const j = await jsonOrThrow(await fetch(`${base}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts: [{ text: `Generate an image (${r.aspect}): ${r.prompt}${r.negative ? `. Avoid: ${r.negative}` : ''}` }] }], generationConfig: geminiImageConfig(r.aspect) }), signal: o.signal }), 'Gemini');
      const part = (j.candidates?.[0]?.content?.parts ?? []).find((x: any) => x.inlineData?.data || x.inline_data?.data);
      const inl = part?.inlineData ?? part?.inline_data;
      if (!inl) throw new Error('Gemini returned no image.');
      return { buf: Buffer.from(inl.data, 'base64'), ext: extFromMime(inl.mimeType ?? inl.mime_type ?? null, 'png'), engine: `Google ${o.model}` };
    }
    case 'stability': {
      const key = need('STABILITY_API_KEY', 'Stability');
      const form = new FormData();
      form.append('prompt', r.prompt);
      if (r.negative) form.append('negative_prompt', r.negative);
      form.append('aspect_ratio', r.aspect);
      form.append('output_format', 'png');
      if (r.seed >= 0) form.append('seed', String(r.seed % 4294967294));
      const ep = o.model === 'ultra' ? 'ultra' : o.model.startsWith('sd3') ? 'sd3' : 'core';
      if (ep === 'sd3') form.append('model', o.model);
      const res = await fetch(`https://api.stability.ai/v2beta/stable-image/generate/${ep}`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, Accept: 'image/*' }, body: form, signal: o.signal });
      if (!res.ok) throw new Error(`Stability error ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return { buf: Buffer.from(await res.arrayBuffer()), ext: 'png', engine: `Stability ${o.model}` };
    }
    case 'fal': {
      const out = await falRun(o.model, { prompt: r.prompt, negative_prompt: r.negative || undefined, image_size: falImageSize(r.aspect), num_images: 1, seed: r.seed >= 0 ? r.seed : undefined }, o);
      const url = out.images?.[0]?.url ?? out.image?.url;
      if (!url) throw new Error('fal returned no image');
      const x = await download(url, {}, o.signal);
      return { buf: x.buf, ext: extFromMime(x.mime, 'png'), engine: `fal ${o.model}` };
    }
    case 'replicate': {
      const url = await replicateRun(o.model, { prompt: r.prompt, aspect_ratio: r.aspect, output_format: 'png', negative_prompt: r.negative || undefined }, o);
      const x = await download(url, {}, o.signal);
      return { buf: x.buf, ext: extFromMime(x.mime, 'png'), engine: `Replicate ${o.model}` };
    }
    case 'luma': {
      const g = await lumaRun('/generations/image', { prompt: r.prompt, model: o.model, aspect_ratio: r.aspect }, o, 5 * 60_000);
      const x = await download(g.assets?.image, {}, o.signal);
      return { buf: x.buf, ext: extFromMime(x.mime, 'jpg'), engine: `Luma ${o.model}` };
    }
  }
}

// ================================================================== video
export async function cloudVideo(p: CloudVideo, r: VideoRequest, o: Opts & { firstFrame?: () => Promise<string> }): Promise<MediaResult> {
  switch (p) {
    case 'gemini': {
      const key = need('GEMINI_API_KEY', 'Gemini');
      const start = await jsonOrThrow(await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${o.model}:predictLongRunning`, {
        method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, signal: o.signal,
        body: JSON.stringify({ instances: [{ prompt: r.prompt }], parameters: { aspectRatio: r.aspect === '9:16' ? '9:16' : '16:9', ...(r.negative ? { negativePrompt: r.negative } : {}) } }),
      }), 'Google Veo');
      const op = await poll(async () => {
        const j = await jsonOrThrow(await fetch(`https://generativelanguage.googleapis.com/v1beta/${start.name}`, { headers: { 'x-goog-api-key': key }, signal: o.signal }), 'Google Veo');
        if (j.error) throw new Error('Veo: ' + (j.error.message ?? JSON.stringify(j.error)));
        return j.done ? j : undefined;
      }, { everyMs: 8000, timeoutMs: 15 * 60_000, signal: o.signal, onTick: o.onTick });
      const uri = op.response?.generateVideoResponse?.generatedSamples?.[0]?.video?.uri ?? op.response?.generatedVideos?.[0]?.video?.uri;
      if (!uri) throw new Error('Veo finished without a video (the prompt may have been blocked by Google).');
      const x = await download(uri, { 'x-goog-api-key': key }, o.signal);
      return { buf: x.buf, ext: 'mp4', engine: `Google ${o.model}`, seconds: 8 };
    }
    case 'fal': {
      const out = await falRun(o.model, { prompt: r.prompt, negative_prompt: r.negative || undefined, aspect_ratio: r.aspect, duration: r.seconds, seed: r.seed >= 0 ? r.seed : undefined }, { ...o }, 20 * 60_000);
      const url = out.video?.url ?? out.videos?.[0]?.url;
      if (!url) throw new Error('fal returned no video');
      const x = await download(url, {}, o.signal);
      return { buf: x.buf, ext: extFromMime(x.mime, 'mp4'), engine: `fal ${o.model}`, seconds: r.seconds };
    }
    case 'replicate': {
      const url = await replicateRun(o.model, { prompt: r.prompt, aspect_ratio: r.aspect, duration: r.seconds, negative_prompt: r.negative || undefined }, o, 20 * 60_000);
      const x = await download(url, {}, o.signal);
      return { buf: x.buf, ext: extFromMime(x.mime, 'mp4'), engine: `Replicate ${o.model}`, seconds: r.seconds };
    }
    case 'luma': {
      const g = await lumaRun('/generations', { prompt: r.prompt, model: o.model, aspect_ratio: r.aspect, duration: r.seconds > 6 ? '9s' : '5s' }, o, 20 * 60_000);
      const x = await download(g.assets?.video, {}, o.signal);
      return { buf: x.buf, ext: 'mp4', engine: `Luma ${o.model}`, seconds: r.seconds > 6 ? 9 : 5 };
    }
    case 'runway': {
      const key = need('RUNWAYML_API_SECRET', 'Runway');
      if (!o.firstFrame) throw new Error('Runway needs a first frame');
      const promptImage = await o.firstFrame(); // Runway animates an image: we generate the first frame, then animate it
      const ratio = r.aspect === '9:16' || r.aspect === '3:4' ? '720:1280' : '1280:720';
      const headers = { Authorization: `Bearer ${key}`, 'X-Runway-Version': '2024-11-06', 'Content-Type': 'application/json' };
      const task = await jsonOrThrow(await fetch('https://api.dev.runwayml.com/v1/image_to_video', { method: 'POST', headers, signal: o.signal, body: JSON.stringify({ model: o.model, promptImage, promptText: r.prompt.slice(0, 1000), ratio, duration: r.seconds > 6 ? 10 : 5 }) }), 'Runway');
      const done = await poll(async () => {
        const j = await jsonOrThrow(await fetch(`https://api.dev.runwayml.com/v1/tasks/${task.id}`, { headers, signal: o.signal }), 'Runway');
        if (j.status === 'FAILED' || j.status === 'CANCELLED') throw new Error('Runway task ' + j.status + ': ' + (j.failure ?? ''));
        return j.status === 'SUCCEEDED' ? j : undefined;
      }, { everyMs: 5000, timeoutMs: 15 * 60_000, signal: o.signal, onTick: o.onTick });
      const x = await download(done.output?.[0], {}, o.signal);
      return { buf: x.buf, ext: 'mp4', engine: `Runway ${o.model}`, seconds: r.seconds > 6 ? 10 : 5 };
    }
  }
}

// ================================================================== provider plumbing
async function falRun(model: string, input: Record<string, unknown>, o: Opts, timeoutMs = 5 * 60_000): Promise<any> {
  const key = need('FAL_KEY', 'fal');
  const headers = { Authorization: `Key ${key}`, 'Content-Type': 'application/json' };
  const clean = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  const q = await jsonOrThrow(await fetch(`https://queue.fal.run/${model}`, { method: 'POST', headers, body: JSON.stringify(clean), signal: o.signal }), 'fal');
  const statusUrl = q.status_url ?? `https://queue.fal.run/${model}/requests/${q.request_id}/status`;
  const responseUrl = q.response_url ?? `https://queue.fal.run/${model}/requests/${q.request_id}`;
  await poll(async () => {
    const s = await jsonOrThrow(await fetch(statusUrl, { headers, signal: o.signal }), 'fal');
    if (s.status === 'ERROR' || s.error) throw new Error('fal: ' + (s.error ?? 'job failed'));
    return s.status === 'COMPLETED' ? true : undefined;
  }, { everyMs: 2000, timeoutMs, signal: o.signal, onTick: o.onTick });
  return jsonOrThrow(await fetch(responseUrl, { headers, signal: o.signal }), 'fal');
}

async function replicateRun(model: string, input: Record<string, unknown>, o: Opts, timeoutMs = 5 * 60_000): Promise<string> {
  const key = need('REPLICATE_API_TOKEN', 'Replicate');
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'wait=55' };
  const clean = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  const url = model.includes(':') ? 'https://api.replicate.com/v1/predictions' : `https://api.replicate.com/v1/models/${model}/predictions`;
  const body = model.includes(':') ? { version: model.split(':')[1], input: clean } : { input: clean };
  let p = await jsonOrThrow(await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: o.signal }), 'Replicate');
  if (p.status !== 'succeeded') {
    p = await poll(async () => {
      const j = await jsonOrThrow(await fetch(p.urls.get, { headers: { Authorization: `Bearer ${key}` }, signal: o.signal }), 'Replicate');
      if (j.status === 'failed' || j.status === 'canceled') throw new Error('Replicate: ' + (j.error ?? j.status));
      return j.status === 'succeeded' ? j : undefined;
    }, { everyMs: 3000, timeoutMs, signal: o.signal, onTick: o.onTick });
  }
  const out = Array.isArray(p.output) ? p.output[0] : p.output;
  if (typeof out !== 'string') throw new Error('Replicate returned no file');
  return out;
}

async function lumaRun(pathname: string, body: Record<string, unknown>, o: Opts, timeoutMs: number): Promise<any> {
  const key = need('LUMA_API_KEY', 'Luma');
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' };
  const g = await jsonOrThrow(await fetch(`https://api.lumalabs.ai/dream-machine/v1${pathname}`, { method: 'POST', headers, body: JSON.stringify(body), signal: o.signal }), 'Luma');
  return poll(async () => {
    const j = await jsonOrThrow(await fetch(`https://api.lumalabs.ai/dream-machine/v1/generations/${g.id}`, { headers, signal: o.signal }), 'Luma');
    if (j.state === 'failed') throw new Error('Luma: ' + (j.failure_reason ?? 'failed'));
    return j.state === 'completed' ? j : undefined;
  }, { everyMs: 4000, timeoutMs, signal: o.signal, onTick: o.onTick });
}

/** Which cloud providers have keys configured. */
export function cloudKeys(): Record<string, boolean> {
  return { openai: !!getKey('OPENAI_API_KEY'), gemini: !!getKey('GEMINI_API_KEY'), stability: !!getKey('STABILITY_API_KEY'), fal: !!getKey('FAL_KEY'), replicate: !!getKey('REPLICATE_API_TOKEN'), luma: !!getKey('LUMA_API_KEY'), runway: !!getKey('RUNWAYML_API_SECRET') };
}

// ================================================================== reference pictures (cloud, explicit consent only)

export type RefRole = 'character' | 'face' | 'hair' | 'outfit' | 'accessories' | 'background' | 'pose' | 'composition' | 'lighting' | 'palette' | 'style' | 'environment' | 'general';
export const REF_ROLES: RefRole[] = ['character', 'face', 'hair', 'outfit', 'accessories', 'background', 'pose', 'composition', 'lighting', 'palette', 'style', 'environment', 'general'];
/** One picture may play several roles (e.g. outfit + accessories). */
export interface RefImage { buf: Buffer; mime: string; role: RefRole | RefRole[] }

const ROLE_TEXT: Record<RefRole, string> = {
  character: 'the primary character: keep the same overall identity, silhouette and look',
  face: 'face and appearance: keep the face shape, features, skin tone and eye colour',
  hair: 'the hairstyle: keep the cut, length, colour and styling',
  outfit: 'the outfit: keep the garments, their construction, fabric, colours, layers and footwear',
  accessories: 'the accessories: keep the visible jewellery, glasses, bags, hats and similar items',
  background: 'the background: keep this backdrop, its layout and its mood',
  pose: 'the pose: match the body position and gesture',
  composition: 'the composition: keep the camera position, perspective, framing and subject placement',
  lighting: 'the lighting: match the light direction, softness, colour temperature and contrast',
  palette: 'the colour palette: use these colours and this colour grading',
  style: 'the artistic style: match the rendering style, medium and brushwork',
  environment: 'the environment: keep the place, architecture, weather and atmosphere',
  general: 'a general reference: use it as visual guidance',
};

export const rolesOf = (r: RefRole | RefRole[]): RefRole[] => { const list = (Array.isArray(r) ? r : [r]).filter((x) => x in ROLE_TEXT); return list.length ? [...new Set(list)] : ['general']; };

/** Turn the user's prompt and the role of each picture into one instruction. Pure (unit-tested). */
export function referencePrompt(prompt: string, roles: (RefRole | RefRole[])[], aspect: string, negative?: string): string {
  const lines = roles.map((r, i) => `Image ${i + 1} gives ${rolesOf(r).map((x) => ROLE_TEXT[x]).join('; and ')}.`);
  return [`Create a new ${aspect} image using the attached reference images.`, ...lines, `Request: ${prompt}`, negative ? `Avoid: ${negative}` : '', 'Follow the references closely where they apply; exact likeness is not guaranteed.'].filter(Boolean).join('\n');
}

/** Gemini model used for reference conditioning when the configured image model can't take input images (Imagen can't). */
export const GEMINI_REFERENCE_MODEL = 'gemini-2.5-flash-image';

/**
 * Reference-conditioned generation on a cloud provider. The caller must already have the user's consent to send these
 * pictures (studioGenerate enforces it). Official endpoints only:
 *  - OpenAI: POST /v1/images/edits (multipart, several image[] parts; gpt-image models);
 *  - Gemini: POST /v1beta/models/{model}:generateContent with inline image parts (native image models).
 */
export async function cloudReferenceImage(p: 'openai' | 'gemini', prompt: string, refs: RefImage[], aspect: string, o: Opts & { negative?: string }, fetchImpl: typeof fetch = fetch): Promise<MediaResult> {
  if (!refs.length) throw new Error('Add at least one reference picture.');
  if (refs.length > 4) throw new Error('Use at most 4 reference pictures.');
  const text = referencePrompt(prompt, refs.map((r) => r.role), aspect, o.negative);
  const mimeExt = (m: string) => (m.split('/')[1] === 'jpeg' ? 'jpg' : m.split('/')[1]);
  if (p === 'openai') {
    const key = need('OPENAI_API_KEY', 'OpenAI');
    const model = /^gpt-image/i.test(o.model) ? o.model : 'gpt-image-1';
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', text);
    form.append('size', openaiSize(aspect));
    form.append('n', '1');
    if (o.quality) form.append('quality', o.quality);
    refs.forEach((r, i) => form.append('image[]', new Blob([r.buf], { type: r.mime }), `reference-${i + 1}.${mimeExt(r.mime)}`));
    const j = await jsonOrThrow(await fetchImpl('https://api.openai.com/v1/images/edits', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: o.signal }), 'OpenAI Images');
    const d = j.data?.[0];
    if (d?.b64_json) return { buf: Buffer.from(d.b64_json, 'base64'), ext: 'png', engine: `OpenAI ${model} (references)` };
    throw new Error('OpenAI returned no image');
  }
  const key = need('GEMINI_API_KEY', 'Gemini');
  const model = /^imagen/i.test(o.model) ? GEMINI_REFERENCE_MODEL : o.model;
  const parts: any[] = [{ text }, ...refs.map((r) => ({ inline_data: { mime_type: r.mime, data: r.buf.toString('base64') } }))];
  const j = await jsonOrThrow(await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts }], generationConfig: geminiImageConfig(aspect) }), signal: o.signal }), 'Gemini');
  return geminiImagePart(j, `Google ${model} (references)`);
}

// ================================================================== cloud editing (explicit consent only)

export interface CloudEditInput { buf: Buffer; mime: string }
/**
 * Edit one picture on a cloud provider. The caller must already hold the user's consent for this request.
 *  - OpenAI: POST /v1/images/edits with `image` (+ optional `mask`: a PNG whose transparent pixels mark the area to
 *    repaint, same size as the image), `quality`, `output_format`, `size`.
 *  - Gemini: generateContent with the picture and the instruction (no painted mask; the model decides the region).
 */
export async function cloudEditImage(p: 'openai' | 'gemini', src: CloudEditInput, instruction: string, o: Opts & { mask?: Buffer; aspect?: string; format?: 'png' | 'jpeg' | 'webp' }, fetchImpl: typeof fetch = fetch): Promise<MediaResult> {
  if (!instruction.trim()) throw new Error('Describe the change you want.');
  const ext = (m: string) => (m.split('/')[1] === 'jpeg' ? 'jpg' : m.split('/')[1]);
  if (p === 'openai') {
    const key = need('OPENAI_API_KEY', 'OpenAI');
    const model = /^gpt-image/i.test(o.model) ? o.model : 'gpt-image-1';
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', instruction);
    form.append('n', '1');
    form.append('size', o.aspect ? openaiSize(o.aspect) : 'auto');
    form.append('quality', o.quality ?? 'medium');
    form.append('output_format', o.format ?? 'png');
    form.append('image', new Blob([src.buf], { type: src.mime }), `image.${ext(src.mime)}`);
    if (o.mask) form.append('mask', new Blob([o.mask], { type: 'image/png' }), 'mask.png');
    const j = await jsonOrThrow(await fetchImpl('https://api.openai.com/v1/images/edits', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: o.signal }), 'OpenAI Images');
    const d = j.data?.[0];
    if (d?.b64_json) return { buf: Buffer.from(d.b64_json, 'base64'), ext: o.format === 'jpeg' ? 'jpg' : o.format ?? 'png', engine: `OpenAI ${model} (edit${o.mask ? ', masked' : ''})` };
    throw new Error('OpenAI returned no image');
  }
  if (o.mask) throw new Error('Gemini edits follow your instruction and cannot use a painted mask; use OpenAI or the local engine for masked inpainting.');
  const key = need('GEMINI_API_KEY', 'Gemini');
  const model = /^imagen/i.test(o.model) ? GEMINI_REFERENCE_MODEL : o.model;
  const parts = [{ text: instruction }, { inline_data: { mime_type: src.mime, data: src.buf.toString('base64') } }];
  const j = await jsonOrThrow(await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: 'POST', headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ contents: [{ parts }], generationConfig: geminiImageConfig(o.aspect) }), signal: o.signal }), 'Gemini');
  return geminiImagePart(j, `Google ${model} (edit)`);
}

/** Variations: OpenAI offers /v1/images/variations for dall-e-2 only (square PNG under 4 MB). */
export async function cloudVariation(src: Buffer, o: { signal?: AbortSignal }, fetchImpl: typeof fetch = fetch): Promise<MediaResult> {
  const key = need('OPENAI_API_KEY', 'OpenAI');
  if (src.readUInt32BE(0) !== 0x89504e47) throw new Error('Variations need a PNG picture.');
  if (src.length > 4 * 1024 * 1024) throw new Error('Variations need a PNG under 4 MB.');
  const form = new FormData();
  form.append('model', 'dall-e-2');
  form.append('n', '1');
  form.append('size', '1024x1024');
  form.append('response_format', 'b64_json');
  form.append('image', new Blob([src], { type: 'image/png' }), 'image.png');
  const j = await jsonOrThrow(await fetchImpl('https://api.openai.com/v1/images/variations', { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: o.signal }), 'OpenAI Images');
  const d = j.data?.[0];
  if (d?.b64_json) return { buf: Buffer.from(d.b64_json, 'base64'), ext: 'png', engine: 'OpenAI dall-e-2 (variation)' };
  throw new Error('OpenAI returned no image');
}
