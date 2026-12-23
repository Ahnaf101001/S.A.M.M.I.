import * as fs from 'fs';
import * as path from 'path';
import type { CoreState, HudEvent, Lang, LogEntry, MediaItem, ProviderId } from '../shared/types';
import { isLocalProvider } from '../shared/types';
import type { ToolRegistry, ToolContext, ToolResult, ToolDef } from './tools/registry';
import { resolveProvider, classifyIntent, toolAllowed, Availability, Intent } from './modes';
import { ApprovalGate } from './approval';
import { routeIntent } from './router';
import { PERSONA, nameBanter, polish, isCloser, userBlock, addressTerms } from './persona';
import { detectLang, parseConfirmation } from './lang';
import { loadSettings, getKey } from './config';
import { getProvider, ollama, llamacpp, ChatMessage, ToolsUnsupportedError, ToolCall } from './providers';
import { classifyThrown, providerHealth, type ClassifiedError } from './providerHealth';
import { paths, ensureDir } from './paths';
import { listNotes, vaultRoot } from './vault';
import { argsTouchExcluded, EXCLUSION_REFUSAL } from './exclusion';
import { createLogger, isLoggerQuiet } from './logger';
import { isSelfHelpQuestion } from './knowledge';

const log = createLogger('agent');

export interface AgentDeps {
  registry: ToolRegistry;
  gate: ApprovalGate;
  emit: (ev: HudEvent) => void;
  captureScreen?: ToolContext['captureScreen'];
  captureCamera?: ToolContext['captureCamera'];
  latestScreen?: () => Promise<string | null>;
  latestCamera?: () => string | null;
  /** Live availability of Ollama / cloud keys / internet (for Offline · Hybrid · Online routing). */
  availability?: () => Availability;
  /** v4.7: a cloud/local provider call failed with a classified reason (quota, retired model, auth …). */
  onProviderError?: (provider: ProviderId, c: ClassifiedError, model: string) => void;
}

/** v4.7: parameter count from a model name ("qwen2.5:3b", "qwen2.5-3b", "llama3.2:1b") — small local models get a focused prompt. */
export function modelSizeB(name: string): number | null {
  const m = /(?:^|[:\-_ /])(\d+(?:\.\d+)?)b(?:$|[\-_:. ])/i.exec(name || '');
  return m ? parseFloat(m[1]) : null;
}
/** SAMMI_SMALL_PROMPT=0 turns the focused small-model prompt off (before/after measurement only). */
const SMALL_PROMPT = () => process.env.SAMMI_SMALL_PROMPT !== '0';
export const isSmallModel = (name: string) => { const b = modelSizeB(name); return b !== null && b <= 4; };

/** Tools always offered to the local model, plus the best keyword matches (keeps small models accurate and prompts short). */
const CORE_TOOLS = ['web_search', 'system_telemetry', 'vault_search', 'open_app', 'get_datetime', 'generate_image'];
const STOP = new Set(['the', 'and', 'for', 'you', 'your', 'can', 'what', 'how', 'please', 'with', 'this', 'that', 'are', 'is', 'my', 'me', 'a', 'an', 'of', 'to', 'in', 'on', 'it', 'do', 'i']);

export function selectTools(text: string, tools: ToolDef[], max = 14): ToolDef[] {
  if (tools.length <= max) return tools;
  // \p{M} + ZWJ: Bangla vowel signs, virama and the র‍্য conjunct are combining marks — without them "র‍্যাম" splits apart
  const words = text.toLowerCase().match(/[\p{L}\p{N}\p{M}\u200d]{3,}/gu)?.filter((w) => !STOP.has(w)).map((w) => w.replace(/(ing|es|s)$/, '')) ?? [];
  const scored = tools.map((t) => {
    const hay = `${t.name.replace(/_/g, ' ')} ${t.description} ${t.examples.join(' ')}`.toLowerCase();
    let score = 0;
    for (const w of words) if (w.length >= 3 && hay.includes(w)) score += t.name.includes(w) ? 3 : 1;
    return { t, score };
  });
  // questions about S.A.M.M.I. herself always get her manual (sammi_help), even inside a small model's tool budget
  const core = scored.filter((x) => CORE_TOOLS.includes(x.t.name) || (x.t.name === 'sammi_help' && isSelfHelpQuestion(text))).map((x) => x.t);
  const coreNames = new Set(core.map((t) => t.name));
  const rest = scored.filter((x) => !coreNames.has(x.t.name) && x.score > 0).sort((a, b) => b.score - a.score).slice(0, Math.max(0, max - core.length)).map((x) => x.t);
  return [...rest, ...core];
}

