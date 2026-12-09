// "Analyze" for reference pictures: a local vision model (Ollama) lists the visible traits that matter for the chosen
// roles. The picture never leaves the PC: only the local Ollama server is called, never a cloud provider.
import type { Provider } from '../providers/types';

export interface AnalyzeDeps {
  ollama: Pick<Provider, 'available' | 'listModels' | 'chat'>;
  /** Preferred vision model from Settings (e.g. qwen2.5vl:3b). */
  visionModel: string;
}

export const VISION_NAME = /vl|vision|llava|moondream|gemma3|minicpm-v/i;

export async function analyzeReferenceImage(buf: Buffer | null, roles: string[], d: AnalyzeDeps): Promise<{ ok: boolean; text: string; model?: string }> {
  if (!buf) return { ok: false, text: 'That reference picture has expired. Add it again.' };
  if (!(await d.ollama.available())) return { ok: false, text: 'Picture analysis uses the local vision model, and Ollama is not running.' };
  const want = d.visionModel;
  const models = await d.ollama.listModels();
  const model = models.find((x) => x === want || x === want + ':latest') ?? models.find((x) => VISION_NAME.test(x));
  if (!model) return { ok: false, text: `No local vision model is installed (for example: ollama pull ${want}).` };
  const focus = roles.length ? roles.join(', ') : 'general';
  const mime = buf.readUInt32BE(0) === 0x89504e47 ? 'image/png' : buf[0] === 0xff && buf[1] === 0xd8 ? 'image/jpeg' : 'image/webp';
  try {
    const r = await d.ollama.chat({ model, temperature: 0.2, messages: [{ role: 'user', content: `List the visible traits of this picture that matter for these reference roles: ${focus}. Cover only what is visible (face/hair/silhouette, garments/fabric/colour/footwear, accessories, setting/architecture/lighting/colour grading, camera angle/framing/pose) as relevant. Short bullet points, no guesses about identity.`, images: [`data:${mime};base64,${buf.toString('base64')}`] }] });
    return { ok: true, text: r.content.trim().slice(0, 1500), model };
  } catch (e: any) { return { ok: false, text: 'The local vision model failed: ' + String(e?.message ?? e).slice(0, 200) }; }
}
