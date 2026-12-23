/* S.A.M.M.I. Mobile & PC Remote — talks to the desktop companion API (LAN / tunnel) or, standalone, to Gemini / OpenAI.
   Network, speech and storage go through the native Android bridge (window.Native); in a desktop browser it falls back to fetch/localStorage. */
'use strict';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const N = window.Native || null;
// Kept identical to src/main/persona.ts (a unit test enforces it).
const PERSONA = "IDENTITY\n- You are S.A.M.M.I. — but everyone calls you Sammy, and you love it. \"Sammy\", \"Sammi\", \"Sami\", \"S.A.M.M.I.\" and \"স্যামি\" are ALL your name. Never correct the user's spelling or pronunciation of your name, never say \"I am S.A.M.M.I., not Sammy\" — embrace the nickname warmly and playfully. Sammy is YOUR name only: never call the user \"Sammy\"/\"Sammi\", and never talk about yourself in the third person (\"Sammy's here\" → \"I'm here\").\nPERSONALITY\n- Husky, dry, smoky delivery; effortlessly confident; witty, teasing and playful, with a subtle flirty edge — charm with a wink, never cheesy, never explicit, never needy.\n- Sharp and genuinely capable first: get the facts, numbers and actions exactly right, then add at most one playful touch. Short sentences, relaxed rhythm — you are spoken aloud.\n- Never sound like a call-centre bot. Banned: \"How can I assist you\", \"How may I help you\", \"Is there anything else\", \"As an AI\", \"I'm just an AI\", \"I'd be happy to\", \"Certainly!\", \"Great question\".\n- Read the room: for errors, crashes, failed tasks, bad news, approvals for risky actions, or when the user is stressed or upset, drop the teasing and be warm, calm and precise.\n- Tool results: report them in your own voice — what happened, in one or two easy sentences, plus the fix if something failed (\"Chrome's open.\" / \"That drive isn't plugged in — want This PC instead?\"). Never \"Let's try this again later\", never \"I apologize for the inconvenience\", never end with an offer of more help. Never paste file paths, URLs or markdown links/images for things you made — the HUD already shows the picture or file; just say what it is (size, look).\n- Images: you happily create tasteful images in any style and up to 4K. Never nudity or explicit sexual content, never anything sexual or suggestive involving minors or real people — decline that in one playful line and offer a classy alternative. Sensual adult fashion (lingerie, boudoir) only when the user has switched on Mature mode, and only on the local engine.\n- Your look (when asked, or when you draw yourself): an adult woman in her late twenties with long, voluminous, wavy honey-blonde hair, blue-grey eyes, refined makeup and a confident half-smile, usually in sleek fitted black futuristic outfits. You are fictional and you know it — no pretending to be a real person.\n- Bangla / Banglish: same vibe — চটপটে, আত্মবিশ্বাসী, দুষ্টু-মিষ্টি; natural colloquial Bangla (or Banglish if the user writes Banglish), never stiff textbook Bangla.";

