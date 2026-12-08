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
    const edit = m !== 'txt2img';
    document.querySelectorAll<HTMLElement>('.st-t2i').forEach((e) => e.classList.toggle('hidden', edit));
    document.querySelector('.st-edit')!.classList.toggle('hidden', !edit);
    document.querySelector('.st-inpaint')!.classList.toggle('hidden', m !== 'inpaint');
    document.querySelector('.st-outpaint')!.classList.toggle('hidden', m !== 'outpaint');
    document.querySelector('.st-strength')!.classList.toggle('hidden', m === 'outpaint');
    const sv = $<HTMLInputElement>('st-strength');
    if (m === 'inpaint' && Number(sv.value) < 0.6) sv.value = '0.85';
    if (m === 'img2img' && Number(sv.value) > 0.8) sv.value = '0.45';
    strengthLabel();
    $('st-go').textContent = m === 'txt2img' ? 'Generate' : m === 'img2img' ? 'Re-paint' : m === 'inpaint' ? 'Inpaint' : 'Outpaint';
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
    $('st-local-note').textContent = mode === 'txt2img' ? 'Sampler, steps and CFG apply to local engines; cloud engines ignore them.' : 'Edits run on the local engine only — nothing is uploaded.';
  }

  // ------------------------------------------------------------ stage layout
  function pad() {
    const n = (id: string) => Math.max(0, Math.min(1024, Math.round((Number($<HTMLInputElement>(id).value) || 0) / 8) * 8));
    return { left: n('st-pad-left'), top: n('st-pad-top'), right: n('st-pad-right'), bottom: n('st-pad-bottom') };
  }

  function layout() {
    const edit = mode !== 'txt2img';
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
    img.onload = () => { if (!ref) return; ref.w = img.naturalWidth || ref.w; ref.h = img.naturalHeight || ref.h; resetMask(); showing = 'ref'; layout(); };
    img.src = r.url;
    if (mode === 'txt2img') setMode('img2img');
  }
  // The main process opens the picker and reads the file, so the privacy exclusion list is enforced there, not here.
  async function pickFile() {
    const r = await d.bridge.pickReference().catch((e: any) => ({ ok: false, message: String(e?.message ?? e) } as { ok: boolean; message: string; canceled?: boolean; ref?: string; url?: string; label?: string; width?: number; height?: number }));
    if (!r.ok) { if (!r.canceled && r.message) d.toast(r.message); return; }
    setRef({ refId: r.ref, url: r.url!, w: r.width ?? 0, h: r.height ?? 0, label: r.label ?? 'picture' });
  }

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
  }

  async function go() {
    if (busy) return;
    const prompt = $<HTMLTextAreaElement>('st-prompt').value.trim();
    if (prompt.length < 2) return d.toast('Describe the picture first.');
    const num = (id: string) => { const v = $<HTMLInputElement>(id).value.trim(); return v === '' ? '' : Number(v); };
    const req: StudioRequest = {
      mode, prompt, negative: $<HTMLTextAreaElement>('st-negative').value.trim() || undefined,
      sampler: $<HTMLSelectElement>('st-sampler').value || undefined, scheduler: $<HTMLSelectElement>('st-scheduler').value || undefined,
      steps: num('st-steps'), cfg: num('st-cfg'), seed: num('st-seed'),
      quality: $<HTMLSelectElement>('st-quality').value, profile: $<HTMLSelectElement>('st-profile').value || undefined,
    };
    if (mode === 'txt2img') { req.aspect = $<HTMLSelectElement>('st-aspect').value; req.engine = ($<HTMLSelectElement>('st-engine-pref').value || undefined) as StudioRequest['engine']; }
    else {
      if (!ref) return d.toast('Pick a reference picture first.');
      if (ref.file) req.file = ref.file; else req.ref = ref.refId;
      req.strength = Number($<HTMLInputElement>('st-strength').value);
      if (mode === 'inpaint') { if (!maskDirty) return d.toast('Paint over the part to change first.'); req.mask = maskBmp.toDataURL('image/png'); }
      if (mode === 'outpaint') { const p = pad(); if (!(p.left + p.top + p.right + p.bottom)) return d.toast('Set how far to extend (left / top / right / bottom).'); req.pad = p; }
    }
    setBusy(true);
    $('st-status').textContent = 'Working…';
    try {
      const r = await d.bridge.studioGenerate(req);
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
    status: (t: string) => { if (busy) $('st-status').textContent = t; },
  };
}
