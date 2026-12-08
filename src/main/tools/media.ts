import { runPS, psq } from '../ps';
import type { ToolDef } from './registry';
import { loadSettings } from '../config';
import { checkInternet } from '../modes';
import { ollama } from '../providers/ollama';
import { generateImage, generateVideo, upscaleImage, restyleImage, listMedia, MediaEnv, MediaRefusal, QualityReport } from '../media';
import { qualityFromText, aspectFromText, describeSize, QUALITY_LABEL } from '../media/quality';
import { paths, ensureDir } from '../paths';
import * as fs from 'fs';
import * as path from 'path';

/** Sammy's established look (assets/character/sammi-character.json) for "draw yourself" requests. */
function sammyLook(): { core: string; style: string; negative: string } {
  const fallback = { core: 'elegant adult woman in her late twenties, long voluminous wavy honey-blonde hair with a centre part, blue-grey eyes, refined makeup, confident subtle smile', style: 'sleek fitted black futuristic outfit with a high neck and subtle gold details', negative: 'child, teen, young-looking, deformed face' };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'assets', 'character', 'sammi-character.json'), 'utf8'));
    return { core: j.promptCore || fallback.core, style: j.promptStyleDefault || fallback.style, negative: j.negative || fallback.negative };
  } catch { return fallback; }
}
const SELF = /\b(yourself|your ?self|picture of you|photo of you|portrait of you|sammy|sammi|sami|s\.a\.m\.m\.i\.?)(?=$|[^\p{L}])|স্যামি|তোমার ছবি|tomar chobi/iu;
const OUTFIT = /\b(dress|outfit|wearing|in a|suit|jacket|gown|top|jeans|bikini|swimsuit|lingerie|costume|uniform|saree|sari)\b/i;

const pickLine = (a: string[]) => a[Math.floor(Math.random() * a.length)];
const ASPECT = { type: 'string', pattern: '^\\d+(\\.\\d+)?:\\d+(\\.\\d+)?$', description: 'Aspect ratio W:H — 1:1, 16:9, 9:16, 4:5, 2:3, 3:2, 21:9 or any custom ratio' };
const ENGINE = { type: 'string', enum: ['auto', 'local', 'cloud'], description: 'auto = follow Settings (local engine if running, else cloud); local = ComfyUI/Automatic1111/FFmpeg; cloud = online API' };
const QUALITY = { type: 'string', enum: ['draft', 'standard', 'high', 'ultra'], description: 'Delivered resolution: draft = fast native size · standard = 1024 · high = 2048 long side · ultra = 4K (3840 long side). Omit to use Settings.' };

/** One honest sentence about the delivered resolution. */
function sizeLine(q: QualityReport): string {
  if (!q.actual) return '';
  const got = describeSize(q.actual.width, q.actual.height);
  const how = q.method === 'ai-upscale' && q.native ? `, AI-upscaled from ${q.native.width}×${q.native.height}` : q.method === 'resampled' && q.native && q.native.width < q.actual.width ? `, Lanczos-enlarged from ${q.native.width}×${q.native.height}` : '';
  return `${got}${how}`;
}

async function env(ctx: Parameters<ToolDef['run']>[1]): Promise<MediaEnv> {
  const s = loadSettings();
  return {
    mode: s.networkMode,
    internet: s.networkMode === 'offline' ? false : await checkInternet(),
    note: ctx.note,
    signal: ctx.signal,
    lang: ctx.lang,
    freeGpu: async () => {
      const names = await ollama.unloadAll().catch(() => [] as string[]);
      if (names.length) ctx.note(`Freed GPU memory for image generation (unloaded ${names.join(', ')}).`);
    },
  };
}