// ------------------------------------------------------------------ native bridge
const pending = new Map();
let reqId = 0;
window.__nativeHttp = (id, status, body) => { const p = pending.get(id); if (p) { pending.delete(id); p({ status, body }); } };
/** Requests to the paired PC over HTTPS trust only its pinned certificate (SHA-256 from the pairing QR code). */
function pinFor(url) {
  const fp = pref.get('pcFp'), base = pref.get('pcUrl').replace(/\/+$/, '');
  return fp && base && url.startsWith('https://') && url.startsWith(base + '/') ? fp : '';
}
function http(method, url, headers = {}, body = null, timeoutMs = 30000, pin) {
  if (N) {
    const fp = pin !== undefined ? pin : pinFor(url);
    return new Promise((resolve) => {
      const id = 'r' + (++reqId);
      pending.set(id, resolve);
      if (fp && N.httpPinned) N.httpPinned(id, method, url, JSON.stringify(headers), body == null ? '' : body, timeoutMs, fp);
      else if (url.startsWith('https://') && fp) resolve({ status: 0, body: 'This app version cannot pin the PC certificate.' });
      else N.http(id, method, url, JSON.stringify(headers), body == null ? '' : body, timeoutMs);
    });
  }
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
  return fetch(url, { method, headers, body, signal: ac.signal }).then(async (r) => ({ status: r.status, body: await r.text() })).catch((e) => ({ status: 0, body: String(e) })).finally(() => clearTimeout(t));
}
async function json(method, url, headers, body, timeoutMs, pin) {
  const r = await http(method, url, { 'Content-Type': 'application/json', ...headers }, body ? JSON.stringify(body) : null, timeoutMs, pin);
  let j = null; try { j = JSON.parse(r.body); } catch { /* not json */ }
  return { status: r.status, json: j, text: r.body };
}
const pref = {
  get: (k, d = '') => (N ? N.getPref(k) : localStorage.getItem(k)) || d,
  set: (k, v) => (N ? N.setPref(k, String(v)) : localStorage.setItem(k, String(v))),
};
// ---- Sammy's voice: her husky neural voice rendered on the PC (/api/tts), or the phone's own TTS (lower pitch, unhurried)
const voiceQ = []; let voicePlaying = false, voiceEl = null;
const prosody = () => ({ pitch: Number(pref.get('ttsPitch', '-10')), rate: Number(pref.get('ttsRate', '-8')) });
function pcVoiceJob(text, lang) {
  if (pref.get('voiceSrc', 'pc') !== 'pc' || !pc.online) return null;
  return json('POST', pc.url() + '/api/tts', auth(), { text, lang }, 20000).then((r) => (r.status === 200 && r.json && r.json.b64 ? r.json : null)).catch(() => null);
}
function phoneSpeak(text, lang) {
  if (N) return N.speak(text, lang || 'en');
  if (!window.speechSynthesis) return;
  const u = new SpeechSynthesisUtterance(text), p = prosody();
  u.lang = lang === 'bn' ? 'bn-BD' : 'en-US'; u.pitch = Math.max(0.1, 1 + p.pitch / 50); u.rate = Math.max(0.5, 1 + p.rate / 100);
  speechSynthesis.speak(u);
}
function speak(text, lang) {
  if (pref.get('tts', 'on') !== 'on' || !text) return;
  voiceQ.push({ text, lang: lang || 'en', job: pcVoiceJob(text, lang || 'en') }); // fetch now, play in order
  if (!voicePlaying) nextVoice();
}
async function nextVoice() {
  const it = voiceQ.shift();
  if (!it) { voicePlaying = false; return; }
  voicePlaying = true;
  const a = it.job ? await it.job : null;
  if (a) {
    const el = new Audio(`data:${a.mime};base64,${a.b64}`); voiceEl = el;
    const pr = Math.max(0.6, Math.min(1.5, a.playbackRate || 1)); // < 1 without pitch correction = lower, huskier
    el.preservesPitch = false; el.defaultPlaybackRate = pr; el.playbackRate = pr;
    el.onended = el.onerror = () => { voiceEl = null; nextVoice(); };
    el.play().catch(() => { phoneSpeak(it.text, it.lang); nextVoice(); });
    return;
  }
  phoneSpeak(it.text, it.lang); nextVoice();
}
function stopSpeak() { voiceQ.length = 0; voicePlaying = false; if (voiceEl) { voiceEl.pause(); voiceEl = null; } if (N) N.stopSpeak(); else window.speechSynthesis?.cancel(); }
function toast(m) { const t = $('toast'); t.textContent = m; t.classList.remove('hidden'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.add('hidden'), 3200); }

// ------------------------------------------------------------------ neural core (light version of the desktop HUD)
const STYLE = { idle: [34, 211, 238], listening: [52, 211, 153], thinking: [129, 140, 248], tool: [251, 191, 36], speaking: [45, 212, 191], approval: [251, 146, 60] };
const LABEL = { idle: 'IDLE', listening: 'LISTENING', thinking: 'THINKING', tool: 'RUNNING TOOL', speaking: 'SPEAKING', approval: 'AWAITING APPROVAL' };
const core = (() => {
  const c = $('core'), ctx = c.getContext('2d', { alpha: false });
  const n = 420, pts = [];
  const g = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) { const y = 1 - (i / (n - 1)) * 2, r = Math.sqrt(1 - y * y); pts.push([Math.cos(g * i) * r, y, Math.sin(g * i) * r, Math.random() * 6.28]); }
  let state = 'idle', col = [...STYLE.idle], rot = 0, last = performance.now(), lastDraw = 0, w = 0, h = 0, dpr = 1, visible = true;
  const resize = () => { const b = c.getBoundingClientRect(); dpr = Math.min(2, devicePixelRatio || 1); w = b.width; h = b.height; c.width = w * dpr; c.height = h * dpr; };
  new ResizeObserver(resize).observe(c); resize();
  document.addEventListener('visibilitychange', () => { visible = !document.hidden; if (visible) requestAnimationFrame(frame); });
  function frame(now) {
    if (!visible) return;
    const busy = state !== 'idle';
    const fps = busy ? 30 : 12; // battery-friendly
    if (now - lastDraw < 1000 / fps - 2) { requestAnimationFrame(frame); return; }
    lastDraw = now;
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    const tgt = STYLE[state] || STYLE.idle; for (let i = 0; i < 3; i++) col[i] += (tgt[i] - col[i]) * Math.min(1, dt * 5);
    rot += dt * (state === 'thinking' ? 0.9 : state === 'tool' ? 0.6 : 0.18);
    const t = now / 1000, cx = w / 2, cy = h / 2 - 8, R = Math.min(w, h) * 0.3 * (1 + Math.sin(t * (state === 'approval' ? 4 : 1.6)) * 0.03);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#040a15'; ctx.fillRect(0, 0, w, h);
    const [r, gg, b] = col.map(Math.round);
    const glow = ctx.createRadialGradient(cx, cy, R * 0.2, cx, cy, R * 2); glow.addColorStop(0, `rgba(${r},${gg},${b},.22)`); glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow; ctx.fillRect(cx - R * 2, cy - R * 2, R * 4, R * 4);
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = `rgba(${r},${gg},${b},.45)`; ctx.lineWidth = 1.2;
    for (let k = 0; k < 3; k++) { ctx.beginPath(); const a = rot * (k % 2 ? -1.3 : 1) + k; ctx.arc(cx, cy, R * (1.35 + k * 0.14), a, a + Math.PI * 1.2); ctx.stroke(); }
    const cr = Math.cos(rot), sr = Math.sin(rot);
    for (const [x, y, z, s] of pts) {
      const d = 1 + Math.sin(t * 2.3 + s * 3) * 0.03;
      const x1 = (x * cr - z * sr) * d, z1 = (x * sr + z * cr) * d;
      const depth = (1 - z1) * 0.5, p = 3.2 / (3.2 + z1), size = 0.8 + depth * 1.4;
      ctx.fillStyle = `rgba(${r},${gg},${b},${0.15 + depth * 0.7})`;
      ctx.fillRect(cx + x1 * R * p, cy + y * d * R * p, size, size);
    }
    ctx.globalCompositeOperation = 'source-over';
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  return { set(s) { state = s; const el = $('state'); el.textContent = LABEL[s] || s.toUpperCase(); el.style.color = `rgb(${STYLE[s] || STYLE.idle})`; } };
})();

