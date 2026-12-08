// Local reference conditioning for ComfyUI: detect IP-Adapter / CLIP-vision / ControlNet support from the running
// server's /object_info, describe what is missing (with sources, licences and approximate sizes) and build an
// IP-Adapter reference graph from the node specs the server reports. Nothing here downloads or installs anything:
// the manifest is shown to the user, who must authorise any download.
import type { ImageRequest, MediaResult } from './common';
import { comboOptions, comfyTxt2ImgGraph, comfyCheckpoints, comfyUpload, comfyRun } from './local';

export interface ConditioningSupport {
  /** IP-Adapter custom nodes present (ComfyUI_IPAdapter_plus or compatible). */
  ipadapterNodes: string[];
  ipadapterModels: string[];
  clipVisionModels: string[];
  controlnetModels: string[];
  /** All the parts for reference pictures are present. */
  refsSupported: boolean;
  missing: string[];
}

/** Parse ComfyUI /object_info into what reference conditioning can use. Pure (unit-tested). */
export function parseConditioning(info: any): ConditioningSupport {
  const nodes = Object.keys(info ?? {});
  const ipadapterNodes = nodes.filter((n) => /^IPAdapter/i.test(n));
  const ipadapterModels = comboOptions(info?.IPAdapterModelLoader?.input?.required?.ipadapter_file);
  const clipVisionModels = comboOptions(info?.CLIPVisionLoader?.input?.required?.clip_name);
  const controlnetModels = comboOptions(info?.ControlNetLoader?.input?.required?.control_net_name);
  const hasUnified = nodes.includes('IPAdapterUnifiedLoader') && nodes.includes('IPAdapterAdvanced');
  const missing: string[] = [];
  if (!hasUnified) missing.push('IP-Adapter nodes (ComfyUI_IPAdapter_plus)');
  if (!ipadapterModels.length) missing.push('an IP-Adapter model (models/ipadapter)');
  if (!clipVisionModels.length) missing.push('a CLIP-vision image encoder (models/clip_vision)');
  return { ipadapterNodes, ipadapterModels, clipVisionModels, controlnetModels, refsSupported: !missing.length, missing };
}

export async function detectConditioning(url: string, fetchImpl: typeof fetch = fetch): Promise<ConditioningSupport & { reachable: boolean }> {
  try {
    const r = await fetchImpl(url.replace(/\/+$/, '') + '/object_info', { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(String(r.status));
    return { reachable: true, ...parseConditioning(await r.json()) };
  } catch {
    return { reachable: false, ...parseConditioning({}), missing: ['ComfyUI is not running, so its nodes could not be checked'] };
  }
}

/**
 * What a user would install for local reference pictures. Shown for authorisation only — never fetched automatically.
 * Sizes are approximate and must be confirmed on the download page before anything is fetched.
 */
export interface ManifestItem { id: string; what: string; source: string; licence: string; approxSize: string; folder: string; needed: 'references' | 'pose/composition' }
export const CONDITIONING_MANIFEST: ManifestItem[] = [
  { id: 'ipadapter-nodes', what: 'ComfyUI_IPAdapter_plus custom nodes', source: 'https://github.com/cubiq/ComfyUI_IPAdapter_plus', licence: 'GPL-3.0', approxSize: '< 1 MB', folder: 'ComfyUI/custom_nodes', needed: 'references' },
  { id: 'ipadapter-plus-sd15', what: 'IP-Adapter Plus for SD 1.5 (matches the installed DreamShaper 8)', source: 'https://huggingface.co/h94/IP-Adapter (models/ip-adapter-plus_sd15.safetensors)', licence: 'Apache-2.0', approxSize: '≈ 100 MB', folder: 'ComfyUI/models/ipadapter', needed: 'references' },
  { id: 'ipadapter-plus-face-sd15', what: 'IP-Adapter Plus Face for SD 1.5 (face/appearance role)', source: 'https://huggingface.co/h94/IP-Adapter (models/ip-adapter-plus-face_sd15.safetensors)', licence: 'Apache-2.0', approxSize: '≈ 100 MB', folder: 'ComfyUI/models/ipadapter', needed: 'references' },
  { id: 'clip-vision-vit-h', what: 'CLIP ViT-H/14 image encoder used by the SD 1.5 IP-Adapters', source: 'https://huggingface.co/h94/IP-Adapter (models/image_encoder/model.safetensors)', licence: 'Apache-2.0 (repository)', approxSize: '≈ 2.5 GB', folder: 'ComfyUI/models/clip_vision', needed: 'references' },
  { id: 'controlnet-openpose-sd15', what: 'ControlNet 1.1 OpenPose for SD 1.5 (pose role)', source: 'https://huggingface.co/lllyasviel/ControlNet-v1-1 (control_v11p_sd15_openpose.pth)', licence: 'OpenRAIL', approxSize: '≈ 1.4 GB', folder: 'ComfyUI/models/controlnet', needed: 'pose/composition' },
  { id: 'controlnet-aux', what: 'comfyui_controlnet_aux preprocessors (pose / edge detection from a picture)', source: 'https://github.com/Fannovel16/comfyui_controlnet_aux', licence: 'Apache-2.0', approxSize: '< 50 MB (+ preprocessor weights on first use)', folder: 'ComfyUI/custom_nodes', needed: 'pose/composition' },
];
/** Rough VRAM note for this class of card; not measured on this PC until the parts are installed. */
export const CONDITIONING_VRAM_NOTE = 'SD 1.5 + IP-Adapter Plus is expected to fit a 4 GB card at 512–768 px with low-VRAM settings; this has not been measured on this PC because the parts are not installed.';

/** Weight per role: identity roles lean harder on the picture, mood roles lighter. */
export function roleWeight(roles: string[]): number {
  if (roles.some((r) => ['character', 'face', 'hair'].includes(r))) return 0.85;
  if (roles.some((r) => ['outfit', 'accessories', 'style'].includes(r))) return 0.7;
  return 0.55;
}

/** Defaults for a node's widget inputs, read from its /object_info spec. */
function widgetDefaults(spec: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, def] of Object.entries<any>(spec?.input?.required ?? {})) {
    if (!Array.isArray(def)) continue;
    const opts = comboOptions(def);
    if (opts.length) out[name] = opts[0];
    else if (def[1] && 'default' in def[1]) out[name] = def[1].default;
  }
  return out;
}

