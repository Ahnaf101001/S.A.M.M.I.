import { Provider, ChatOptions, ChatResult, readLines, splitDataUrl, ToolCall } from './types';
import { getKey } from '../config';

const API = 'https://generativelanguage.googleapis.com/v1beta';
const hdr = () => ({ 'x-goog-api-key': getKey('GEMINI_API_KEY'), 'Content-Type': 'application/json' });

/** Convert JSON-schema to Gemini's OpenAPI subset. */
export function toGeminiSchema(s: any): any {
  if (!s || typeof s !== 'object') return s;
  const out: any = {};
  for (const [k, v] of Object.entries(s)) {
    if (['default', 'additionalProperties', '$schema', 'minItems', 'maxItems'].includes(k)) continue;
    if (k === 'properties') out.properties = Object.fromEntries(Object.entries(v as any).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
    else if (k === 'items') out.items = toGeminiSchema(v);
    else out[k] = v;
  }
  if (out.type === 'object' && out.properties && !Object.keys(out.properties).length) delete out.properties;
  return out;
}

/** v4.7: every model the key can use, with its supported methods (the live source for the model registry). */
/** Free check that a model answers on this key (countTokens is not billed). 404 → retired; `suggested` = Google's replacement. */
export async function probeGeminiModel(model: string): Promise<{ ok: boolean; status: number; suggested?: string }> {
  if (!getKey('GEMINI_API_KEY')) return { ok: false, status: 0 };
  try {
    const r = await fetch(`${API}/models/${encodeURIComponent(model)}:countTokens`, { method: 'POST', headers: hdr(), body: JSON.stringify({ contents: [{ parts: [{ text: 'hi' }] }] }), signal: AbortSignal.timeout(8000) });
    if (r.ok) return { ok: true, status: r.status };
    const t = await r.text();
    return { ok: false, status: r.status, suggested: /use (?:models\/)?([a-z0-9][a-z0-9.\-]+[a-z0-9])\b/i.exec(t)?.[1] };
  } catch { return { ok: false, status: 0 }; }
}

export async function listGeminiModels(): Promise<{ name: string; methods: string[]; displayName?: string }[]> {
  if (!getKey('GEMINI_API_KEY')) return [];
  try {
    const out: { name: string; methods: string[]; displayName?: string }[] = [];
    let page = '';
    for (let i = 0; i < 5; i++) {
      const r = await fetch(API + '/models?pageSize=200' + (page ? '&pageToken=' + encodeURIComponent(page) : ''), { headers: hdr(), signal: AbortSignal.timeout(8000) });
      if (!r.ok) break;
      const j: any = await r.json();
      for (const m of j.models ?? []) out.push({ name: String(m.name).replace(/^models\//, ''), methods: m.supportedGenerationMethods ?? [], displayName: m.displayName });
      page = j.nextPageToken ?? '';
      if (!page) break;
    }
    return out;
  } catch { return []; }
}

export const gemini: Provider = {
  id: 'gemini',
  async available() { return !!getKey('GEMINI_API_KEY'); },

  async listModels() {
    return (await listGeminiModels()).filter((m) => m.methods.includes('generateContent') && /gemini/.test(m.name) && !/embedding|tts|image|aqa/.test(m.name)).map((m) => m.name);
  },

  async chat(o: ChatOptions): Promise<ChatResult> {
    if (!getKey('GEMINI_API_KEY')) throw new Error('Gemini API key missing. Add GEMINI_API_KEY in Settings or .env');
    const system = o.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents: any[] = [];
    for (const m of o.messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        const part = { functionResponse: { name: m.toolName, response: { result: m.content } } };
        const last = contents[contents.length - 1];
        if (last?.role === 'user' && last.parts.every((p: any) => p.functionResponse)) last.parts.push(part); else contents.push({ role: 'user', parts: [part] });
        continue;
      }
      if (m.role === 'assistant') {
        if (Array.isArray(m.raw)) { contents.push({ role: 'model', parts: m.raw }); continue; }
        const parts: any[] = [];
        if (m.content) parts.push({ text: m.content });
        for (const c of m.toolCalls ?? []) parts.push({ functionCall: { name: c.name, args: c.args } });
        contents.push({ role: 'model', parts: parts.length ? parts : [{ text: '' }] });
        continue;
      }
      const parts: any[] = [{ text: m.content }];
      for (const u of m.images ?? []) { const d = splitDataUrl(u); parts.push({ inlineData: { mimeType: d.mime, data: d.data } }); }
      contents.push({ role: 'user', parts });
    }
    const body: any = { contents, generationConfig: { temperature: o.temperature ?? 0.4 } };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (o.tools?.length) body.tools = [{ functionDeclarations: o.tools.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.parameters) })) }];
    const r = await fetch(`${API}/models/${o.model}:streamGenerateContent?alt=sse`, { method: 'POST', headers: hdr(), body: JSON.stringify(body), signal: o.signal });
    if (!r.ok) throw new Error(`Gemini error ${r.status}: ${(await r.text()).slice(0, 300)}`);
    let content = '';
    const toolCalls: ToolCall[] = [];
    const rawParts: any[] = [];
    for await (const line of readLines(r.body)) {
      if (!line.startsWith('data:')) continue;
      let j: any; try { j = JSON.parse(line.slice(5)); } catch { continue; }
      for (const p of j.candidates?.[0]?.content?.parts ?? []) {
        rawParts.push(p);
        if (p.thought) continue;
        if (p.text) { content += p.text; o.onToken?.(p.text); }
        if (p.functionCall) toolCalls.push({ id: 'g_' + toolCalls.length, name: p.functionCall.name, args: p.functionCall.args ?? {} });
      }
    }
    return { content, toolCalls, raw: rawParts };
  },
};

export async function geminiTranscribe(wav: Buffer, model: string): Promise<{ text: string }> {
  const body = { contents: [{ role: 'user', parts: [{ text: 'Transcribe this speech exactly. If it is Bangla, write it in Bangla script; if it is Banglish or English, write it in Latin letters. Output only the transcript.' }, { inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }] }] };
  const r = await fetch(`${API}/models/${model}:generateContent`, { method: 'POST', headers: hdr(), body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`Gemini STT ${r.status}`);
  const j: any = await r.json();
  return { text: (j.candidates?.[0]?.content?.parts ?? []).map((p: any) => p.text ?? '').join('').trim() };
}
