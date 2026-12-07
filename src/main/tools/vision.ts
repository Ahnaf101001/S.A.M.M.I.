import type { ToolDef } from './registry';

export const visionTools: ToolDef[] = [
  {
    name: 'screen_vision', domain: 'vision', description: 'Capture the active window or a monitor and analyse it with the vision model: diagnose on-screen errors, read documents/code, describe UI, guide tasks.',
    parameters: { type: 'object', properties: { question: { type: 'string', description: 'What to look for / answer about the screen' }, target: { type: 'string', enum: ['active', 'monitor'], default: 'active' }, monitor: { type: 'integer', minimum: 0, default: 0 } }, required: ['question'] },
    tier: 1, describe: (a: any) => `Look at the ${a.target === 'monitor' ? 'monitor ' + a.monitor : 'active window'}`,
    examples: ["What's this error on my screen?", 'Read the code on my screen and find the bug', 'screen e ki dekhacche bolo'],
    run: async (a: any, ctx) => {
      if (!ctx.captureScreen) return { ok: false, summary: 'Screen capture is only available while the HUD is running.' };
      if (!ctx.llm) return { ok: false, summary: 'No vision-capable model is configured.' };
      ctx.note('📸 Capturing screen…');
      const img = await ctx.captureScreen(a.target, a.monitor);
      const answer = await ctx.llm(`You are looking at a screenshot of the user's ${a.target === 'monitor' ? 'monitor' : 'active window'}. ${a.question}\nBe specific: quote exact error text, file names, line numbers, and give concrete next steps.`, [img]);
      return { ok: true, summary: answer };
    },
  },
  {
    name: 'camera_vision', domain: 'vision', description: 'Take a webcam frame and analyse it with the vision model (identify objects, read a held-up document, describe the scene).',
    parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    tier: 1, describe: () => 'Look through the camera',
    examples: ['What am I holding?', 'Read this page I am showing to the camera', 'camera diye dekho eta ki'],
    run: async (a: any, ctx) => {
      if (!ctx.captureCamera) return { ok: false, summary: 'Camera capture is only available while the HUD is running.' };
      if (!ctx.llm) return { ok: false, summary: 'No vision-capable model is configured.' };
      ctx.note('📷 Capturing camera frame…');
      const img = await ctx.captureCamera();
      return { ok: true, summary: await ctx.llm(`This is a live webcam frame. ${a.question}`, [img]) };
    },
  },
  {
    name: 'get_datetime', domain: 'productivity', description: 'Current local date, time, weekday and timezone.',
    parameters: { type: 'object', properties: {} }, tier: 1, describe: () => 'Read the clock', examples: ['What time is it?', 'koyta baje?', 'আজ কী বার?'],
    run: async () => {
      const d = new Date();
      return { ok: true, summary: `${d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}, ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} (${Intl.DateTimeFormat().resolvedOptions().timeZone}).` };
    },
  },
];
