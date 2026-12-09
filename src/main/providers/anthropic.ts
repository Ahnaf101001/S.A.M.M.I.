// Anthropic Claude chat provider (official @anthropic-ai/sdk): text, vision (base64 images), tool calls, streaming.
// Claude models do not generate images — this provider is never offered as an image engine.
import Anthropic from '@anthropic-ai/sdk';
import { Provider, ChatOptions, ChatResult, ChatMessage, ToolCall, splitDataUrl } from './types';
import { getKey } from '../config';

export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-5';
/** Shown when the live /v1/models list cannot be fetched (exact IDs, no date suffixes). */
export const ANTHROPIC_KNOWN_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];

/** Models that accept output_config.effort. Older ones (e.g. Haiku 4.5) reject it. */
export function supportsEffort(model: string) { return /^claude-(opus-(4-[5-9]|5)|sonnet-(4-6|5)|haiku-5|fable|mythos)/.test(model); }
/**
 * Models for which Anthropic documents the server-side refusal fallback in its "default" form
 * (claude-opus-5-5, claude-opus-5, claude-sonnet-5-5, claude-fable-5-1, claude-fable-5-2). The fallback is another
 * Anthropic model under the same usage policies, chosen by Anthropic per refusal category; it can refuse too, and a
 * final stop_reason "refusal" is shown to the user as a refusal. Nothing on S.A.M.M.I.'s side retries a refusal.
 */
export function supportsFallbacks(model: string) { return /^claude-(opus-5(-5)?|sonnet-5-5|fable-5-[12])$/.test(model); }

const IMG_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** Translate the app's provider-neutral history into Messages API turns. */
export function toAnthropicMessages(messages: ChatMessage[]): { system: string; messages: Anthropic.Beta.BetaMessageParam[] } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const block: Anthropic.Beta.BetaToolResultBlockParam = { type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content, ...(m.content.startsWith('ERROR:') ? { is_error: true } : {}) };
      // All results for one assistant turn go back in ONE user message.
      const last = out[out.length - 1];
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.every((b: any) => b.type === 'tool_result')) (last.content as any[]).push(block);
      else out.push({ role: 'user', content: [block] });
      continue;
    }
    if (m.role === 'assistant') {
      // Replay the previous Claude turn unchanged (keeps thinking blocks valid); ignore other providers' raw turns.
      const native = (m.raw as any)?.anthropic;
      if (Array.isArray(native)) { out.push({ role: 'assistant', content: native }); continue; }
      const content: Anthropic.Beta.BetaContentBlockParam[] = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const c of m.toolCalls ?? []) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.args });
      out.push({ role: 'assistant', content: content.length ? content : [{ type: 'text', text: '…' }] });
      continue;
    }
    const content: Anthropic.Beta.BetaContentBlockParam[] = [];
    for (const u of m.images ?? []) {
      const d = splitDataUrl(u);
      if (!IMG_MIME.has(d.mime)) continue;
      content.push({ type: 'image', source: { type: 'base64', media_type: d.mime as 'image/png', data: d.data } });
    }
    content.push({ type: 'text', text: m.content || '…' });
    out.push({ role: 'user', content });
  }
  return { system, messages: out };
}

/** Human-readable error for the HUD — never includes the key. */
export function describeAnthropicError(e: unknown): Error {
  if (e instanceof Anthropic.AuthenticationError) return new Error('Anthropic rejected the API key (401). Check ANTHROPIC_API_KEY in Settings.');
  if (e instanceof Anthropic.PermissionDeniedError) return new Error('Anthropic: this key has no access to that model (403).');
  if (e instanceof Anthropic.NotFoundError) return new Error('Anthropic: model not found (404). Pick another Claude model in Settings.');
  if (e instanceof Anthropic.RateLimitError) return new Error('Anthropic rate limit reached (429). Wait a moment and try again.');
  if (e instanceof Anthropic.BadRequestError) return new Error(`Anthropic rejected the request (400): ${e.message.slice(0, 240)}`);
  if (e instanceof Anthropic.APIConnectionError) return new Error('Could not reach the Anthropic API (network).');
  if (e instanceof Anthropic.APIError) return new Error(`Anthropic error ${e.status ?? ''}: ${e.message.slice(0, 240)}`);
  return e instanceof Error ? e : new Error(String(e));
}

export interface AnthropicProviderOptions { apiKey?: () => string; fetch?: typeof fetch; maxRetries?: number }

export function createAnthropicProvider(opt: AnthropicProviderOptions = {}): Provider {
  const key = opt.apiKey ?? (() => getKey('ANTHROPIC_API_KEY'));
  const client = () => new Anthropic({ apiKey: key(), maxRetries: opt.maxRetries ?? 2, ...(opt.fetch ? { fetch: opt.fetch as any } : {}) });
  return {
    id: 'anthropic',
    async available() { return !!key(); },

    async listModels() {
      if (!key()) return [];
      try {
        const ids: string[] = [];
        for await (const m of client().models.list({ limit: 100 }, { timeout: 6000 })) ids.push(m.id);
        return ids.length ? ids : ANTHROPIC_KNOWN_MODELS;
      } catch { return ANTHROPIC_KNOWN_MODELS; }
    },

    async chat(o: ChatOptions): Promise<ChatResult> {
      if (!key()) throw new Error('Anthropic API key missing. Add ANTHROPIC_API_KEY in Settings.');
      const model = o.model || ANTHROPIC_DEFAULT_MODEL;
      const { system, messages } = toAnthropicMessages(o.messages);
      const body: Anthropic.Beta.MessageCreateParamsStreaming = { model, max_tokens: 64000, messages, stream: true } as any;
      if (system) body.system = system;
      if (supportsEffort(model)) body.output_config = { effort: 'medium' };
      if (o.tools?.length) {
        body.tools = o.tools.map((t) => ({
          name: t.name, description: t.description,
          input_schema: { type: 'object', ...(t.parameters ?? {}) },
          eager_input_streaming: true,
        })) as any;
      }
      if (supportsFallbacks(model)) { body.betas = ['server-side-fallback-2026-07-01']; body.fallbacks = 'default'; }
      const { stream: _s, ...params } = body as any;
      let final: Anthropic.Beta.BetaMessage;
      try {
        const stream = client().beta.messages.stream(params, { signal: o.signal });
        stream.on('text', (t) => o.onToken?.(t));
        final = await stream.finalMessage();
      } catch (e) {
        if (o.signal?.aborted) throw e;
        throw describeAnthropicError(e);
      }
      const text = final.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('');
      if (final.stop_reason === 'refusal') {
        // Branch on stop_reason only. A mid-stream refusal can leave partial text: it is discarded, never shown as an
        // answer, and no tool call from that turn is run. Not retried here (the server-side fallback, if any, already ran).
        const why = (final as any).stop_details?.category ? ` (${(final as any).stop_details.category})` : '';
        return { content: `Claude declined this request${why}.`, toolCalls: [], refused: true };
      }
      const uses = final.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
      // A tool input cut off by max_tokens may still parse — never run it.
      if (final.stop_reason === 'max_tokens' && uses.length) throw new Error('Claude ran out of output space while writing a tool call; try a shorter request.');
      const toolCalls: ToolCall[] = [];
      for (const u of uses) {
        const args = u.input;
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error(`Claude sent invalid arguments for ${u.name}.`);
        toolCalls.push({ id: u.id, name: u.name, args: args as Record<string, unknown> });
      }
      return { content: text, toolCalls, raw: { anthropic: final.content } };
    },
  };
}

export const anthropic = createAnthropicProvider();