export const mediaTools: ToolDef[] = [
  {
    name: 'generate_image', domain: 'media', tier: 1,
    description: 'Create an image from a text description (text-to-image). Uses the local engine (ComfyUI / Automatic1111 with SD 1.5, SDXL or Flux) offline, or an online provider (OpenAI, Google Imagen, Stability, fal, Replicate, Luma). Saves to outputs/media and shows a preview card. Pass the user\'s description as the prompt, unchanged and in full.',
    parameters: {
      type: 'object', required: ['prompt'],
      properties: {
        prompt: { type: 'string', minLength: 2, description: 'What to draw — the full visual description' },
        negative_prompt: { type: 'string', description: 'Things to avoid (optional; default from Settings)' },
        style: { type: 'string', description: 'Optional style, e.g. "photorealistic", "anime", "watercolor", "cinematic"' },
        aspect: ASPECT,
        quality: QUALITY,
        width: { type: 'integer', minimum: 256, maximum: 7680, description: 'Exact output width in pixels (custom size; use with height)' },
        height: { type: 'integer', minimum: 256, maximum: 7680, description: 'Exact output height in pixels' },
        engine: ENGINE,
        provider: { type: 'string', enum: ['openai', 'gemini', 'stability', 'fal', 'replicate', 'luma'], description: 'Cloud provider override' },
        seed: { type: 'integer', minimum: 0 },
        character: { type: 'string', enum: ['sammy'], description: 'Draw S.A.M.M.I. herself with her established look (use for "draw yourself", "a picture of you")' },
      },
    },
    describe: (a) => `Create image: "${String(a.prompt ?? '').slice(0, 90)}"${a.aspect ? ` (${a.aspect})` : ''}`,
    examples: ['Create an image of a cyberpunk Dhaka street at night', 'Generate a 4K 16:9 wallpaper of a misty mountain lake, photorealistic', 'Make a 9:16 phone wallpaper of neon rain, high res', 'Ekta biral er chobi banao', 'Make a logo for a coffee shop called Bean There'],
    async run(a, ctx) {
      // "in 4K", "phone wallpaper", "16:9" in the request itself count, even when the model forgot the parameter
      const text = `${a.prompt ?? ''} ${ctx.userText ?? ''}`;
      if (!a.quality) a.quality = qualityFromText(text);
      if (!a.aspect && !(a.width && a.height)) a.aspect = aspectFromText(text);
      // "draw yourself" → Sammy's established look (her face/hair stay, outfit and pose follow the request)
      // The small local model sometimes sets character:'sammy' for unrelated subjects ("a female zombie…"),
      // which silently replaced the user's subject. Only honour it when the user's own words point at her.
      const asksSelf = ctx.userText ? SELF.test(ctx.userText) : (a.character === 'sammy' || SELF.test(String(a.prompt ?? '')));
      if (asksSelf) {
        const look = sammyLook();
        const scene = String(a.prompt ?? '').replace(SELF, '').replace(/^\s*(of|a|an)\s+/i, '').trim();
        a.prompt = [look.core, OUTFIT.test(scene) ? '' : look.style, scene].filter(Boolean).join(', ');
        a.negative_prompt = [a.negative_prompt, look.negative].filter(Boolean).join(', ');
        if (a.seed === undefined) a.seed = 280_990; // a fixed seed keeps her face closer between pictures
        if (!a.aspect && !(a.width && a.height)) a.aspect = '2:3';
      }
      let out;
      try { out = await generateImage(a, await env(ctx)); }
      catch (e) { if (e instanceof MediaRefusal) return { ok: false, summary: `Refused by the content-safety rules (${e.reason}). Nothing was generated. Tell the user briefly and offer a tasteful alternative.`, say: e.say }; throw e; }
      const { item, how, quality: q } = out;
      const size = sizeLine(q);
      ctx.media?.(item);
      const bn = ctx.lang === 'bn';
      const sketch = how === 'offline sketch';
      const say = sketch
        ? (bn ? 'এখন কোনো AI ইমেজ ইঞ্জিন পাচ্ছি না, তাই একটা অফলাইন স্কেচ বানিয়ে দিলাম। Settings → Media Studio থেকে লোকাল ইঞ্জিন ইনস্টল করলে আসল ছবি পাবে।' : "No AI engine was reachable, so I sketched an offline concept card for now. Install the local engine in Settings, Media Studio, and I'll paint the real thing.")
        : (bn ? `নাও, তোমার ছবি রেডি — ${q.actual ? `${q.actual.width}×${q.actual.height}, ` : ''}মিডিয়া ফোল্ডারে সেভ করে রেখেছি।` : pickLine([`Done — ${size || 'fresh off the ' + how}. Take a look.`, `Here you go: ${size || 'saved'}, painted with ${item.engine.split(' · ')[0]}.`, `Ready — ${size || 'in your media folder'}. Want it moodier, brighter, or a different angle?`]));
      const short = q.shortfall ? ` NOTE (tell the user plainly): ${q.shortfall}.` : '';
      return { ok: true, summary: `Image created with ${item.engine} via the ${how}. Requested ${q.requested ? `${q.requested.width}×${q.requested.height} (${QUALITY_LABEL[q.quality]})` : 'native size (draft)'}; verified file size ${q.actual ? `${q.actual.width}×${q.actual.height}` : 'unknown'}; method ${q.method}${q.native ? `, painted at ${q.native.width}×${q.native.height}` : ''}. Saved to ${item.path}. Shown in the Media Studio card.${short}`, say: q.shortfall && !sketch ? `${say} Heads-up: ${q.shortfall}.` : say, data: { ...item, quality: q } };
    },
  },
  {
    name: 'upscale_image', domain: 'media', tier: 1,
    description: 'Upscale an existing image (default: the newest generated one) to Standard 1024, High 2048, Ultra 4K or an exact size, with the local AI upscaler (Real-ESRGAN) when available, otherwise Lanczos. Reports the verified output size.',
    parameters: { type: 'object', properties: { file: { type: 'string', description: 'Media file name or full path; omit for the newest image' }, quality: QUALITY, width: { type: 'integer', minimum: 256, maximum: 7680 }, height: { type: 'integer', minimum: 256, maximum: 7680 } } },
    describe: (a) => `Upscale ${a.file ? '"' + a.file + '"' : 'the latest image'} to ${a.width && a.height ? `${a.width}×${a.height}` : QUALITY_LABEL[(a.quality ?? 'ultra') as keyof typeof QUALITY_LABEL]}`,
    examples: ['Upscale that image to 4K', 'Make the last picture 2048 pixels', 'Upscale the fox image'],
    async run(a, ctx) {
      const file = a.file || listMedia(50).find((i) => i.kind === 'image')?.file;
      if (!file) return { ok: false, summary: 'There is no generated image to upscale yet.' };
      const { item, quality: q } = await upscaleImage(file, a, await env(ctx));
      ctx.media?.(item);
      const size = sizeLine(q);
      return { ok: true, summary: `Upscaled ${file} → verified ${q.actual ? `${q.actual.width}×${q.actual.height}` : '?'} (${q.method}). Saved to ${item.path}.${q.shortfall ? ' NOTE: ' + q.shortfall + '.' : ''}`, say: `Done — ${size}.${q.shortfall ? ' Heads-up: ' + q.shortfall + '.' : ''}`, data: { ...item, quality: q } };
    },
  },
  {
    name: 'restyle_image', domain: 'media', tier: 1,
    description: 'Image-to-image on the local engine: re-paint an existing picture (default: the newest one) following a prompt — change the style, lighting, outfit or mood while keeping the composition. strength 0.2 = light touch-up, 0.45 = restyle (default), 0.75 = reimagine.',
    parameters: {
      type: 'object', required: ['prompt'],
      properties: {
        prompt: { type: 'string', minLength: 2, description: 'What the new version should look like' },
        file: { type: 'string', description: 'Media file name or full path; omit for the newest image' },
        strength: { type: 'number', minimum: 0.1, maximum: 0.9, description: 'How much to change (0.1–0.9, default 0.45)' },
        quality: QUALITY,
      },
    },
    describe: (a) => `Restyle ${a.file ? '"' + a.file + '"' : 'the latest image'}: "${String(a.prompt ?? '').slice(0, 70)}"`,
    examples: ['Make that picture look like a watercolor painting', 'Turn the last image into a night scene', 'Restyle the fox image as anime'],
    async run(a, ctx) {
      const file = a.file || listMedia(50).find((i) => i.kind === 'image')?.file;
      if (!file) return { ok: false, summary: 'There is no image to restyle yet — create one first.' };
      let out;
      try { out = await restyleImage(file, a, await env(ctx)); }
      catch (e) { if (e instanceof MediaRefusal) return { ok: false, summary: `Refused by the content-safety rules (${e.reason}).`, say: e.say }; throw e; }
      ctx.media?.(out.item);
      const size = sizeLine(out.quality);
      return { ok: true, summary: `Restyled ${file} → ${out.item.file}, verified ${out.quality.actual ? `${out.quality.actual.width}×${out.quality.actual.height}` : '?'}.`, say: `Re-painted — ${size}. Same bones, new mood.`, data: { ...out.item, quality: out.quality } };
    },
  },
  {
    name: 'generate_video', domain: 'media', tier: 1,
    description: 'Create a short video clip from a text description (text-to-video). Online: Google Veo, fal (LTX/Kling…), Replicate, Luma Ray, Runway. Offline: a ComfyUI video workflow (AnimateDiff / Stable Video Diffusion / Wan / CogVideoX), or an FFmpeg storyboard (stills with camera motion and cross-fades). Saves an MP4 to outputs/media.',
    parameters: {
      type: 'object', required: ['prompt'],
      properties: {
        prompt: { type: 'string', minLength: 2, description: 'What the video shows' },
        negative_prompt: { type: 'string' },
        style: { type: 'string' },
        seconds: { type: 'integer', minimum: 2, maximum: 20, description: 'Length in seconds (default from Settings, 5)' },
        aspect: ASPECT,
        engine: ENGINE,
        provider: { type: 'string', enum: ['gemini', 'fal', 'replicate', 'luma', 'runway'] },
        storyboard: { type: 'boolean', description: 'Force the FFmpeg storyboard/slideshow mode' },
        seed: { type: 'integer', minimum: 0 },
      },
    },
    describe: (a) => `Create ${a.seconds ?? loadSettings().media.videoSeconds}s video: "${String(a.prompt ?? '').slice(0, 90)}"`,
    examples: ['Generate a short video of waves crashing on a beach at sunset', 'Make a 10 second vertical video of a rocket launch', 'Create a storyboard video about a day in Dhaka'],
    async run(a, ctx) {
      let out;
      try { out = await generateVideo(a, await env(ctx)); }
      catch (e) { if (e instanceof MediaRefusal) return { ok: false, summary: `Refused by the content-safety rules (${e.reason}). Nothing was generated.`, say: e.say }; throw e; }
      const { item, how } = out;
      ctx.media?.(item);
      const bn = ctx.lang === 'bn';
      const sb = how === 'storyboard' ? ` This is a storyboard video (${item.engine.replace(/^Storyboard · /, '')} with camera motion and cross-fades); for true AI motion add a cloud video key or a ComfyUI video workflow in Settings → Media.` : '';
      const say = how === 'storyboard'
        ? (bn ? 'তোমার স্টোরিবোর্ড ভিডিও রেডি — ছবিগুলোতে ক্যামেরা মুভমেন্ট দিয়ে বানিয়েছি।' : `Your ${item.seconds ?? ''} second storyboard video is ready — ${item.engine.replace(/^Storyboard · /, '')}, with a slow cinematic drift.`)
        : (bn ? 'ভিডিও রেডি!' : `Your ${item.seconds ?? ''} second video is ready, made with ${item.engine.split(' · ')[0]}. Roll it.`);
      return { ok: true, summary: `Video created with ${item.engine} (${item.seconds ?? '?'} s). Saved to ${item.path}.${sb}`, say, data: item };
    },
  },
  {
    name: 'media_gallery', domain: 'media', tier: 1,
    description: 'List recently generated images/videos, open the newest one, or open the outputs/media folder.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'open_latest', 'open_folder'], default: 'list' }, limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 } } },
    describe: (a) => (a.action === 'open_folder' ? 'Open the media folder' : a.action === 'open_latest' ? 'Open the newest generated media' : 'List generated media'),
    examples: ['Show my generated images', 'Open the media folder', 'Open the last video you made'],
    async run(a, ctx) {
      const items = listMedia(a.limit ?? 10);
      if (a.action === 'open_folder') { await runPS(`Start-Process ${psq(ensureDir(paths.media))}`); return { ok: true, summary: `Opened ${paths.media}` }; }
      if (a.action === 'open_latest') {
        if (!items[0]) return { ok: false, summary: 'Nothing has been generated yet.' };
        await runPS(`Start-Process ${psq(items[0].path)}`); ctx.media?.(items[0]);
        return { ok: true, summary: `Opened ${items[0].file}` };
      }
      if (!items.length) return { ok: true, summary: 'No generated media yet. Ask me to create an image or a video.' };
      return { ok: true, summary: `${items.length} recent item(s) in ${paths.media}:\n` + items.map((i) => `- ${i.kind} ${i.file} — "${i.prompt.slice(0, 70)}" (${i.engine})`).join('\n'), data: items };
    },
  },
];