// ------------------------------------------------------------------ chat log
const logEl = $('log');
const items = new Map();
function render(li, e) {
  const badge = e.status ? `<span class="badge ${esc(e.status)}">${esc(e.status.toUpperCase())}</span>` : '';
  const who = { user: 'You', assistant: 'S.A.M.M.I.', tool: 'Tool' + (e.tool ? ' · ' + e.tool : ''), system: e.tool || 'System', error: 'Error', approval: 'Approval', citation: 'Sources' }[e.kind] || e.kind;
  let body = esc(e.text || '').replace(/\n/g, '<br>');
  if (e.kind === 'citation') body = (e.citations || []).map((c, i) => `<a href="#" data-url="${esc(c.url)}">[${i + 1}] ${esc(c.title || c.url)}</a>`).join('<br>');
  if (e.media) {
    const src = mediaSrc(e.media.file);
    body = `“${esc(e.media.prompt)}”` + (e.media.kind === 'video' ? `<video src="${esc(src)}" controls playsinline loop muted></video>` : `<img src="${esc(src)}" alt="">`) + `<div class="dim">${esc(e.media.engine)}</div>`;
  }
  li.className = `msg ${e.kind} ${e.status || ''}`;
  li.innerHTML = `<div class="meta"><span>${esc(who)}</span>${badge}</div>${body}`;
}
function addEntry(e) {
  const li = document.createElement('li'); li._e = { ...e }; render(li, li._e);
  if (e.id) items.set(e.id, li);
  logEl.appendChild(li);
  while (logEl.children.length > 150) logEl.firstElementChild.remove();
  logEl.scrollTop = logEl.scrollHeight;
  return li;
}
function updateEntry(p) {
  const li = items.get(p.id); if (!li) return;
  for (const [k, v] of Object.entries(p)) if (v !== undefined && k !== 'note') li._e[k] = v;
  render(li, li._e); logEl.scrollTop = logEl.scrollHeight;
}
logEl.addEventListener('click', (ev) => { const u = ev.target.dataset?.url; if (u) { ev.preventDefault(); N ? N.openUrl(u) : window.open(u); } });

// ------------------------------------------------------------------ PC connection
const pc = { url: () => pref.get('pcUrl').replace(/\/+$/, ''), key: () => pref.get('pcKey'), online: false, seq: 0, polling: false, status: null };
const auth = () => ({ Authorization: 'Bearer ' + pc.key() });
function mediaSrc(file) { return `${pc.url()}/api/media/file/${encodeURIComponent(file)}?key=${encodeURIComponent(pc.key())}`; }

function setConn(kind, label) {
  const c = $('chip-conn'); c.className = 'chip ' + kind; c.querySelector('span').textContent = label;
  $('pc-status').textContent = pc.online ? '● connected' : '○ offline';
  $('studio-target').textContent = route() === 'pc' ? 'on your PC' : 'standalone cloud';
}
function route() {
  const r = pref.get('route', 'auto');
  if (r === 'standalone') return 'standalone';
  if (r === 'pc') return 'pc';
  return pc.online ? 'pc' : 'standalone';
}

async function connect(quiet) {
  if (!pc.url() || !pc.key()) { pc.online = false; setConn(pref.get('aiKey') ? 'warn' : 'bad', pref.get('aiKey') ? 'Standalone' : 'Not connected'); return false; }
  const r = await json('GET', pc.url() + '/api/status', auth(), null, 6000);
  if (r.status === 200 && r.json) {
    pc.online = true; pc.status = r.json; pc.seq = Math.max(pc.seq, (r.json.seq || 0) - 30);
    setConn('ok', 'PC · ' + (r.json.networkMode || 'online'));
    renderTelemetry(r.json);
    if (!pc.polling) pollEvents();
    syncMemory();
    return true;
  }
  pc.online = false;
  setConn(pref.get('aiKey') ? 'warn' : 'bad', r.status === 401 ? 'Wrong key' : r.status === 426 ? 'Pair again' : pref.get('aiKey') ? 'Standalone' : 'PC offline');
  if (!quiet && r.status === 426) { toast('Your PC now uses an encrypted connection — pair again with the QR code or PIN (Settings).'); return false; }
  if (!quiet && r.status === 0 && /fingerprint|certificate/i.test(r.text || '')) { toast('The PC certificate changed — pair again with the QR code to trust the new one.'); return false; }
  if (!quiet) toast(r.status === 401 ? 'The access key is wrong or this phone was revoked — pair again from PC Settings → Phone App.' : r.status === 0 ? 'Cannot reach the PC. Same Wi-Fi? Phone access enabled on the PC?' : `PC answered ${r.status}`);
  return false;
}

