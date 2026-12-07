import { runPS, psq } from '../ps';
import type { ToolDef } from './registry';
import { loadSettings } from '../config';
import { checkInternet } from '../modes';
import { ollama } from '../providers/ollama';
import { generateImage, generateVideo, listMedia, MediaEnv, MediaRefusal } from '../media';
import { paths, ensureDir } from '../paths';

const pickLine = (a: string[]) => a[Math.floor(Math.random() * a.length)];
const ASPECT = { type: 'string', enum: ['1:1', '16:9', '9:16', '4:3', '3:4'], description: 'Aspect ratio' };
const ENGINE = { type: 'string', enum: ['auto', 'local', 'cloud'], description: 'auto = follow Settings (local engine if running, else cloud); local = ComfyUI/Automatic1111/FFmpeg; cloud = online API' };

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
        engine: ENGINE,
        provider: { type: 'string', enum: ['openai', 'gemini', 'stability', 'fal', 'replicate', 'luma'], description: 'Cloud provider override' },
        seed: { type: 'integer', minimum: 0 },
      },
    },
    describe: (a) => `Create image: "${String(a.prompt ?? '').slice(0, 90)}"${a.aspect ? ` (${a.aspect})` : ''}`,
    examples: ['Create an image of a cyberpunk Dhaka street at night', 'Generate a 16:9 wallpaper of a misty mountain lake, photorealistic', 'Ekta biral er chobi banao', 'Make a logo for a coffee shop called Bean There'],
    async run(a, ctx) {
      let out;
      try { out = await generateImage(a, await env(ctx)); }
      catch (e) { if (e instanceof MediaRefusal) return { ok: false, summary: `Refused by the content-safety rules (${e.reason}). Nothing was generated. Tell the user briefly and offer a tasteful alternative.`, say: e.say }; throw e; }
      const { item, how } = out;
      ctx.media?.(item);
      const bn = ctx.lang === 'bn';
      const sketch = how === 'offline sketch';
      const say = sketch
        ? (bn ? 'এখন কোনো AI ইমেজ ইঞ্জিন পাচ্ছি না, তাই একটা অফলাইন স্কেচ বানিয়ে দিলাম। Settings → Media Studio থেকে লোকাল ইঞ্জিন ইনস্টল করলে আসল ছবি পাবে।' : "No AI engine was reachable, so I sketched an offline concept card for now. Install the local engine in Settings, Media Studio, and I'll paint the real thing.")
        : (bn ? 'নাও, তোমার ছবি রেডি — মিডিয়া ফোল্ডারে সেভ করে রেখেছি।' : pickLine([`Done — fresh off the ${how}. Take a look.`, `Here you go. Painted with ${item.engine.split(' · ')[0]}, and saved to your media folder.`, `Ready. Tell me if you want it moodier, brighter, or a different angle.`]));
      return { ok: true, summary: `Image created with ${item.engine} (${item.width}×${item.height}, ${how}). Saved to ${item.path}. It is shown in the Media Studio card in the activity log.`, say, data: item };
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
