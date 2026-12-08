import { Provider, ChatOptions, ChatResult, readLines, ToolCall } from './types';
import { getKey } from '../config';

const API = 'https://api.openai.com/v1';
const headers = () => ({ Authorization: `Bearer ${getKey('OPENAI_API_KEY')}`, 'Content-Type': 'application/json' });

export const openai: Provider = {
  id: 'openai',
  async available() { return !!getKey('OPENAI_API_KEY'); },

  async listModels() {
    if (!getKey('OPENAI_API_KEY')) return [];
    try {
      const r = await fetch(API + '/models', { headers: headers(), signal: AbortSignal.timeout(6000) });
      const j: any = await r.json();
      return (j.data ?? []).map((m: any) => m.id as string).filter((id: string) => /^(gpt-|o\d|chatgpt)/.test(id) && !/audio|realtime|transcribe|tts|image|search|instruct/.test(id)).sort();
    } catch { return []; }
  },

  async chat(o: ChatOptions): Promise<ChatResult> {
    if (!getKey('OPENAI_API_KEY')) throw new Error('OpenAI API key missing. Add OPENAI_API_KEY in Settings or .env');
    return chatCompletions(API + '/chat/completions', headers(), o, 'OpenAI', { temperature: !/^o\d|gpt-5/.test(o.model) });
  },
};

/** Streamed /chat/completions call shared by OpenAI and OpenAI-compatible local servers (llama.cpp llama-server). */
export async function chatCompletions(url: string, hdrs: Record<string, string>, o: ChatOptions, label: string, opt: { temperature?: boolean; fetchImpl?: typeof fetch; onHttpError?: (status: number, text: string) => void } = {}): Promise<ChatResult> {
  const messages = o.messages.map((m) => {
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    if (m.role === 'assistant' && m.toolCalls?.length) return { role: 'assistant', content: m.content || null, tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) };
    if (m.images?.length) return { role: m.role, content: [{ type: 'text', text: m.content }, ...m.images.map((u) => ({ type: 'image_url', image_url: { url: u, detail: 'high' } }))] };
    return { role: m.role, content: m.content };
  });
  const body: any = { model: o.model, messages, stream: true };
  if (opt.temperature !== false) body.temperature = o.temperature ?? 0.4;
  if (o.tools?.length) body.tools = o.tools.map((t) => ({ type: 'function', function: t }));
  const r = await (opt.fetchImpl ?? fetch)(url, { method: 'POST', headers: hdrs, body: JSON.stringify(body), signal: o.signal });
  if (!r.ok) { const t = (await r.text()).slice(0, 300); opt.onHttpError?.(r.status, t); throw new Error(`${label} error ${r.status}: ${t}`); }
  let content = '';
  const acc: Record<number, { id: string; name: string; args: string }> = {};
  for await (const line of readLines(r.body)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') break;
    let j: any; try { j = JSON.parse(data); } catch { continue; }
    const d = j.choices?.[0]?.delta;
    if (!d) continue;
    if (d.content) { content += d.content; o.onToken?.(d.content); }
    for (const tc of d.tool_calls ?? []) {
      const a = (acc[tc.index ?? 0] ??= { id: '', name: '', args: '' });
      if (tc.id) a.id = tc.id;
      if (tc.function?.name) a.name += tc.function.name;
      if (tc.function?.arguments) a.args += tc.function.arguments;
    }
  }
  const toolCalls: ToolCall[] = Object.values(acc).map((a, i) => { let args = {}; try { args = JSON.parse(a.args || '{}'); } catch { /* bad json */ } return { id: a.id || `call_${i}`, name: a.name, args }; });
  return { content, toolCalls };
}

export async function openaiTranscribe(wav: Buffer, lang?: string): Promise<{ text: string; language?: string }> {
  const fd = new FormData();
  fd.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'speech.wav');
  fd.append('model', 'gpt-4o-mini-transcribe');
  if (lang) fd.append('language', lang);
  const r = await fetch(API + '/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${getKey('OPENAI_API_KEY')}` }, body: fd });
  if (!r.ok) throw new Error(`OpenAI STT ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j: any = await r.json();
  return { text: j.text ?? '' };
}

export async function openaiSpeak(text: string, voice = 'nova'): Promise<Buffer> {
  const r = await fetch(API + '/audio/speech', { method: 'POST', headers: headers(), body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: voice || 'nova', input: text, response_format: 'mp3', instructions: 'Speak naturally, warm and concise, like a capable personal assistant.' }) });
  if (!r.ok) throw new Error(`OpenAI TTS ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}