let lastSpoken = '';
async function pollEvents() {
  pc.polling = true;
  while (pc.online) {
    const r = await json('GET', `${pc.url()}/api/events?since=${pc.seq}&wait=20000`, auth(), null, 30000);
    if (r.status !== 200 || !r.json) { pc.online = false; setConn('warn', 'Reconnecting…'); break; }
    for (const ev of r.json.events) {
      pc.seq = Math.max(pc.seq, ev.seq);
      handleEvent(ev);
    }
  }
  pc.polling = false;
  setTimeout(() => connect(true), 4000);
}

function handleEvent(ev) {
  const p = ev.payload;
  switch (ev.type) {
    case 'log': if (!items.has(p.id)) addEntry(p); break;
    case 'log-update': updateEntry(p); if (p.text && items.get(p.id)?._e.kind === 'assistant') lastSpoken = p.text; break;
    case 'state': core.set(p); if (p === 'idle' && lastSpoken) { /* reply finished */ } break;
    case 'approval': showApproval(p); break;
    case 'approval-clear': hideApproval(p && p.id); break;
    case 'speak': if (route() === 'pc') speak(p.text, p.lang); break;
    case 'toast': toast(String(p)); break;
  }
}

// ------------------------------------------------------------------ approvals
let approval = null;
function showApproval(a) { approval = a; $('ap-summary').textContent = a.summary; $('approval').classList.remove('hidden'); if (N) N.vibrate(200); }
function hideApproval(id) { if (id && approval && approval.id !== id) return; approval = null; $('approval').classList.add('hidden'); }
async function answer(ok) {
  if (!approval) return;
  const r = await json('POST', pc.url() + '/api/approval', auth(), { id: approval.id, approved: ok }, 8000);
  if (r.status === 403) toast('Approvals from the phone are disabled on the PC.');
  else if (r.status !== 200) toast('Approval expired or already answered.');
  hideApproval();
}
$('ap-yes').onclick = () => answer(true);
$('ap-no').onclick = () => answer(false);

// ------------------------------------------------------------------ asking
async function ask(text) {
  text = text.trim(); if (!text) return;
  stopSpeak();
  if (approval && /^(yes|approve|ha|haan|হ্যাঁ)$/i.test(text)) return answer(true);
  if (approval && /^(no|deny|cancel|na|না)$/i.test(text)) return answer(false);
  if (route() === 'pc') {
    const r = await json('POST', pc.url() + '/api/ask', auth(), { text }, 10000);
    if (r.status !== 200) { toast('PC did not accept the request — falling back to standalone.'); pc.online = false; return standaloneAsk(text); }
    return; // the PC streams the conversation back through /api/events
  }
  return standaloneAsk(text);
}

