// Studio panel: advanced image controls (negative prompt, sampler, scheduler, steps, CFG, seed, profile),
// image-to-image from a reference picture, inpainting with a painted mask, outpainting, and generation history.
import type { SammiBridge, PublicSettings, MediaItem, StudioRequest } from '../shared/types';

type Mode = StudioRequest['mode'];
interface Deps { bridge: SammiBridge; toast: (m: string) => void; esc: (s: string) => string; settings: () => PublicSettings | null }

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const MASK_MAX = 2048; // longest side of the mask bitmap

export function initStudio(d: Deps) {
  let mode: Mode = 'txt2img';
  let busy = false;
  let ref: { file?: string; refId?: string; url: string; w: number; h: number; label: string } | null = null;
  const refs: { refId: string; url: string; label: string; roles: string[]; note?: string }[] = []; // References mode
  let pkTarget: 'single' | 'multi' = 'single';
  let result: MediaItem | null = null;
  let showing: 'ref' | 'result' = 'ref';
  let erase = false;
  let maskDirty = false;
  const maskBmp = document.createElement('canvas'); // white = repaint, black = keep (sent to the engine)
  const view = $<HTMLCanvasElement>('st-mask');      // what the user sees (red overlay)
  const img = $<HTMLImageElement>('st-ref-img');

  // ------------------------------------------------------------ modes
  function setMode(m: Mode) {
    mode = m;
    document.querySelectorAll<HTMLButtonElement>('#studio-modes button').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
    const edit = m !== 'txt2img' && m !== 'references';
    const cloudRefs = m === 'references';
    const variation = m === 'variation';
    document.querySelectorAll<HTMLElement>('.st-t2i').forEach((e) => e.classList.toggle('hidden', edit || (cloudRefs && !e.contains($('st-aspect')))));
    document.querySelector('.st-edit')!.classList.toggle('hidden', !edit);
    document.querySelector('.st-refs')!.classList.toggle('hidden', !cloudRefs);
    // local-engine controls don't apply to cloud reference generation: hide them rather than leave them inert
    ['st-sampler', 'st-scheduler', 'st-steps', 'st-cfg', 'st-seed', 'st-profile'].forEach((id) => $(id).closest('label')?.classList.toggle('hidden', cloudRefs || variation));
    document.querySelector('.st-edit-engine-row')!.classList.toggle('hidden', variation);
    editConsentReset();
    if (cloudRefs) renderRefs();
    document.querySelector('.st-inpaint')!.classList.toggle('hidden', m !== 'inpaint');
    document.querySelector('.st-outpaint')!.classList.toggle('hidden', m !== 'outpaint');
    document.querySelector('.st-strength')!.classList.toggle('hidden', m === 'outpaint' || variation);
    if (m === 'outpaint' && $<HTMLSelectElement>('st-edit-engine').value !== 'local') $<HTMLSelectElement>('st-edit-engine').value = 'local'; // only the local engine extends the canvas
    const sv = $<HTMLInputElement>('st-strength');
    if (m === 'inpaint' && Number(sv.value) < 0.6) sv.value = '0.85';
    if (m === 'img2img' && Number(sv.value) > 0.8) sv.value = '0.45';
    strengthLabel();
    $('st-go').textContent = m === 'txt2img' ? 'Generate' : m === 'references' ? 'Generate from references' : m === 'img2img' ? 'Re-paint' : m === 'inpaint' ? 'Inpaint' : m === 'variation' ? 'Make a variation' : 'Outpaint';
    void updateRoute();
    showing = edit && ref ? 'ref' : result ? 'result' : 'ref';
    layout();
  }

  function strengthLabel() { $('st-strength-val').textContent = Number($<HTMLInputElement>('st-strength').value).toFixed(2); }

  function engineLine() {
    const s = d.settings();
    if (!s) return;
    const ms = s.media.localStatus;
    const kind = ms.engineKind === 'forge' ? 'Forge' : ms.engineKind === 'a1111' ? 'Automatic1111' : 'ComfyUI';
    const local = ms.comfyui ? 'ComfyUI ● running' : ms.a1111 ? 'Forge/A1111 ● running' : ms.installed ? `${kind} ● installed (starts on demand)` : 'local engine ○ not installed';
    $('st-engine').textContent = `${local} · profile ${s.media.profile ?? 'auto'} · mature mode ${s.media.mature ? 'on (own pictures only)' : 'off'}`;
    const cal = s.media.calibration;
    $('st-steps-hint').textContent = cal ? `calibrated ${cal.steps}` : '';
    $('st-local-note').textContent = mode === 'txt2img' ? 'Sampler, steps and CFG apply to local engines; cloud engines ignore them.' : mode === 'references' ? 'Cloud providers get the pictures only when you tick the box, for that one request. "This PC" uploads nothing.' : mode === 'variation' ? 'Variations use OpenAI dall-e-2 (the only official variations API) and need your OK each time.' : 'Edits on "This PC" upload nothing; a cloud edit needs your OK each time.';
  }

  // ------------------------------------------------------------ edit engine, consent and route preview
  const editEngine = () => (mode === 'variation' ? 'openai' : $<HTMLSelectElement>('st-edit-engine').value) as 'local' | 'openai' | 'gemini';
  function editConsentReset() {
    const eng = editEngine();
    const cloud = (mode !== 'txt2img' && mode !== 'references') && eng !== 'local';
    $('st-edit-consent-row').classList.toggle('hidden', !cloud);
    $('st-edit-consent-row').classList.toggle('flex', cloud);
    $<HTMLInputElement>('st-edit-consent').checked = false; // per request, per picture
    const who = mode === 'variation' ? 'OpenAI (dall-e-2)' : eng === 'openai' ? 'OpenAI' : 'Google Gemini';
    $('st-edit-consent-text').textContent = `Send this picture${mode === 'inpaint' && eng === 'openai' ? ' and its mask' : ''} to ${who} for this request`;
  }
  let routeSeq = 0;
  async function updateRoute() {
    const seq = ++routeSeq;
    const s = d.settings();
    const q: Parameters<typeof d.bridge.imageRoute>[0] = { op: 'txt2img' };
    if (mode === 'txt2img') { q.op = 'txt2img'; q.preferred = $<HTMLSelectElement>('st-engine-pref').value || s?.media.engine || 'auto'; }
    else if (mode === 'references') { const p = $<HTMLSelectElement>('st-refs-provider').value; q.op = 'references'; q.refs = refs.length; q.preferred = p === 'local' ? 'comfyui' : p || 'auto'; q.cloudConsent = $<HTMLInputElement>('st-refs-consent').checked; }
    else if (mode === 'variation') { q.op = 'variation'; q.preferred = 'openai'; q.cloudConsent = $<HTMLInputElement>('st-edit-consent').checked; }
    else {
      const eng = editEngine();
      q.op = eng === 'local' ? mode : mode === 'img2img' ? 'edit' : mode;
      q.mask = mode === 'inpaint'; q.preferred = eng; q.cloudConsent = $<HTMLInputElement>('st-edit-consent').checked;
    }
    try {
      const r = await d.bridge.imageRoute(q);
      if (seq !== routeSeq) return;
      const el = $('st-route');
      el.textContent = (r.engine ? '→ ' : '✕ ') + r.reason + (r.engine && r.upscale ? ` · paints up to ${r.native}px natively; larger sizes are upscaled and labelled` : '');
      el.style.color = r.engine ? '#94a3b8' : '#fda4af';
      el.title = r.considered.map((c) => `${c.ok ? '✓' : '✕'} ${c.id}: ${c.why}`).join('\n');
    } catch { /* preview only */ }
  }

  // ------------------------------------------------------------ stage layout
  function pad() {
    const n = (id: string) => Math.max(0, Math.min(1024, Math.round((Number($<HTMLInputElement>(id).value) || 0) / 8) * 8));
    return { left: n('st-pad-left'), top: n('st-pad-top'), right: n('st-pad-right'), bottom: n('st-pad-bottom') };
  }

  function layout() {
    const edit = mode !== 'txt2img' && mode !== 'references';
    const showRef = edit && !!ref && showing === 'ref';
    const showRes = !!result && (showing === 'result' || !edit);
    $('st-ref-wrap').classList.toggle('hidden', !showRef);
    $('st-result').classList.toggle('hidden', !showRes);
    $('st-result-bar').classList.toggle('hidden', !showRes);
    $('st-result-bar').classList.toggle('flex', showRes);
    const empty = $('st-empty');
    empty.classList.toggle('hidden', showRef || showRes);
    empty.innerHTML = edit
      ? 'Pick a reference picture: click <b>Use</b> under one in History, or <button id="st-pick" class="ghost-btn mt-2">Choose a file…</button><br><span class="text-slate-600">A picked file stays on this PC and is not added to the gallery.</span>'
      : mode === 'references' ? 'Add reference pictures on the left and give each a role, e.g. picture 1 = character, picture 2 = outfit. The result appears here.'
      : 'Your picture appears here. History on the right keeps every picture with the settings it was made with.';
    $('st-pick')?.addEventListener('click', () => { void pickFile(); });
    if (!showRef || !ref) return;
    const stage = $('st-stage');
    const p = mode === 'outpaint' ? pad() : { left: 0, top: 0, right: 0, bottom: 0 };
    const W = ref.w + p.left + p.right, H = ref.h + p.top + p.bottom;
    const k = Math.min((stage.clientWidth - 28) / W, (stage.clientHeight - 28) / H, 1);
    const w = Math.round(ref.w * k), h = Math.round(ref.h * k);
    img.style.width = w + 'px'; img.style.height = h + 'px';
    const wrap = $('st-ref-wrap');
    wrap.style.margin = `${Math.round(p.top * k)}px ${Math.round(p.right * k)}px ${Math.round(p.bottom * k)}px ${Math.round(p.left * k)}px`;
    const frame = $('st-pad-frame');
    frame.classList.toggle('hidden', mode !== 'outpaint');
    Object.assign(frame.style, { left: -Math.round(p.left * k) + 'px', top: -Math.round(p.top * k) + 'px', width: Math.round(W * k) + 'px', height: Math.round(H * k) + 'px' });
    view.classList.toggle('hidden', mode !== 'inpaint');
    if (view.width !== w || view.height !== h) { view.width = w; view.height = h; redrawView(); }
    if (mode === 'outpaint') $('st-status').textContent = `New canvas ${W}×${H} px (picture ${ref.w}×${ref.h} + ${p.left}/${p.top}/${p.right}/${p.bottom} px).`;
  }

  // ------------------------------------------------------------ mask painting
  function resetMask() {
    if (!ref) return;
    const k = Math.min(1, MASK_MAX / Math.max(ref.w, ref.h));
    maskBmp.width = Math.round(ref.w * k); maskBmp.height = Math.round(ref.h * k);
    const c = maskBmp.getContext('2d')!;
    c.fillStyle = '#000'; c.fillRect(0, 0, maskBmp.width, maskBmp.height);
    maskDirty = false;
    redrawView();
  }
  function redrawView() {
    const v = view.getContext('2d')!;
    v.clearRect(0, 0, view.width, view.height);
    if (!maskBmp.width) return;
    // tint the white mask red for display
    v.save(); v.globalAlpha = 0.5; v.drawImage(maskBmp, 0, 0, view.width, view.height);
    v.globalCompositeOperation = 'source-in'; v.globalAlpha = 1; v.fillStyle = 'rgba(244,63,94,0.55)'; v.fillRect(0, 0, view.width, view.height); v.restore();
  }
  let painting = false; let last: [number, number] | null = null;
  function stroke(x: number, y: number) {
    const sx = maskBmp.width / view.width, sy = maskBmp.height / view.height;
    const r = Number($<HTMLInputElement>('st-brush').value) / 2;
    const c = maskBmp.getContext('2d')!;
    c.save();
    c.strokeStyle = c.fillStyle = erase ? '#000' : '#fff';
    c.lineCap = 'round'; c.lineJoin = 'round'; c.lineWidth = r * 2 * sx;
    c.shadowColor = erase ? '#000' : '#fff'; c.shadowBlur = r * 0.35 * sx; // soft edge blends the repaint into the picture
    c.beginPath();
    const [px, py] = last ?? [x, y];
    c.moveTo(px * sx, py * sy); c.lineTo(x * sx, y * sy); c.stroke();
    c.restore();
    last = [x, y]; maskDirty = true;
    redrawView();
  }
  const pos = (e: PointerEvent): [number, number] => { const r = view.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  view.addEventListener('pointerdown', (e) => { painting = true; last = null; view.setPointerCapture(e.pointerId); stroke(...pos(e)); });
  view.addEventListener('pointermove', (e) => { if (painting) stroke(...pos(e)); });
  view.addEventListener('pointerup', () => { painting = false; last = null; });
  view.addEventListener('pointercancel', () => { painting = false; last = null; });

  // ------------------------------------------------------------ reference picture
  function setRef(r: NonNullable<typeof ref>) {
    ref = r;
    editConsentReset(); // a new picture needs a new OK
    img.onload = () => { if (!ref) return; ref.w = img.naturalWidth || ref.w; ref.h = img.naturalHeight || ref.h; resetMask(); showing = 'ref'; layout(); };
    img.src = r.url;
    if (mode === 'txt2img') setMode('img2img');
  }
  // In-app picker: folders are listed by the main process, which never shows or enters an excluded folder,
  // and the chosen file is checked and copied there. The native Windows dialog is not used.
  const pk = { dir: '' };
  async function pkGo(dir: string) {
    const r = await d.bridge.refBrowse(dir).catch((e: any) => ({ ok: false, message: String(e?.message ?? e) } as any));
    if (!r.ok) { d.toast(r.message ?? 'That folder could not be opened.'); return; }
    pk.dir = r.dir;
    $('pk-dir').textContent = r.dir + (r.truncated ? '  (first 600 items)' : '');
    ($('pk-up') as HTMLButtonElement).disabled = !r.parent;
    ($('pk-up') as HTMLButtonElement).dataset.path = r.parent ?? '';
    const list = $('pk-list');
    list.innerHTML = r.entries.length
      ? r.entries.map((e: { name: string; path: string; kind: string; bytes?: number }) => `<button data-path="${d.esc(e.path)}" data-name="${d.esc(e.name)}" data-kind="${e.kind}" class="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-slate-300 hover:bg-cyan-400/10"><span>${e.kind === 'dir' ? '📁' : '🖼'}</span><span class="truncate">${d.esc(e.name)}</span>${e.bytes != null ? `<span class="ml-auto font-mono text-[10px] text-slate-500">${(e.bytes / 1048576).toFixed(1)} MB</span>` : ''}</button>`).join('')
      : '<div class="p-3 text-[12px] text-slate-500">No folders or pictures here.</div>';
    list.querySelectorAll<HTMLButtonElement>('[data-path]').forEach((b) => b.addEventListener('click', () => { if (b.dataset.kind === 'dir') void pkGo(b.dataset.path!); else void pkChoose(b.dataset.path!); }));
  }
  async function pkChoose(file: string) {
    const r = await d.bridge.refPick(file).catch((e: any) => ({ ok: false, message: String(e?.message ?? e) } as any));
    if (!r.ok) { d.toast(r.message || 'That picture could not be used.'); return; }
    $('picker').classList.add('hidden');
    if (pkTarget === 'multi') { refs.push({ refId: r.ref!, url: r.url!, label: r.label ?? 'picture', roles: [refs.length === 0 ? 'character' : refs.length === 1 ? 'outfit' : 'general'] }); renderRefs(); return; }
    setRef({ refId: r.ref, url: r.url!, w: r.width ?? 0, h: r.height ?? 0, label: r.label ?? 'picture' });
  }
  async function pickFile(target: 'single' | 'multi' = 'single') {
    pkTarget = target;
    $('picker').classList.remove('hidden');
    const roots = await d.bridge.refRoots().catch(() => [] as { label: string; path: string }[]);
    const el = $('pk-roots');
    el.innerHTML = roots.map((r, i) => `<button data-i="${i}" class="toggle">${d.esc(r.label)}</button>`).join('');
    el.querySelectorAll<HTMLButtonElement>('[data-i]').forEach((b) => b.addEventListener('click', () => void pkGo(roots[Number(b.dataset.i)].path)));
    if (pk.dir) await pkGo(pk.dir); else if (roots[0]) await pkGo(roots[0].path);
  }
  $('pk-up').addEventListener('click', () => { const p = ($('pk-up') as HTMLButtonElement).dataset.path; if (p) void pkGo(p); });
  $('pk-close').addEventListener('click', () => $('picker').classList.add('hidden'));
  (window as any).__pkGo = pkGo; // capture-mode verification navigates the picker to its own test folder

  // ------------------------------------------------------------ references mode
  const ROLES: [string, string][] = [['character', 'Character'], ['face', 'Face'], ['hair', 'Hair'], ['outfit', 'Outfit'], ['accessories', 'Accessories'], ['background', 'Background'], ['pose', 'Pose'], ['composition', 'Composition'], ['lighting', 'Lighting'], ['palette', 'Palette'], ['style', 'Style'], ['environment', 'Environment'], ['general', 'General']];
  function renderRefs() {
    const list = $('st-refs-list');
    list.innerHTML = refs.length ? refs.map((r, i) => `<div class="rounded-lg border border-slate-700/50 p-1"><div class="flex items-center gap-2"><img src="${d.esc(r.url)}" alt="" class="h-10 w-10 rounded object-cover" /><span class="w-6 text-center font-mono text-[11px] text-slate-500">${i + 1}</span><div class="flex flex-1 flex-wrap gap-1">${ROLES.map(([v, l]) => `<button data-chip="${i}:${v}" class="rounded border px-1 text-[10px] ${r.roles.includes(v) ? 'border-cyan-300/70 text-cyan-200' : 'border-slate-700 text-slate-500'}">${l}</button>`).join('')}</div><button data-an="${i}" class="ghost-btn text-[10px]" title="Describe what this picture shows for its roles, with the local vision model (nothing uploaded)">Analyze</button><button data-del="${i}" class="icon-btn" title="Remove">✕</button></div>${r.note ? `<div class="mt-1 whitespace-pre-wrap text-[10px] text-slate-400">${d.esc(r.note)}</div>` : ''}</div>`).join('') : '<div class="text-[11px] text-slate-500">No pictures yet.</div>';
    list.querySelectorAll<HTMLButtonElement>('[data-chip]').forEach((b) => b.addEventListener('click', () => {
      const [i, v] = b.dataset.chip!.split(':'); const r = refs[Number(i)];
      r.roles = r.roles.includes(v) ? r.roles.filter((x) => x !== v) : [...r.roles.filter((x) => x !== 'general'), v];
      if (!r.roles.length) r.roles = ['general'];
      renderRefs();
    }));
    list.querySelectorAll<HTMLButtonElement>('[data-an]').forEach((b) => b.addEventListener('click', async () => {
      const r = refs[Number(b.dataset.an)]; b.disabled = true; r.note = 'Analyzing with the local vision model…'; renderRefs();
      const a = await d.bridge.refAnalyze(r.refId, r.roles).catch((e) => ({ ok: false, text: String(e?.message ?? e) }));
      r.note = (a.ok ? `Local vision (${(a as any).model ?? 'model'}) sees — for checking only; generation uses the picture itself:\n` : '') + a.text; renderRefs();
    }));
    list.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((b) => b.addEventListener('click', () => { refs.splice(Number(b.dataset.del), 1); renderRefs(); }));
    ($('st-refs-add') as HTMLButtonElement).disabled = refs.length >= 4;
    const keys = d.settings()?.mediaKeys ?? {};
    const sel = $<HTMLSelectElement>('st-refs-provider');
    const cur = sel.value;
    const opts: [string, string][] = [['local', 'This PC (ComfyUI + IP-Adapter, nothing uploaded)'], ...([['openai', 'OpenAI (gpt-image)'], ['gemini', 'Google Gemini (image)']] as [string, string][]).filter(([k]) => keys[k])];
    sel.innerHTML = opts.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
    if (opts.some(([v]) => v === cur)) sel.value = cur;
    const cloud = sel.value !== 'local';
    $('st-refs-consent-row').classList.toggle('hidden', !cloud);
    $('st-refs-consent-row').classList.toggle('flex', cloud);
    $('st-refs-consent-text').textContent = `Send ${refs.length || 'these'} picture${refs.length === 1 ? '' : 's'} to ${sel.selectedOptions[0]?.text.replace(/ \(.*/, '') ?? 'the provider'} for this request`;
    $<HTMLInputElement>('st-refs-consent').checked = false; // consent is per request and per set of pictures
    void updateRoute();
  }
  async function checkConditioning() {
    const el = $('st-cond'); el.classList.remove('hidden'); el.textContent = 'Asking ComfyUI…';
    const c = await d.bridge.imageConditioning().catch((e) => null);
    if (!c) { el.textContent = 'Could not check.'; return; }
    const have = [c.ipadapterModels.length ? `IP-Adapter: ${c.ipadapterModels.join(', ')}` : '', c.clipVisionModels.length ? `CLIP-vision: ${c.clipVisionModels.join(', ')}` : '', c.controlnetModels.length ? `ControlNet: ${c.controlnetModels.join(', ')}` : ''].filter(Boolean);
    el.innerHTML = `<div class="${c.refsSupported ? 'text-emerald-300' : 'text-amber-200'}">${c.refsSupported ? 'Local reference pictures are ready.' : 'Local reference pictures are not available yet.'}</div>`
      + (have.length ? `<div>Installed: ${d.esc(have.join(' · '))}</div>` : '')
      + (c.missing.length ? `<div>Missing: ${d.esc(c.missing.join('; '))}</div>` : '')
      + (c.refsSupported ? `<div>Face role: ${c.faceSupported ? 'IP-Adapter Plus Face' : 'general IP-Adapter Plus (Plus Face not installed)'} · Pose role: ${c.poseSupported ? d.esc(`OpenPose ControlNet (${c.poseControlnet})`) : 'not available — ' + d.esc((c.missingPose ?? []).join('; '))}</div>` : '')
      + (c.refsSupported ? '' : `<div class="mt-1 text-slate-300">What would be installed (nothing is downloaded unless you say so):</div><ul class="list-disc pl-4">${c.manifest.map((m) => `<li>${d.esc(m.what)} — ${d.esc(m.approxSize)}, ${d.esc(m.licence)}, into ${d.esc(m.folder)}<br><span class="text-slate-500">${d.esc(m.source)}</span></li>`).join('')}</ul><div class="mt-1 text-slate-500">${d.esc(c.vramNote)}</div><div class="mt-1 text-slate-300">To install them, ask Sammy (“install the IP-Adapter models”) and approve the download, or place the files in those folders yourself.</div>`);
    void updateRoute();
  }
  $('st-cond-check').addEventListener('click', checkConditioning);
  $('st-refs-add').addEventListener('click', () => { if (refs.length < 4) void pickFile('multi'); });
  $('st-refs-provider').addEventListener('change', renderRefs);
  $('st-refs-consent').addEventListener('change', () => void updateRoute());
  $('st-edit-engine').addEventListener('change', () => { editConsentReset(); void updateRoute(); });
  $('st-edit-consent').addEventListener('change', () => void updateRoute());
  $('st-engine-pref').addEventListener('change', () => void updateRoute());

  // ------------------------------------------------------------ history
  async function loadHistory() {
    const items = await d.bridge.studioHistory().catch(() => [] as MediaItem[]);
    const el = $('st-history');
    if (!items.length) { el.innerHTML = '<div class="col-span-2 text-[12px] text-slate-500">No pictures yet.</div>'; return; }
    el.innerHTML = items.map((m, i) => {
      const p = m.params;
      const tip = [m.prompt, m.engine, m.width && m.height ? `${m.width}×${m.height}` : '', p?.mode, p?.sampler, p?.steps ? `${p.steps} steps` : '', p?.cfg ? `CFG ${p.cfg}` : '', p?.seed != null ? `seed ${p.seed}` : ''].filter(Boolean).join(' · ');
      return `<div class="st-hist group relative overflow-hidden rounded-lg border border-slate-700/50 bg-black/30" title="${d.esc(tip)}">
        <img src="${d.esc(m.url)}" alt="" loading="lazy" class="aspect-square w-full object-cover" data-i="${i}" />
        <div class="flex text-[10px]"><button data-reuse="${i}" class="flex-1 py-1 text-slate-400 hover:bg-cyan-400/10 hover:text-cyan-200" title="Load its prompt and settings">Reuse</button><button data-ref="${i}" class="flex-1 py-1 text-slate-400 hover:bg-cyan-400/10 hover:text-cyan-200" title="Edit this picture (img2img / inpaint / outpaint)">Use</button></div></div>`;
    }).join('');
    el.querySelectorAll<HTMLButtonElement>('[data-reuse]').forEach((b) => b.addEventListener('click', () => reuse(items[Number(b.dataset.reuse)])));
    el.querySelectorAll<HTMLButtonElement>('[data-ref]').forEach((b) => b.addEventListener('click', () => { const m = items[Number(b.dataset.ref)]; setRef({ file: m.file, url: m.url, w: m.width ?? 0, h: m.height ?? 0, label: m.file }); }));
    el.querySelectorAll<HTMLImageElement>('img[data-i]').forEach((im) => im.addEventListener('click', () => { result = items[Number(im.dataset.i)]; showResult(); }));
  }

  function reuse(m: MediaItem) {
    const p = m.params ?? {};
    const set = (id: string, v: unknown) => { ($<HTMLInputElement>(id)).value = v == null ? '' : String(v); };
    set('st-prompt', m.prompt.replace(/ \((restyled|inpainted|outpainted)\)$/, ''));
    set('st-negative', p.negative ?? ''); set('st-sampler', p.sampler ?? ''); set('st-scheduler', p.scheduler ?? '');
    set('st-steps', p.steps ?? ''); set('st-cfg', p.cfg ?? ''); set('st-seed', p.seed ?? '');
    if (p.aspect && [...$<HTMLSelectElement>('st-aspect').options].some((o) => o.value === p.aspect)) set('st-aspect', p.aspect);
    if (p.quality) set('st-quality', p.quality);
    if (p.strength != null) { set('st-strength', p.strength); strengthLabel(); }
    if (p.pad) { set('st-pad-left', p.pad.left); set('st-pad-top', p.pad.top); set('st-pad-right', p.pad.right); set('st-pad-bottom', p.pad.bottom); }
    if (p.mode && p.mode !== 'upscale') setMode(p.mode as Mode);
    d.toast('Loaded its prompt and settings' + (p.seed != null ? ` (seed ${p.seed})` : ''));
  }

  function showResult() {
    if (!result) return;
    const r = $<HTMLImageElement>('st-result');
    r.src = result.url;
    $('st-result-info').textContent = `${result.engine}${result.width && result.height ? ` · ${result.width}×${result.height}` : ''}${result.params?.seed != null ? ` · seed ${result.params.seed}` : ''}`;
    showing = 'result';
    layout();
  }

  // ------------------------------------------------------------ generate
  function setBusy(b: boolean) {
    busy = b;
    ($<HTMLButtonElement>('st-go')).disabled = b;
    $('st-cancel').classList.toggle('hidden', !b);
    if (!b) { $('st-progress').classList.add('hidden'); $('st-progress-bar').style.width = '0'; $('st-progress-text').textContent = ''; }
  }
  /** Engine progress: a bar when the engine reports steps, otherwise elapsed time only (no invented percentage). */
  function progress(p: { engine?: string; elapsedS?: number; step?: number; steps?: number; percent?: number; etaS?: number }) {
    if (!busy || !p) return;
    $('st-progress').classList.remove('hidden');
    const pct = Number.isFinite(p.percent) ? Math.max(0, Math.min(100, Number(p.percent))) : null;
    $('st-progress-bar').style.width = pct == null ? '0' : pct + '%';
    const parts = [p.engine ?? 'Engine'];
    if (p.step != null && p.steps) parts.push(`step ${p.step}/${p.steps}`);
    if (pct != null) parts.push(`${pct} %`);
    parts.push(`${p.elapsedS ?? 0} s`);
    if (p.etaS) parts.push(`about ${p.etaS} s left`);
    $('st-progress-text').textContent = parts.join(' · ');
  }

  async function go() {
    if (busy) return;
    const prompt = $<HTMLTextAreaElement>('st-prompt').value.trim();
    if (prompt.length < 2 && mode !== 'variation') return d.toast('Describe the picture first.');
    const num = (id: string) => { const v = $<HTMLInputElement>(id).value.trim(); return v === '' ? '' : Number(v); };
    const req: StudioRequest = {
      mode, prompt, negative: $<HTMLTextAreaElement>('st-negative').value.trim() || undefined,
      sampler: $<HTMLSelectElement>('st-sampler').value || undefined, scheduler: $<HTMLSelectElement>('st-scheduler').value || undefined,
      steps: num('st-steps'), cfg: num('st-cfg'), seed: num('st-seed'),
      quality: $<HTMLSelectElement>('st-quality').value, profile: $<HTMLSelectElement>('st-profile').value || undefined,
    };
    if (mode === 'references') {
      if (!refs.length) return d.toast('Add at least one reference picture.');
      const provider = $<HTMLSelectElement>('st-refs-provider').value as 'openai' | 'gemini' | 'local';
      if (provider !== 'local' && !$<HTMLInputElement>('st-refs-consent').checked) return d.toast('Tick "Send these pictures" to allow the upload for this request.');
      req.refs = refs.map((r) => ({ ref: r.refId, roles: r.roles })); req.provider = provider; req.cloudConsent = provider !== 'local'; req.aspect = $<HTMLSelectElement>('st-aspect').value;
    } else if (mode === 'txt2img') { req.aspect = $<HTMLSelectElement>('st-aspect').value; req.engine = ($<HTMLSelectElement>('st-engine-pref').value || undefined) as StudioRequest['engine']; }
    else {
      if (!ref) return d.toast('Pick a reference picture first.');
      if (ref.file) req.file = ref.file; else req.ref = ref.refId;
      const eng = editEngine();
      if (eng !== 'local') {
        if (!$<HTMLInputElement>('st-edit-consent').checked) return d.toast('Tick "Send this picture" to allow the upload for this request.');
        if (mode === 'inpaint' && eng === 'gemini') return d.toast('Gemini cannot use a painted mask. Choose OpenAI or This PC for inpainting.');
        req.editEngine = mode === 'variation' ? undefined : eng; req.cloudConsent = true;
      }
      req.strength = Number($<HTMLInputElement>('st-strength').value);
      if (mode === 'inpaint') { if (!maskDirty) return d.toast('Paint over the part to change first.'); req.mask = maskBmp.toDataURL('image/png'); }
      if (mode === 'outpaint') { const p = pad(); if (!(p.left + p.top + p.right + p.bottom)) return d.toast('Set how far to extend (left / top / right / bottom).'); req.pad = p; }
    }
    setBusy(true);
    $('st-status').textContent = 'Working…';
    try {
      const r = await d.bridge.studioGenerate(req);
      if (mode === 'references') $<HTMLInputElement>('st-refs-consent').checked = false; // ask again next time
      editConsentReset(); void updateRoute();
      $('st-status').textContent = r.message;
      if (r.ok && r.item) { result = r.item; showResult(); loadHistory(); }
      else if (!r.ok) d.toast(r.message.slice(0, 160));
    } catch (e: any) { $('st-status').textContent = String(e?.message ?? e); }
    finally { setBusy(false); }
  }

  // ------------------------------------------------------------ wiring
  document.querySelectorAll<HTMLButtonElement>('#studio-modes button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode as Mode)));
  $('st-go').addEventListener('click', go);
  $('st-cancel').addEventListener('click', () => { d.bridge.studioCancel(); $('st-status').textContent = 'Cancelling…'; });
  $('st-seed-rand').addEventListener('click', () => { $<HTMLInputElement>('st-seed').value = String(Math.floor(Math.random() * 2 ** 31)); });
  $('st-strength').addEventListener('input', strengthLabel);
  $('st-clear').addEventListener('click', resetMask);
  $('st-erase').addEventListener('click', () => { erase = !erase; $('st-erase').classList.toggle('text-amber-300', erase); $('st-erase').textContent = erase ? 'Brush' : 'Eraser'; });
  ['st-pad-left', 'st-pad-top', 'st-pad-right', 'st-pad-bottom'].forEach((id) => $(id).addEventListener('input', layout));
  $('st-hist-refresh').addEventListener('click', loadHistory);
  $('st-use-ref').addEventListener('click', () => { if (result) setRef({ file: result.file, url: result.url, w: result.width ?? 0, h: result.height ?? 0, label: result.file }); });
  $('st-open').addEventListener('click', () => { if (result) d.bridge.openMedia(result.file, false); });
  $('st-reveal').addEventListener('click', () => { if (result) d.bridge.openMedia(result.file, true); });
  $('btn-studio-close').addEventListener('click', close);
  $('studio').addEventListener('mousedown', (e) => { if (e.target === $('studio')) close(); });
  window.addEventListener('resize', () => { if (isOpen()) layout(); });

  function open() {
    const s = d.settings();
    if (s && !$<HTMLTextAreaElement>('st-negative').value) $<HTMLTextAreaElement>('st-negative').value = s.media.negativePrompt ?? '';
    if (s) $<HTMLSelectElement>('st-quality').value = s.media.quality ?? 'standard';
    if (s && [...$<HTMLSelectElement>('st-aspect').options].some((o) => o.value === s.media.aspect)) $<HTMLSelectElement>('st-aspect').value = s.media.aspect;
    $('studio').classList.remove('hidden');
    engineLine(); setMode(mode); loadHistory();
    setTimeout(layout, 30);
    $<HTMLTextAreaElement>('st-prompt').focus();
  }
  function close() { $('studio').classList.add('hidden'); }
  function isOpen() { return !$('studio').classList.contains('hidden'); }

  return {
    open, close, isOpen,
    refresh: engineLine,
    /** progress lines from the main process */
    status: (t: string) => { if (busy && t) $('st-status').textContent = t; },
    progress,
  };
}