/**
 * Text-to-image graph with one IP-Adapter pass per reference picture, chained on the model.
 * Link inputs are matched by type from the server's own specs; widget values use the server's defaults,
 * with weight set per role. Throws if the server lacks the nodes (callers check parseConditioning first).
 */
export function comfyReferenceGraph(info: any, ckpt: string, r: ImageRequest, refs: { uploaded: string; roles: string[] }[]) {
  const loader = info?.IPAdapterUnifiedLoader, apply = info?.IPAdapterAdvanced;
  if (!loader || !apply) throw new Error('IP-Adapter nodes are not installed in ComfyUI.');
  const g: any = comfyTxt2ImgGraph(ckpt, r);
  const linkFor = (spec: any, type: string) => Object.entries<any>(spec?.input?.required ?? {}).find(([, d]) => Array.isArray(d) && d[0] === type)?.[0];
  const lModel = linkFor(loader, 'MODEL');
  if (!lModel) throw new Error('Unexpected IPAdapterUnifiedLoader inputs.');
  const loaderOut: string[] = loader.output ?? [];
  const outIdx = (t: string) => Math.max(0, loaderOut.indexOf(t));
  g['20'] = { class_type: 'IPAdapterUnifiedLoader', inputs: { ...widgetDefaults(loader), [lModel]: ['4', 0] } };
  const presets = comboOptions(loader.input.required.preset);
  const plus = presets.find((p) => /^PLUS \(/i.test(p));
  if (plus) g['20'].inputs.preset = plus;
  let model: [string, number] = ['20', outIdx('MODEL')];
  refs.forEach((ref, i) => {
    const li = String(30 + i * 2), ai = String(31 + i * 2);
    g[li] = { class_type: 'LoadImage', inputs: { image: ref.uploaded } };
    const inputs: any = { ...widgetDefaults(apply) };
    const m = linkFor(apply, 'MODEL'), ip = linkFor(apply, 'IPADAPTER'), im = linkFor(apply, 'IMAGE');
    if (!m || !ip || !im) throw new Error('Unexpected IPAdapterAdvanced inputs.');
    inputs[m] = model; inputs[ip] = ['20', outIdx('IPADAPTER')]; inputs[im] = [li, 0];
    if ('weight' in inputs) inputs.weight = roleWeight(ref.roles);
    g[ai] = { class_type: 'IPAdapterAdvanced', inputs };
    model = [ai, 0];
  });
  g['3'].inputs.model = model;
  return g;
}

/** Generate on the local ComfyUI with IP-Adapter, one pass per reference picture. Nothing leaves the PC. */
export async function comfyReferenceImage(url: string, r: ImageRequest, refs: { buf: Buffer; ext: string; roles: string[] }[], o: { checkpoint?: string; signal?: AbortSignal; fetchImpl?: typeof fetch } = {}): Promise<MediaResult & { support: ConditioningSupport }> {
  const base = url.replace(/\/+$/, '');
  const info: any = await (await (o.fetchImpl ?? fetch)(base + '/object_info', { signal: o.signal })).json();
  const support = parseConditioning(info);
  if (!support.refsSupported) throw new Error(`Local reference pictures need: ${support.missing.join(', ')}. See Settings → Media Studio → Reference models (nothing is downloaded without your OK).`);
  const ckpts = await comfyCheckpoints(base);
  const ckpt = o.checkpoint && ckpts.includes(o.checkpoint) ? o.checkpoint : ckpts[0];
  if (!ckpt) throw new Error('ComfyUI has no checkpoints.');
  const uploaded: { uploaded: string; roles: string[] }[] = [];
  for (const ref of refs) uploaded.push({ uploaded: await comfyUpload(base, ref.buf, ref.ext, o.signal), roles: ref.roles });
  const graph = comfyReferenceGraph(info, ckpt, r, uploaded);
  const out = await comfyRun(base, graph, 'image', 20 * 60_000, o.signal);
  return { ...out, engine: `ComfyUI · ${ckpt.replace(/\.(safetensors|ckpt)$/i, '')} · IP-Adapter (${refs.length} reference${refs.length > 1 ? 's' : ''})`, width: r.width, height: r.height, method: 'native', native: { width: r.width, height: r.height }, support };
}