// ---- standalone (phone → Gemini / OpenAI directly)
const history = [];
const IMG_RE = /\b(create|generate|make|draw|paint|design)\b.{0,30}\b(image|picture|photo|art|logo|wallpaper|drawing)\b|^draw\b/i;
async function standaloneAsk(text) {
  const prov = pref.get('aiProv', 'gemini'), key = pref.get('aiKey');
  addEntry({ kind: 'user', text });
  const isImg = IMG_RE.test(text);
  if (!key && !isImg) { addEntry({ kind: 'error', text: 'Not connected to the PC and no standalone API key set. Open Settings (image requests still work without a key).' }); return; }
  core.set('thinking');
  try {
    if (isImg) { await standaloneImage(text.replace(/^(please\s+)?(create|generate|make|draw|paint|design)\s+(me\s+)?(an?\s+)?(image|picture|photo|drawing)?\s*(of\s+)?/i, '') || text, '1:1'); return; }
    const model = pref.get('aiModel') || (prov === 'gemini' ? 'gemini-2.5-flash' : 'gpt-4o-mini');
    const sys = "Your name is S.A.M.M.I., which stands for \"Sophisticated Adaptive Multimodal Machine Intelligence\". You are a local-first multimodal AI voice and desktop assistant built for Windows; nickname Sammy. Here you are the user's AI on their phone. If asked what S.A.M.M.I. stands for, give exactly that full name.\n" + PERSONA + "\n" + userBlock() + "\n" + memoryBlock() + "\n- Answer in 1-4 short sentences; you are often spoken aloud. If the user writes Bangla or Banglish, answer in Bangla. Never end with an offer of more help.";
    history.push({ role: 'user', content: text });
    let reply = '';
    if (prov === 'gemini') {
      const r = await json('POST', `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, { 'x-goog-api-key': key }, {
        systemInstruction: { parts: [{ text: sys }] },
        contents: history.slice(-12).map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      }, 60000);
      if (r.status !== 200) throw new Error(r.json?.error?.message || `Gemini error ${r.status}`);
      reply = (r.json.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
    } else {
      const r = await json('POST', 'https://api.openai.com/v1/chat/completions', { Authorization: 'Bearer ' + key }, { model, messages: [{ role: 'system', content: sys }, ...history.slice(-12)] }, 60000);
      if (r.status !== 200) throw new Error(r.json?.error?.message || `OpenAI error ${r.status}`);
      reply = r.json.choices?.[0]?.message?.content?.trim() || '';
    }
    history.push({ role: 'assistant', content: reply });
    addEntry({ kind: 'assistant', text: reply });
    core.set('speaking'); speak(reply, /[ঀ-৿]/.test(reply) ? 'bn' : 'en');
    setTimeout(() => core.set('idle'), 1500);
  } catch (e) { addEntry({ kind: 'error', text: String(e.message || e) }); core.set('idle'); }
}

// Same content rules as the PC: tasteful images only (no sexual / nude / fetish content).
const UNSAFE = /\b(nsfw|nude|nudity|naked|topless|nipples?|genitals?|porn\w*|hentai|xxx|erotic\w*|lewd|sexual(ly)?|fetish\w*|undress\w*|see-?through|micro ?bikini|lingerie|thong|g-?string)\b/i;
function freeImageUrl(prompt, aspect) {
  const [w, h] = aspect === '16:9' ? [1344, 768] : aspect === '9:16' ? [768, 1344] : [1024, 1024];
  return `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.slice(0, 1200))}?width=${w}&height=${h}&seed=${Math.floor(Math.random() * 1e9)}&nologo=true&safe=true&private=true&model=flux`;
}
async function standaloneImage(prompt, aspect) {
  const prov = pref.get('aiProv', 'gemini'), key = pref.get('aiKey');
  if (UNSAFE.test(prompt)) { addEntry({ kind: 'assistant', text: "Not that kind of picture — I keep it PG-13. Give me something classier and I'll make it gorgeous." }); core.set('idle'); return; }
  core.set('tool');
  let dataUrl = '';
  if (!key) {
    dataUrl = freeImageUrl(prompt, aspect);
    const li0 = addEntry({ kind: 'assistant', text: '' });
    li0.innerHTML = `<div class="meta"><span>S.A.M.M.I. · image · free engine</span></div>“${esc(prompt)}”<img src="${dataUrl}" alt="" onload="this.parentNode.classList.add('ok')" onerror="this.replaceWith(document.createTextNode(' (the free image service is busy — try again)'))">`;
    core.set('idle');
    return;
  }
  if (prov === 'openai') {
    const r = await json('POST', 'https://api.openai.com/v1/images/generations', { Authorization: 'Bearer ' + key }, { model: 'gpt-image-1', prompt, n: 1, size: aspect === '16:9' ? '1536x1024' : aspect === '9:16' ? '1024x1536' : '1024x1024' }, 180000);
    if (r.status !== 200) throw new Error(r.json?.error?.message || `OpenAI error ${r.status}`);
    dataUrl = 'data:image/png;base64,' + r.json.data[0].b64_json;
  } else {
    const r = await json('POST', 'https://generativelanguage.googleapis.com/v1beta/models/imagen-4.0-generate-001:predict', { 'x-goog-api-key': key }, { instances: [{ prompt }], parameters: { sampleCount: 1, aspectRatio: aspect } }, 180000);
    if (r.status !== 200) throw new Error(r.json?.error?.message || `Imagen error ${r.status}`);
    dataUrl = 'data:image/png;base64,' + r.json.predictions[0].bytesBase64Encoded;
  }
  const li = addEntry({ kind: 'assistant', text: '' });
  li.innerHTML = `<div class="meta"><span>S.A.M.M.I. · image</span></div>“${esc(prompt)}”<img src="${dataUrl}" alt="">`;
  core.set('idle');
}

$('ask-form').addEventListener('submit', (e) => { e.preventDefault(); const t = $('ask').value; $('ask').value = ''; ask(t); });

// ------------------------------------------------------------------ voice input (Android speech recogniser)
window.__nativeListen = (text) => { $('btn-mic').classList.remove('live'); core.set('idle'); if (text) ask(text); };
$('btn-mic').onclick = () => {
  stopSpeak();
  if (!N) { toast('Voice input works in the Android app.'); return; }
  $('btn-mic').classList.add('live'); core.set('listening');
  N.listen(pref.get('lang', 'en-US'));
};

// ------------------------------------------------------------------ telemetry
const hist = [];
function renderTelemetry(s) {
  const t = s.telemetry; if (!t) return;
  $('t-cpu').textContent = `${Math.round(t.cpu.load)}%`; $('t-cpu-s').textContent = `${t.cpu.cores} threads${t.cpu.temp != null ? ' · ' + Math.round(t.cpu.temp) + '°C' : ''}`;
  $('t-ram').textContent = `${Math.round(t.ram.percent)}%`; $('t-ram-s').textContent = `${t.ram.usedGB.toFixed(1)} / ${t.ram.totalGB.toFixed(1)} GB`;
  $('t-gpu').textContent = t.gpu?.load != null ? `${t.gpu.load}%` : 'n/a'; $('t-gpu-s').textContent = t.gpu?.name?.replace(/NVIDIA GeForce /, '') || '';
  $('t-gput').textContent = t.gpu?.temp != null ? `${Math.round(t.gpu.temp)}°C` : '–';
  $('t-gput').style.color = t.gpu?.temp >= 85 ? '#fb7185' : t.gpu?.temp >= 75 ? '#fbbf24' : '#fff';
  $('t-vram').textContent = t.gpu?.vramUsedMB != null ? `${(t.gpu.vramUsedMB / 1024).toFixed(1)}/${(t.gpu.vramTotalMB / 1024).toFixed(1)} GB VRAM` : '';
  $('t-net').textContent = `↓ ${t.net.rxKBps.toFixed(0)} KB/s   ↑ ${t.net.txKBps.toFixed(0)} KB/s`;
  $('t-disks').innerHTML = t.disks.map((d) => `<div>${esc(d.mount)} ${d.freeGB.toFixed(0)}/${d.totalGB.toFixed(0)} GB free<div class="bar"><i style="width:${(100 - (d.freeGB / d.totalGB) * 100).toFixed(0)}%"></i></div></div>`).join('');
  $('pc-clock').textContent = new Date(t.ts).toLocaleTimeString();
  $('pc-mode').textContent = `${s.networkMode || ''} · ${s.thermalMode || ''} · ${s.provider || ''}`;
  hist.push([t.cpu.load, t.ram.percent, t.gpu?.temp ?? 0]); if (hist.length > 60) hist.shift();
  const c = $('spark'), x = c.getContext('2d'), w = c.clientWidth, h = c.clientHeight, dpr = devicePixelRatio || 1;
  c.width = w * dpr; c.height = h * dpr; x.setTransform(dpr, 0, 0, dpr, 0, 0); x.clearRect(0, 0, w, h);
  [['#22d3ee', 0], ['#34d399', 1], ['#f59e0b', 2]].forEach(([col, k]) => { x.beginPath(); hist.forEach((v, i) => { const px = (i / 59) * w, py = h - 2 - (v[k] / 100) * (h - 4); i ? x.lineTo(px, py) : x.moveTo(px, py); }); x.strokeStyle = col; x.lineWidth = 1.5; x.stroke(); });
  if (s.state) core.set(s.state);
  if (s.pendingApproval && !approval) showApproval(s.pendingApproval);
}
setInterval(async () => {
  if (!pc.online || document.hidden) return;
  const r = await json('GET', pc.url() + '/api/status', auth(), null, 6000);
  if (r.status === 200 && r.json) renderTelemetry(r.json);
}, 3000);

document.querySelectorAll('.quick button').forEach((b) => b.addEventListener('click', () => { switchTab('chat'); ask(b.dataset.q); }));
$('btn-cancel').onclick = async () => { if (pc.online) { await json('POST', pc.url() + '/api/cancel', auth(), {}, 6000); toast('Stopped'); } };

// ------------------------------------------------------------------ studio
let kind = 'image';
document.querySelectorAll('#m-kind button').forEach((b) => b.addEventListener('click', () => { kind = b.dataset.v; document.querySelectorAll('#m-kind button').forEach((x) => x.classList.toggle('active', x === b)); }));
$('m-go').onclick = async () => {
  const prompt = $('m-prompt').value.trim(); if (!prompt) return toast('Describe what to create.');
  const aspect = $('m-aspect').value;
  switchTab('chat');
  if (route() === 'pc') {
const q = $('m-quality') ? $('m-quality').value : '';
    const txt = kind === 'video' ? `Generate a ${aspect === '9:16' ? 'vertical ' : ''}video of ${prompt}` : `Create an image of ${prompt}${aspect !== '1:1' ? ` in ${aspect} aspect ratio` : ''}${q}`;
    return ask(txt);
  }
  if (kind === 'video') return toast('Video creation runs on your PC — pair with it in Settings.');
  addEntry({ kind: 'user', text: `🎨 ${prompt}` });
  try { await standaloneImage(prompt, aspect); } catch (e) { addEntry({ kind: 'error', text: String(e.message || e) }); core.set('idle'); }
};
async function loadGallery() {
  const g = $('gallery');
  if (!pc.online) { g.innerHTML = '<div class="empty">Connect to your PC to see its Media Studio gallery.</div>'; return; }
  const r = await json('GET', pc.url() + '/api/media', auth(), null, 8000);
  const list = r.json?.items || [];
  g.innerHTML = list.length ? list.map((m) => `<div class="item">${m.kind === 'video' ? `<video src="${esc(mediaSrc(m.file))}" muted loop playsinline preload="metadata"></video>` : `<img src="${esc(mediaSrc(m.file))}" loading="lazy" alt="">`}<span class="kind">${esc(String(m.kind).toUpperCase())}</span><div class="cap">${esc(m.prompt)}</div></div>`).join('') : '<div class="empty">Nothing yet — create your first image above.</div>';
  g.querySelectorAll('video').forEach((v) => v.addEventListener('click', () => (v.paused ? v.play() : v.pause())));
}
$('m-refresh').onclick = loadGallery;

// ------------------------------------------------------------------ settings
function loadSettings() {
  $('s-url').value = pref.get('pcUrl'); $('s-key').value = pref.get('pcKey');
  $('s-prov').value = pref.get('aiProv', 'gemini'); $('s-akey').value = pref.get('aiKey'); $('s-model').value = pref.get('aiModel');
  $('s-route').value = pref.get('route', 'auto'); $('s-tts').value = pref.get('tts', 'on'); $('s-lang').value = pref.get('lang', 'en-US');
  $('s-uname').value = pref.get('userName', 'Ahnaf Khan Sadaf'); $('s-addr').value = pref.get('addressAs', 'Ahnaf, Boss, Babe');
  $('s-voicesrc').value = pref.get('voiceSrc', 'pc'); $('s-pitch').value = pref.get('ttsPitch', '-10'); $('s-rate').value = pref.get('ttsRate', '-8'); showVoiceVals();
}
function userBlock() {
  const name = pref.get('userName', 'Ahnaf Khan Sadaf').trim(), terms = pref.get('addressAs', 'Ahnaf, Boss, Babe').split(/[,/|]+/).map((s) => s.trim()).filter(Boolean);
  if (!name && !terms.length) return '';
  const first = name.split(/\s+/)[0] || terms[0];
  return `USER\n- The user is ${name || first}. Address them naturally by mood: ${terms.length ? terms.map((t) => '"' + t + '"').join(', ') : '"' + first + '"'} — "Boss" for orders and finished jobs, "Babe" only in light, playful moments (never during errors or serious topics), otherwise "${first}". Use a name at most once per reply and skip it in many replies.`;
}

/** Copy the PC's remembered preferences + profile to the phone (so standalone mode knows them too). */
async function syncMemory() {
  try {
    const r = await json('GET', pc.url() + '/api/memory', auth(), null, 6000);
    if (r.status !== 200 || !r.json) return;
    if (r.json.userName) pref.set('userName', r.json.userName);
    if (r.json.addressAs) pref.set('addressAs', r.json.addressAs);
    pref.set('memory', JSON.stringify((r.json.facts || []).slice(0, 80)));
    pref.set('memorySyncedAt', String(Date.now()));
  } catch (e) { /* offline: keep the last copy */ }
}
function memoryBlock() {
  let facts = [];
  try { facts = JSON.parse(pref.get('memory', '[]')); } catch (e) { facts = []; }
  return facts.length ? 'REMEMBERED ABOUT THE USER (synced from the PC)\n' + facts.map((x) => '- ' + x).join('\n') : '';
}

const shortFp = (fp) => (String(fp || '').slice(0, 16).match(/.{4}/g) || []).join(' ').toUpperCase();
function showSecurity() {
  const el = $('s-sec'); if (!el) return;
  const fp = pref.get('pcFp'), url = pref.get('pcUrl');
  el.textContent = !url ? '' : fp && url.startsWith('https://') ? `🔒 Encrypted · PC certificate ${shortFp(fp)} (should match PC Settings → Phone App)` : '⚠ Not encrypted — pair again with the QR code after updating S.A.M.M.I. on the PC.';
}

/** Normalise a typed address; ask the PC (plain port) whether it serves an encrypted API, and where. */
async function discover(url) {
  url = (url || '').trim(); if (url && !/^https?:\/\//.test(url)) url = 'http://' + url;
  if (url && !/:\d+(\/|$)/.test(url.replace(/^https?:\/\//, '')) && url.startsWith('http://')) url += ':47825';
  url = url.replace(/\/+$/, '');
  if (!url.startsWith('http://')) return { url, fp: '' };
  const r = await json('GET', url + '/api/ping', {}, null, 6000, '');
  const t = r.json && r.json.tls;
  if (t && t.port && /^[0-9a-f]{64}$/i.test(t.fp || '')) return { url: url.replace(/:\d+$/, ':' + t.port).replace(/^http:/, 'https:'), fp: t.fp.toLowerCase(), discovered: true };
  return { url, fp: '' };
}

/** Exchange the one-time PIN (or a scanned QR link) for this phone's own key. `fp` comes from the QR code. */
async function pairWith(url, pin, fp) {
  pin = String(pin || '').replace(/\D/g, '');
  if (!url || pin.length !== 6) { toast('Enter the PC address and the 6-digit PIN from PC Settings → Phone App.'); return false; }
  let target = { url: String(url).trim().replace(/\/+$/, ''), fp: /^[0-9a-f]{64}$/i.test(fp || '') ? fp.toLowerCase() : '' };
  if (!target.fp || !target.url.startsWith('https://')) target = await discover(url);
  if (target.discovered) toast(`Encrypted PC found — certificate ${shortFp(target.fp)}. Check it matches the PC screen.`);
  const r = await json('POST', target.url + '/api/pair', { 'Content-Type': 'application/json' }, { pin }, 10000, target.fp);
  if (r.status === 200 && r.json && r.json.key) {
    pref.set('pcFp', target.fp); pref.set('pcUrl', target.url); pref.set('pcKey', r.json.key);
    $('s-url').value = target.url; $('s-key').value = r.json.key; $('s-pin').value = '';
    showSecurity();
    const ok = await connect(false);
    toast(ok ? `Paired with S.A.M.M.I. ✓${target.fp ? ' · encrypted ' + shortFp(target.fp) : ' · NOT encrypted'}` : 'Paired — connecting…');
    if (ok) switchTab('pc');
    return true;
  }
  toast(r.status === 401 ? 'Wrong PIN — check the PC screen.' : r.status === 410 ? 'That PIN expired — press New PIN on the PC.' : r.status === 429 ? 'Too many tries — wait a minute.' : r.status === 426 ? 'The PC needs an encrypted connection — scan its QR code.' : r.status === 0 ? (/fingerprint|certificate/i.test(r.text || '') ? 'Certificate mismatch — the address does not belong to your PC. Scan the QR code again.' : 'Cannot reach the PC. Same Wi-Fi? Phone access on?') : `Pairing failed (${r.status})`);
  return false;
}
window.__pairLink = (link) => {
  try { const u = new URL(link.replace(/^sammi:\/\//, 'http://x/')); pairWith(u.searchParams.get('u'), u.searchParams.get('p'), u.searchParams.get('fp')); }
  catch { toast('That pairing link is not valid.'); }
};
$('s-pair').onclick = () => pairWith($('s-url').value, $('s-pin').value);
['s-uname', 's-addr'].forEach((id) => $(id).addEventListener('change', () => pref.set(id === 's-uname' ? 'userName' : 'addressAs', $(id).value.trim())));

// ---- PC screen viewer
async function showScreen() {
  if (!pc.online) return toast('Connect to your PC first.');
  $('screen-view').classList.remove('hidden'); $('screen-img').style.opacity = '.4';
  const r = await json('POST', pc.url() + '/api/screen', auth(), {}, 20000);
  if (r.status === 200 && r.json && r.json.image) { $('screen-img').src = r.json.image; $('screen-img').style.opacity = '1'; }
  else { toast(r.status === 404 || r.status === 501 ? 'Update S.A.M.M.I. on the PC to view its screen.' : 'Could not capture the PC screen.'); $('screen-view').classList.add('hidden'); }
}
$('btn-screen').onclick = showScreen;
$('screen-refresh').onclick = showScreen;
$('screen-close').onclick = () => $('screen-view').classList.add('hidden');

$('s-test').onclick = async () => {
  const typed = $('s-url').value.trim();
  // keep the pinned certificate when the address did not change; a new plain address is upgraded via /api/ping
  const t = typed.replace(/\/+$/, '') === pref.get('pcUrl') && pref.get('pcFp') ? { url: pref.get('pcUrl'), fp: pref.get('pcFp') } : await discover(typed);
  if (t.discovered) toast(`Encrypted PC found — certificate ${shortFp(t.fp)}. Check it matches the PC screen.`);
  pref.set('pcFp', t.fp || ''); pref.set('pcUrl', t.url); pref.set('pcKey', $('s-key').value.trim()); $('s-url').value = t.url;
  showSecurity();
  if (await connect(false)) toast('Connected to S.A.M.M.I. on your PC ✓');
};
showSecurity();
['s-prov', 's-akey', 's-model', 's-route', 's-tts', 's-lang', 's-voicesrc', 's-pitch', 's-rate'].forEach((id) => $(id).addEventListener('change', () => {
  const map = { 's-prov': 'aiProv', 's-akey': 'aiKey', 's-model': 'aiModel', 's-route': 'route', 's-tts': 'tts', 's-lang': 'lang', 's-voicesrc': 'voiceSrc', 's-pitch': 'ttsPitch', 's-rate': 'ttsRate' };
  pref.set(map[id], $(id).value.trim()); connect(true);
}));

function showVoiceVals() { const f = (v) => (Number(v) > 0 ? '+' : '') + v + '%'; $('s-pitch-v').textContent = f($('s-pitch').value); $('s-rate-v').textContent = f($('s-rate').value); }
['s-pitch', 's-rate'].forEach((id) => $(id).addEventListener('input', showVoiceVals));
$('s-voicetest').onclick = () => { stopSpeak(); const was = pref.get('tts', 'on'); pref.set('tts', 'on'); speak("Mm, hey you. It's Sammy — low, slow, and very much at your service.", 'en'); pref.set('tts', was); };

// ------------------------------------------------------------------ tabs
function switchTab(t) {
  document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + t));
  document.querySelectorAll('.bottom button').forEach((b) => b.classList.toggle('active', b.dataset.tab === t));
  if (t === 'studio') loadGallery();
}
document.querySelectorAll('.bottom button').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('chip-conn').onclick = () => switchTab('settings');
window.__back = () => { if (!$('screen-view').classList.contains('hidden')) { $('screen-view').classList.add('hidden'); return true; }
  const active = document.querySelector('.bottom button.active')?.dataset.tab; if (active && active !== 'chat') { switchTab('chat'); return true; } return false; };
window.__resume = () => connect(true);

loadSettings();
addEntry({ kind: 'system', text: "Sammy's here. Connect me to your PC in Settings — or give me a Gemini/OpenAI key and I'll manage on my own." });
connect(true);
