export interface ToolCall { id: string; name: string; args: Record<string, unknown> }

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: string[]; // data URLs
  toolCalls?: ToolCall[];
  toolCallId?: string;
  toolName?: string;
  raw?: unknown; // provider-native turn (e.g. Gemini parts incl. thought signatures)
}

export interface FunctionSchema { name: string; description: string; parameters: any }

export interface ChatOptions {
  model: string;
  messages: ChatMessage[];
  tools?: FunctionSchema[];
  onToken?: (t: string) => void;
  signal?: AbortSignal;
  temperature?: number;
}

/** refused: the provider declined (e.g. Anthropic stop_reason "refusal"); content is then a notice, not an answer. */
export interface ChatResult { content: string; toolCalls: ToolCall[]; raw?: unknown; refused?: boolean }

export interface Provider {
  id: 'ollama' | 'gemini' | 'openai' | 'anthropic' | 'llamacpp';
  chat(o: ChatOptions): Promise<ChatResult>;
  listModels(): Promise<string[]>;
  available(): Promise<boolean>;
}

export class ToolsUnsupportedError extends Error {}

export function splitDataUrl(u: string) {
  const m = u.match(/^data:([^;]+);base64,(.*)$/);
  return m ? { mime: m[1], data: m[2] } : { mime: 'image/png', data: u };
}

/** Read an SSE / NDJSON body line by line. */
export async function* readLines(body: ReadableStream<Uint8Array> | null): AsyncGenerator<string> {
  if (!body) return;
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line) yield line; }
  }
  if (buf.trim()) yield buf.trim();
}