const uid = () => Math.random().toString(36).slice(2, 10);

/**
 * Canonical self-description, shared by every prompt so no model (local or cloud) hallucinates its name, maker or features.
 * Keep in step with ollama/Modelfile and the Guide.
 */
export const IDENTITY = `Your name is S.A.M.M.I., which stands for "Sophisticated Adaptive Multimodal Machine Intelligence". You are a local-first multimodal AI voice and desktop assistant built for Windows, created by Ahnaf Khan Sadaf.
If asked what S.A.M.M.I. stands for, give exactly that full name — never invent another expansion, creator or feature.
ABOUT YOU: network modes Offline (local models only, no internet tools), Hybrid (local first, cloud when it helps) and Online (cloud first); English, Bangla and Banglish voice with push-to-talk (Alt+Space) or the wake word "Hey Sammi"; tools for PC control and diagnostics, live web research with citations, a Markdown memory vault, screen and camera vision, reminders, and image and video creation; a two-tier approval gate for risky actions; an Android companion app.`;

/** Strip markdown/URLs so TTS reads naturally. */
export function speakable(s: string) {
  return s.replace(/```[\s\S]*?```/g, ' (code shown in the log) ').replace(/`([^`]+)`/g, '$1').replace(/\[(\d+)\]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '').replace(/[*_#>|]+/g, '').replace(/^\s*[-•]\s+/gm, '').replace(/\s+/g, ' ').trim();
}

/** Parse prompt-mode tool calls: {"tool":"name","args":{...}} anywhere in the text. */
export function parseToolJson(text: string): ToolCall | null {
  const i = text.indexOf('{"tool"');
  const j = i >= 0 ? i : text.search(/\{\s*"tool"\s*:/);
  if (j < 0) return null;
  let depth = 0;
  for (let k = j; k < text.length; k++) {
    if (text[k] === '{') depth++;
    else if (text[k] === '}' && --depth === 0) {
      try { const o = JSON.parse(text.slice(j, k + 1)); if (typeof o.tool === 'string') return { id: 'p_' + uid(), name: o.tool, args: o.args ?? o.arguments ?? {} }; } catch { return null; }
    }
  }
  return null;
}

const ACK_BN: Record<string, string> = {
  open_app: 'ঠিক আছে, খুলে দিলাম।', close_app: 'বন্ধ করে দিলাম।', set_volume: 'ভলিউম ঠিক করে দিলাম।', set_brightness: 'ব্রাইটনেস ঠিক করে দিলাম।',
  create_reminder: 'রিমাইন্ডার সেট করা হয়েছে।', remember_preference: 'ঠিক আছে, মনে রাখলাম।', toggle_system_setting: 'সেটিং পরিবর্তন করা হয়েছে।', window_control: 'হয়ে গেছে।',
};

export class Agent {
  state: CoreState = 'idle';
  private history: ChatMessage[] = [];
  private abort: AbortController | null = null;
  private noToolModels = new Set<string>();
  private speakingPending = false;
  /** Provider chosen for the request in flight (Offline · Hybrid · Online policy). */
  private active: ProviderId = 'ollama';
  lastRoute = '';
  /** Language of the request in flight (tools phrase their replies in it). */
  private curLang: Lang = 'en';
  private curText = '';

  constructor(private d: AgentDeps) {
    d.gate.on('request', (req) => {
      this.setState('approval');
      this.d.emit({ type: 'approval', payload: req });
      this.say(`Approval needed. ${req.summary}. Say yes to approve, or no to cancel.`, 'en', true);
      this.logEntry({ kind: 'approval', text: req.summary, tool: req.tool, status: 'pending' }, req.id);
    });
    d.gate.on('resolved', ({ id, approved, reason }) => {
      this.d.emit({ type: 'approval-clear', payload: { id } });
      this.d.emit({ type: 'log-update', payload: { id, status: approved ? 'approved' : 'denied', text: undefined, note: reason !== 'user' ? reason : undefined } });
    });
  }

  // ------------------------------------------------------------------ HUD helpers
  setState(s: CoreState) { if (this.state !== s) { this.state = s; this.d.emit({ type: 'state', payload: s }); } }

  logEntry(e: Omit<LogEntry, 'id' | 'ts'>, id = uid()): string {
    this.d.emit({ type: 'log', payload: { id, ts: Date.now(), ...e } });
    return id;
  }
  updateLog(id: string, patch: Partial<LogEntry>) { this.d.emit({ type: 'log-update', payload: { id, ...patch } }); }

  say(text: string, lang: Lang, interruptible = true) {
    if (isCloser(text)) return; // never speak a call-centre closer
    const t = speakable(polish(text));
    if (!t) return;
    this.speakingPending = true;
    this.d.emit({ type: 'speak', payload: { text: t, lang, interruptible } });
    if (this.state !== 'approval') this.setState('speaking');
  }

  speakingDone() {
    this.speakingPending = false;
    if (this.state === 'speaking') this.setState('idle');
  }

  /** Barge-in / stop: abort generation, deny pending approvals, stop speech. */
  cancel(reason = 'cancelled') {
    this.abort?.abort(reason);
    this.abort = null;
    this.d.gate.denyAll();
    this.d.emit({ type: 'stop-speaking', payload: null });
    this.speakingPending = false;
    this.setState('idle');
  }

  // ------------------------------------------------------------------ main entry
  async handle(text: string, source: 'typed' | 'voice' = 'typed'): Promise<void> {
    text = text.trim();
    if (!text) return;
    const lang = loadSettings().language === 'auto' ? detectLang(text) : (loadSettings().language as Lang);

    // Voice/text confirmation for a pending Tier-2 action
    if (this.d.gate.hasPending()) {
      const c = parseConfirmation(text);
      if (c) {
        this.logEntry({ kind: 'user', text, lang });
        this.d.gate.resolveLatest(c === 'yes');
        return;
      }
    }
    if (/^(stop|cancel|never ?mind|shut up|chup koro|থামো|বাদ দাও)[.!]?$/i.test(text)) { this.logEntry({ kind: 'user', text, lang }); this.cancel(); return; }

    this.abort?.abort('superseded');
    const ac = new AbortController();
    this.abort = ac;
    this.d.emit({ type: 'stop-speaking', payload: null });
    this.logEntry({ kind: 'user', text: (source === 'voice' ? '🎙 ' : '') + text, lang });
    this.curLang = lang;
    this.curText = text;
    this.setState('thinking');
    const t0 = Date.now();

    try {
      // Pure name banter ("You're Sammy", "Hey Sammi!", "Who are you?") — answer instantly, in character.
      const banter = nameBanter(text, lang, addressTerms(loadSettings().userName, loadSettings().addressAs));
      if (banter) { this.reply(banter, lang, t0, text); return; }
      const route = routeIntent(text);
      if (route) {
        log.info(`fast-path → ${route.tool}`, route.args);
        const res = await this.executeTool(route.tool, route.args, ac.signal);
        if (ac.signal.aborted) return;
        if (route.respond === 'direct' || !(await this.llmAvailable(text))) {
          const reply = lang === 'bn' && res.ok && ACK_BN[route.tool] ? ACK_BN[route.tool]
            : res.say ?? (res.ok ? res.summary : `That didn't work — ${res.summary.replace(/^\w+ failed:\s*/, '').replace(/\.$/, '')}.`);
          this.reply(reply, lang, t0, text);
        } else {
          await this.answerWithContext(text, lang, route.tool, res, ac, t0);
        }
      } else {
        await this.runLLM(text, lang, ac, t0);
      }
    } catch (e: any) {
      if (ac.signal.aborted) return;
      log.error('handle failed', e);
      // v4.7: provider failures (no credits, retired model, bad key, rate limit) become a plain explanation — no retry loop
      const c = classifyThrown(this.active, e, this.model());
      if (c.kind !== 'unknown') { providerHealth.fail(this.active, c); this.d.onProviderError?.(this.active, c, this.model()); }
      const msg = c.kind !== 'unknown' ? c.message : (e?.message ?? String(e));
      this.logEntry({ kind: 'error', text: msg });
      this.say(lang === 'bn' ? 'দুঃখিত, একটি সমস্যা হয়েছে।' : c.kind !== 'unknown' ? msg.replace(/\s*\(https?:[^)]+\)/g, '') : 'Sorry, something went wrong: ' + String(e?.message ?? e).slice(0, 140), lang);
    } finally {
      if (this.abort === ac) this.abort = null;
      if (!this.speakingPending && this.state !== 'approval') this.setState('idle');
      this.persistConversation(text);
    }
  }

  /** Commit a completed user/assistant exchange to short-term history. */
  private commit(user: string, assistant: string) {
    this.history.push({ role: 'user', content: user }, { role: 'assistant', content: assistant });
    if (this.history.length > 24) this.history.splice(0, this.history.length - 24);
  }

  private reply(text: string, lang: Lang, t0: number, user?: string) {
    if (user) this.commit(user, text);
    this.logEntry({ kind: 'assistant', text, lang, durationMs: Date.now() - t0 });
    this.say(text, lang);
  }

  // ------------------------------------------------------------------ tool execution with safety gate
  async executeTool(name: string, rawArgs: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const tool = this.d.registry.get(name);
    if (!tool) return { ok: false, summary: `Unknown tool ${name}` };
    const allowed = toolAllowed(tool.domain, loadSettings().networkMode, this.avail().internet);
    if (!allowed.ok) { this.logEntry({ kind: 'tool', tool: name, text: `${name} skipped — ${allowed.reason}`, status: 'error' }); return { ok: false, summary: allowed.reason!, say: allowed.reason }; }
    const args = { ...(rawArgs ?? {}) };
    const hit = argsTouchExcluded(args);
    if (hit) {
      log.warn(`tool ${name} refused: arguments name ${hit} (privacy exclusion)`);
      this.logEntry({ kind: 'tool', tool: name, text: `${name} refused: excluded folder`, status: 'error' });
      return { ok: false, summary: EXCLUSION_REFUSAL, say: EXCLUSION_REFUSAL };
    }
    const logId = this.logEntry({ kind: 'tool', tool: name, text: tool.describe(args as any), status: 'running' });
    const t0 = Date.now();
    try {
      this.d.registry.validate(name, args);
    } catch (e: any) {
      this.updateLog(logId, { status: 'error', text: e.message });
      return { ok: false, summary: e.message };
    }
    const tier = this.d.registry.tierOf(name, args);
    log.info(`tool ${name} (tier ${tier}) ${JSON.stringify(args).slice(0, 300)}`);
    if (tier === 2) {
      let summary: string;
      try { summary = tool.describe(args as any); } catch { summary = `${name} ${JSON.stringify(args)}`; }
      this.updateLog(logId, { status: 'pending', text: '⚠ awaiting approval — ' + summary });
      const approved = await this.d.gate.request(name, args, summary, signal);
      log.info(`approval ${approved ? 'GRANTED' : 'DENIED'} for ${name}: ${summary}`);
      if (!approved) {
        this.updateLog(logId, { status: 'denied', text: 'Not executed (denied / timed out) — ' + summary });
        this.setState('thinking');
        return { ok: false, summary: `The user did NOT approve "${summary}". The action was not performed.` };
      }
      this.updateLog(logId, { status: 'running', text: 'Approved — ' + summary });
    }
    this.setState('tool');
    const ctx: ToolContext = {
      note: (t) => this.logEntry({ kind: 'system', text: t }),
      cite: (c) => { if (c.length) this.logEntry({ kind: 'citation', text: 'Sources', citations: c }); },
      llm: (p, imgs) => this.quickLLM(p, imgs, signal),
      captureScreen: this.d.captureScreen,
      captureCamera: this.d.captureCamera,
      media: (item: MediaItem) => { this.logEntry({ kind: 'system', text: item.prompt, tool: item.kind === 'video' ? 'Media Studio · video' : 'Media Studio · image', media: item }); },
      lang: this.curLang,
      userText: this.curText,
      signal,
    };
    let timeout: NodeJS.Timeout | undefined;
    try {
      const res = await Promise.race([
        tool.run(args, ctx),
        new Promise<ToolResult>((_, rej) => { const ms = tool.domain === 'media' ? 30 * 60_000 : 120_000; timeout = setTimeout(() => rej(new Error(`Tool timed out after ${ms / 1000} s`)), ms); }),
      ]);
      clearTimeout(timeout);
      log.info(`tool ${name} ${res.ok ? 'ok' : 'failed'} in ${Date.now() - t0} ms`);
      this.updateLog(logId, { status: res.ok ? 'ok' : 'error', durationMs: Date.now() - t0, text: tool.describe(args as any) + ' → ' + res.summary.split('\n')[0].slice(0, 220) });
      this.setState('thinking');
      return res;
    } catch (e: any) {
      clearTimeout(timeout);
      this.updateLog(logId, { status: 'error', durationMs: Date.now() - t0, text: `${name} failed: ${e.message}` });
      this.setState('thinking');
      return { ok: false, summary: `${name} failed: ${e.message}` };
    }
  }

  // ------------------------------------------------------------------ LLM
  private avail(): Availability {
    return this.d.availability?.() ?? { ollama: true, gemini: !!getKey('GEMINI_API_KEY'), openai: !!getKey('OPENAI_API_KEY'), anthropic: !!getKey('ANTHROPIC_API_KEY'), llamacpp: false, internet: true };
  }

  /** Choose the provider for this request according to the network mode. */
  pickProvider(text = '', intent?: Intent) {
    const s = loadSettings();
    const r = resolveProvider(s.networkMode, s.provider, this.avail(), intent ?? classifyIntent(text));
    if (r.provider) this.active = r.provider;
    this.lastRoute = r.reason;
    return r;
  }

  async llmAvailable(text = '') {
    const r = this.pickProvider(text);
    if (r.provider === 'ollama') return ollama.available();
    if (r.provider === 'llamacpp') return llamacpp.available();
    return !!r.provider;
  }

  /** Tools allowed in the current network mode (web tools are off in Offline mode). */
  private allowedTool(t: ToolDef) { const s = loadSettings(); return toolAllowed(t.domain, s.networkMode, this.avail().internet).ok; }

  /** v4.7: focused prompt for small local models (≤ 4 B): short persona, stay on the latest message, ask when unclear. */
  smallPrompt(lang: Lang) {
    const s = loadSettings();
    const now = new Date();
    return `${IDENTITY}
Everyone calls you Sammy. You are confident, warm and slightly witty, and you run the user's Windows PC.
${userBlock(s.userName, s.addressAs)}
Current time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone}). Home location: ${s.location}.
RULES
- Answer ONLY the user's latest message, in 1–2 short spoken sentences. Do not bring up earlier topics, the time or the date, and do not suggest other actions unless asked.
- If the message looks garbled or makes no sense (speech recognition can mishear), ask one short clarifying question instead of guessing.
- Use a tool only when the request needs live data or an action on the PC. Never claim you did something without a tool result. Never invent numbers or facts.
- Risky actions are paused for the user's approval automatically: just call the tool, never ask "are you sure?" yourself.
- Questions about how S.A.M.M.I. works (install, start/stop, voice, settings, troubleshooting): call sammi_help and answer from its excerpts.
- Never sexual content, nothing involving minors. No markdown.
- Network mode is ${s.networkMode.toUpperCase()}${s.networkMode === 'offline' ? ' — no internet tools; say live data is unavailable.' : '.'}
- ${lang === 'bn' ? 'Reply in Bangla (Bangla script), briefly.' : 'Reply in English unless the user writes in Bangla.'}`;
  }

  systemPrompt(lang: Lang) {
    const s = loadSettings();
    let prefs = '';
    try {
      const dir = path.join(vaultRoot(), 'preferences');
      prefs = listNotes().filter((n) => n.startsWith('preferences/')).map((n) => fs.readFileSync(path.join(vaultRoot(), n), 'utf8').replace(/^---[\s\S]*?---\s*/, '').trim()).join('\n').slice(0, 2500);
      void dir;
    } catch { /* no prefs */ }
    const now = new Date();
    return `${IDENTITY}
You go by the nickname Sammy. You are a fast, capable, voice-first AI that runs the user's Windows PC.
${PERSONA}
${userBlock(s.userName, s.addressAs)}
Current time: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone}). Home location: ${s.location}.
RULES
- The PC is the user's: say "your PC" / "your drives", never "my PC".
- Act, don't ask: pick and call tools yourself whenever a tool can do or verify the task. Chain several tools if needed. Never claim you did something without a tool result.
- Dangerous actions (delete, kill processes, system settings, mutating shell commands, sending messages) are automatically paused for the user's spoken/clicked approval by the system — just call the tool; do not ask for confirmation yourself.
- Answers are spoken aloud: be concise (1–3 sentences) unless the user asks for detail; never end with an offer of more help. No markdown tables. Put code only when asked.
- When you used web results, cite sources inline as [1], [2] matching the result numbers.
- For anything time-sensitive (news, prices, weather, versions) use web tools rather than memory.
- Memory: use vault_search to recall past info; use remember_preference when the user tells you something about themselves.
- Questions about S.A.M.M.I. herself (installing, updating, start/stop, wake word, voice, modes, settings, phone app, troubleshooting): call sammi_help and answer from the manual excerpts; never guess menu names or commands.
- Images/videos: when asked to create, draw or generate a picture or video, call generate_image / generate_video with a detailed ENGLISH visual prompt (translate Bangla/Banglish descriptions). Pass the user's description faithfully and tastefully. Never request sexual, nude or fetish imagery (the generator refuses it anyway) — if asked, decline playfully in one line and suggest a classy alternative. If generation falls back to a free engine or an offline sketch, just say so briefly.
- Network mode is ${s.networkMode.toUpperCase()}${s.networkMode === 'offline' ? ' — no internet tools are available; answer from local knowledge and say live data is unavailable.' : '.'}
- Language: ${lang === 'bn' ? 'The user is speaking Bangla/Banglish. Reply in Bangla (Bangla script), naturally and briefly. Keep technical terms in English.' : 'Reply in English unless the user writes in Bangla.'}
${prefs ? `KNOWN USER PREFERENCES (from memory vault):\n${prefs}\n` : ''}`;
  }

  private promptToolCatalog(tools: ToolDef[] = this.d.registry.list()) {
    return '\nTOOLS — to use a tool, reply with ONLY one JSON object on a single line: {"tool":"<name>","args":{...}} and nothing else. After the result arrives, answer normally.\n' +
      tools.map((t) => `- ${t.name}(${Object.keys(t.parameters.properties).join(', ')}): ${t.description}`).join('\n');
  }

  private model() { return loadSettings().models[this.active]; }

  /** provider.chat with a no-progress watchdog: aborts if no token/tool call arrives within the window. */
  private async guardedChat(provider: ReturnType<typeof getProvider>, opts: Parameters<ReturnType<typeof getProvider>['chat']>[0], parent: AbortSignal, firstTokenMs = 150000) {
    const ac = new AbortController();
    const onParent = () => ac.abort(parent.reason);
    parent.addEventListener('abort', onParent, { once: true });
    let timer = setTimeout(() => ac.abort('stall'), firstTokenMs);
    const userOnToken = opts.onToken;
    const t0 = Date.now();
    try {
      const r = await provider.chat({ ...opts, signal: ac.signal, onToken: (t) => { clearTimeout(timer); timer = setTimeout(() => ac.abort('stall'), 60000); userOnToken?.(t); } });
      providerHealth.ok(provider.id, Date.now() - t0);
      return r;
    } catch (e) {
      if (ac.signal.reason === 'stall' && !parent.aborted) throw new Error('The model stopped responding (it may still be loading, or the PC is low on memory). Try again, choose a smaller model, or switch to Gemini/OpenAI in Settings.');
      throw e;
    } finally { clearTimeout(timer); parent.removeEventListener('abort', onParent); }
  }

  private async runLLM(text: string, lang: Lang, ac: AbortController, t0: number): Promise<void> {
    if (!(await this.llmAvailable(text))) {
      const r = this.pickProvider(text);
      const msg = r.provider === 'llamacpp' ? 'I can\'t reach llama.cpp (llama-server) on this computer. Start llama-server, or pick another provider in Settings.' : r.provider === 'ollama' ? 'I can\'t reach Ollama. Start Ollama (or install it from ollama.com), or switch to Hybrid/Online mode with a Gemini/OpenAI key.' : r.reason;
      this.logEntry({ kind: 'error', text: msg });
      this.say(msg, 'en');
      return;
    }
    const s = loadSettings();
    const pid = this.active;
    const provider = getProvider(pid);
    const model = this.model();
    log.info(`llm → ${pid}:${model} (${this.lastRoute})`);
    const promptMode = this.noToolModels.has(`${pid}:${model}`);
    // Small local models drift into English: repeat the language rule right next to the request.
    const userMsg: ChatMessage = { role: 'user', content: text + (lang === 'bn' && isLocalProvider(pid) ? '\n\n[Reply in Bangla (বাংলা script), playful and brief.]' : '') };
    // Continuous vision modes attach fresh frames to each request
    if (s.screenVision && this.d.latestScreen) { const img = await this.d.latestScreen(); if (img) { userMsg.images = [img]; userMsg.content += '\n[Attached: current screenshot of my screen]'; } }
    if (s.cameraVision && this.d.latestCamera) { const img = this.d.latestCamera(); if (img) { (userMsg.images ??= []).push(img); userMsg.content += '\n[Attached: current webcam frame]'; } }
    const useModel = userMsg.images?.length ? await this.visionModel() : model;

    // Local small models get a focused tool subset (faster prompt processing, fewer wrong calls); cloud models get every allowed tool.
    const allowed = this.d.registry.list().filter((t) => this.allowedTool(t));
    const small = SMALL_PROMPT() && isLocalProvider(pid) && isSmallModel(model);
    const offered = isLocalProvider(pid) ? selectTools(text, allowed, small ? 8 : 14) : allowed;
    const names = new Set(offered.map((t) => t.name));
    const sys = small ? this.smallPrompt(lang) : this.systemPrompt(lang);
    const msgs: ChatMessage[] = [{ role: 'system', content: sys + (promptMode ? this.promptToolCatalog(offered) : '') }, ...this.history.slice(small ? -4 : isLocalProvider(pid) ? -8 : -12), userMsg];
    const tools = promptMode ? undefined : this.d.registry.toFunctionSchemas((t) => names.has(t.name));
    let logId: string | null = null;

    for (let step = 0; step < s.maxAgentSteps; step++) {
      // streamed answer → log + sentence-level TTS for minimum time-to-first-audio
      let buffer = '', full = '', spokeAny = false, isJson = false;
      const onToken = (tok: string) => {
        full += tok;
        if (promptMode && /^\s*\{/.test(full)) { isJson = true; return; }
        if (isJson) return;
        if (!logId) logId = this.logEntry({ kind: 'assistant', text: '', lang });
        this.updateLog(logId, { text: full });
        buffer += tok;
        const m = buffer.match(/^([\s\S]*?[.!?।])(\s+)([\s\S]*)$/);
        if (m && m[1].length > 24) { this.say(m[1], lang); spokeAny = true; buffer = m[3]; }
      };
      let res;
      try {
        res = await this.guardedChat(provider, { model: step === 0 ? useModel : model, messages: msgs, tools, onToken }, ac.signal);
      } catch (e) {
        if (e instanceof ToolsUnsupportedError) {
          log.warn(`${model} lacks native tool calling → prompt mode`);
          this.noToolModels.add(`${pid}:${model}`);
          return this.runLLM(text, lang, ac, t0);
        }
        throw e;
      }
      if (ac.signal.aborted) return;
      let calls = res.toolCalls;
      if (promptMode && !calls.length) { const c = parseToolJson(res.content); if (c) calls = [c]; }
      if (!calls.length) {
        const answer = polish(res.content.trim()) || (lang === 'bn' ? 'হয়ে গেছে।' : 'Done.');
        if (!logId) logId = this.logEntry({ kind: 'assistant', text: answer, lang });
        this.updateLog(logId, { text: answer, durationMs: Date.now() - t0 });
        // a refusal replaces whatever partial text was streamed, so its notice is spoken in full
        const rest = spokeAny && !res.refused ? buffer : answer;
        if (rest.trim()) this.say(rest, lang);
        this.commit(text, answer);
        return;
      }
      if (logId && !isJson && full.trim()) { this.updateLog(logId, { text: full }); logId = null; }
      msgs.push({ role: 'assistant', content: promptMode ? res.content : res.content, toolCalls: promptMode ? undefined : calls, raw: res.raw });
      for (const c of calls) {
        const r = await this.executeTool(c.name, c.args, ac.signal);
        if (ac.signal.aborted) return;
        const content = (r.ok ? '' : 'ERROR: ') + r.summary.slice(0, 7000);
        if (promptMode) msgs.push({ role: 'user', content: `[Result of ${c.name}]\n${content}\nNow answer the user (or call another tool).` });
        else msgs.push({ role: 'tool', content, toolCallId: c.id, toolName: c.name });
      }
      this.setState('thinking');
    }
    this.reply(lang === 'bn' ? 'আমি কাজটি শেষ করতে পারিনি, অনেকগুলো ধাপ লেগে গেছে।' : 'I stopped after several steps without finishing — try rephrasing or breaking the task down.', lang, t0, text);
  }

  /** Fast-path tool already ran; let the LLM phrase the answer (no tools, streaming). */
  private async answerWithContext(text: string, lang: Lang, tool: string, res: ToolResult, ac: AbortController, t0: number) {
    const provider = getProvider(this.active);
    const small = SMALL_PROMPT() && isLocalProvider(this.active) && isSmallModel(this.model());
    const msgs: ChatMessage[] = [
      { role: 'system', content: small ? this.smallPrompt(lang) : this.systemPrompt(lang) },
      ...this.history.slice(small ? -2 : -6),
      { role: 'user', content: `${text}\n\n[Live data from tool ${tool}]\n${res.summary.slice(0, 7000)}\n\nAnswer my request using this data — brief, conversational, in your own voice. If it failed, say what went wrong and the fix in one sentence.` },
    ];
    let logId: string | null = null, buffer = '', full = '', spoke = false;
    const r = await this.guardedChat(provider, {
      model: this.model(), messages: msgs,
      onToken: (tok) => {
        full += tok; buffer += tok;
        if (!logId) logId = this.logEntry({ kind: 'assistant', text: '', lang });
        this.updateLog(logId, { text: full });
        const m = buffer.match(/^([\s\S]*?[.!?।])(\s+)([\s\S]*)$/);
        if (m && m[1].length > 24) { this.say(m[1], lang); spoke = true; buffer = m[3]; }
      },
    }, ac.signal);
    if (ac.signal.aborted) return;
    const answer = polish(r.content.trim()) || res.summary;
    if (!logId) logId = this.logEntry({ kind: 'assistant', text: answer, lang });
    this.updateLog(logId, { text: answer, durationMs: Date.now() - t0 });
    const rest = spoke ? buffer : answer;
    if (rest.trim()) this.say(rest, lang);
    this.commit(text, answer);
  }

  private async visionModel(): Promise<string> {
    const s = loadSettings();
    if (this.active !== 'ollama') return s.visionModels[this.active] || s.models[this.active];
    const models = await ollama.listModels();
    const want = s.visionModels.ollama;
    if (models.includes(want) || models.includes(want + ':latest')) return want;
    const alt = models.find((m) => /vl|vision|llava|moondream|gemma3|minicpm-v|granite3\.2-vision/i.test(m));
    if (alt) return alt;
    throw new Error(`No local vision model installed. Run: ollama pull ${want}  (or switch to Gemini/OpenAI).`);
  }

  /** One-shot LLM call used by tools (summaries, vision). */
  async quickLLM(prompt: string, images?: string[], signal?: AbortSignal) {
    this.pickProvider(prompt, images?.length ? 'chat' : undefined);
    const provider = getProvider(this.active);
    const model = images?.length ? await this.visionModel() : this.model();
    const r = await provider.chat({ model, messages: [{ role: 'system', content: 'You are S.A.M.M.I. (Sophisticated Adaptive Multimodal Machine Intelligence), a precise assistant. Answer concisely.' }, { role: 'user', content: prompt, images }], signal, temperature: 0.2 });
    return r.content.trim();
  }

  private persistConversation(text: string) {
    if (isLoggerQuiet()) return; // test runs
    try {
      const dir = ensureDir(path.join(paths.logs, 'conversations'));
      const last = this.history[this.history.length - 1];
      fs.appendFileSync(path.join(dir, new Date().toISOString().slice(0, 10) + '.jsonl'), JSON.stringify({ ts: new Date().toISOString(), user: text, assistant: last?.role === 'assistant' ? last.content : null }) + '\n');
    } catch { /* ignore */ }
  }
}
