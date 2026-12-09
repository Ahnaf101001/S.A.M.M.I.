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
  /** The IP-Adapter Plus Face preset and model are present (used for the face role). */
  faceSupported: boolean;
  /** OpenPose preprocessor, an OpenPose ControlNet and ControlNetApplyAdvanced are present (used for the pose role). */
  poseSupported: boolean;
  /** The OpenPose ControlNet file the pose role will use, if any. */
  poseControlnet?: string;
  missing: string[];
  /** Parts that only the pose role needs (pose works only when this is empty). */
  missingPose: string[];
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
  const facePreset = comboOptions(info?.IPAdapterUnifiedLoader?.input?.required?.preset).some((p) => /^PLUS FACE/i.test(p));
  const faceSupported = !missing.length && facePreset && ipadapterModels.some((m) => /plus[-_]face/i.test(m));
  const poseControlnet = controlnetModels.find((m) => /openpose/i.test(m));
  const missingPose: string[] = [];
  if (!nodes.includes('OpenposePreprocessor')) missingPose.push('the OpenPose preprocessor (comfyui_controlnet_aux)');
  if (!poseControlnet) missingPose.push('an OpenPose ControlNet (models/controlnet)');
  if (!nodes.includes('ControlNetApplyAdvanced')) missingPose.push('the ControlNetApplyAdvanced node');
  return { ipadapterNodes, ipadapterModels, clipVisionModels, controlnetModels, refsSupported: !missing.length, faceSupported, poseSupported: !missingPose.length, poseControlnet, missing, missingPose };
}

export async function detectConditioning(url: string, fetchImpl: typeof fetch = fetch): Promise<ConditioningSupport & { reachable: boolean }> {
  try {
    const r = await fetchImpl(url.replace(/\/+$/, '') + '/object_info', { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(String(r.status));
    return { reachable: true, ...parseConditioning(await r.json()) };
  } catch {
    const down = ['ComfyUI is not running, so its nodes could not be checked'];
    return { reachable: false, ...parseConditioning({}), missing: down, missingPose: down };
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
/** VRAM note for this class of card (measured on an RTX 3050 Ti 4 GB in v4.6; see Reports/IMAGE_GENERATION_VERIFICATION.md). */
export const CONDITIONING_VRAM_NOTE = 'SD 1.5 + IP-Adapter Plus (+ OpenPose ControlNet) runs on a 4 GB card at 512–768 px with ComfyUI\'s low-VRAM settings; larger sizes are slower because model parts are swapped to system RAM.';

/** Roles that steer only the body position: such a picture goes through OpenPose, not IP-Adapter. */
const POSE_ONLY = new Set(['pose']);
/** Face-identity roles use the IP-Adapter Plus Face model when it is installed. */
const FACE_ROLES = new Set(['face']);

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
 * Text-to-image graph with one IP-Adapter pass per reference picture, chained on the model, and one OpenPose
 * ControlNet pass per picture that carries the pose role.
 * - face (when Plus Face is installed): a second unified loader with the PLUS FACE preset, sharing the first loader's
 *   CLIP-vision encoder through its optional ipadapter input;
 * - pose: OpenposePreprocessor → ControlNetApplyAdvanced on the positive/negative conditioning. A picture whose only
 *   role is pose is not fed to IP-Adapter (that would copy the pose source's look, not just its posture);
 * - every other role: the PLUS preset, weighted per role.
 * Link inputs are matched by type from the server's own specs; widget values use the server's defaults.
 * Throws if the server lacks the nodes (callers check parseConditioning first).
 */
export function comfyReferenceGraph(info: any, ckpt: string, r: ImageRequest, refs: { uploaded: string; roles: string[] }[]) {
  const loader = info?.IPAdapterUnifiedLoader, apply = info?.IPAdapterAdvanced;
  const isPoseOnly = (roles: string[]) => roles.length > 0 && roles.every((x) => POSE_ONLY.has(x));
  if ((!loader || !apply) && (!refs.length || refs.some((ref) => !isPoseOnly(ref.roles)))) throw new Error('IP-Adapter nodes are not installed in ComfyUI.');
  const support = parseConditioning(info);
  const g: any = comfyTxt2ImgGraph(ckpt, r);
  const linkFor = (spec: any, type: string, opt = false) => Object.entries<any>({ ...(spec?.input?.required ?? {}), ...(opt ? spec?.input?.optional ?? {} : {}) }).find(([, d]) => Array.isArray(d) && d[0] === type)?.[0];
  const ipRefs = refs.map((ref, i) => ({ ...ref, i })).filter((ref) => !isPoseOnly(ref.roles));
  const poseRefs = refs.map((ref, i) => ({ ...ref, i })).filter((ref) => ref.roles.includes('pose'));
  if (poseRefs.length && !support.poseSupported) throw new Error(`The pose role needs: ${support.missingPose.join(', ')}.`);
  const useFace = support.faceSupported && ipRefs.some((ref) => ref.roles.some((x) => FACE_ROLES.has(x)));

  let model: [string, number] = ['4', 0];
  const lModel = loader ? linkFor(loader, 'MODEL') : undefined;
  if (ipRefs.length && !lModel) throw new Error('Unexpected IPAdapterUnifiedLoader inputs.');
  const loaderOut: string[] = loader?.output ?? [];
  const outIdx = (t: string) => Math.max(0, loaderOut.indexOf(t));
  const presets = loader ? comboOptions(loader.input.required.preset) : [];
  if (ipRefs.length) {
    // The main (PLUS) loader always exists when any picture goes through IP-Adapter: the face loader borrows its encoder.
    g['20'] = { class_type: 'IPAdapterUnifiedLoader', inputs: { ...widgetDefaults(loader), [lModel!]: ['4', 0] } };
    const plus = presets.find((p) => /^PLUS \(/i.test(p));
    if (plus) g['20'].inputs.preset = plus;
    model = ['20', outIdx('MODEL')];
    if (useFace) {
      const lPipe = linkFor(loader, 'IPADAPTER', true);
      g['21'] = { class_type: 'IPAdapterUnifiedLoader', inputs: { ...widgetDefaults(loader), [lModel!]: ['4', 0], preset: presets.find((p) => /^PLUS FACE/i.test(p)) } };
      if (lPipe) g['21'].inputs[lPipe] = ['20', outIdx('IPADAPTER')];
    }
  }
  const m = linkFor(apply, 'MODEL'), ip = linkFor(apply, 'IPADAPTER'), im = linkFor(apply, 'IMAGE');
  if (ipRefs.length && (!m || !ip || !im)) throw new Error('Unexpected IPAdapterAdvanced inputs.');
  const loaded = new Map<number, string>();
  const loadImage = (ref: { uploaded: string; i: number }) => {
    if (!loaded.has(ref.i)) { const li = String(30 + ref.i * 2); g[li] = { class_type: 'LoadImage', inputs: { image: ref.uploaded } }; loaded.set(ref.i, li); }
    return loaded.get(ref.i)!;
  };
  for (const ref of ipRefs) {
    const li = loadImage(ref), ai = String(31 + ref.i * 2);
    const face = useFace && ref.roles.some((x) => FACE_ROLES.has(x));
    const inputs: any = { ...widgetDefaults(apply) };
    inputs[m!] = model; inputs[ip!] = [face ? '21' : '20', outIdx('IPADAPTER')]; inputs[im!] = [li, 0];
    if ('weight' in inputs) inputs.weight = roleWeight(ref.roles.filter((x) => !POSE_ONLY.has(x)));
    g[ai] = { class_type: 'IPAdapterAdvanced', inputs };
    model = [ai, 0];
  }
  g['3'].inputs.model = model;

  if (poseRefs.length) {
    const pre = info.OpenposePreprocessor, cnApply = info.ControlNetApplyAdvanced;
    g['60'] = { class_type: 'ControlNetLoader', inputs: { control_net_name: support.poseControlnet } };
    let pos: [string, number] = ['6', 0], neg: [string, number] = ['7', 0];
    poseRefs.forEach((ref, k) => {
      const li = loadImage(ref), pi = String(61 + k * 2), ci = String(62 + k * 2);
      const pin: any = { image: [li, 0] };
      const optional = pre?.input?.optional ?? {};
      if ('resolution' in optional || 'resolution' in (pre?.input?.required ?? {})) pin.resolution = Math.min(1024, Math.max(64, Math.round(Math.max(r.width, r.height) / 64) * 64));
      // body + hands; face keypoints off so the pose source's face does not steer the result
      if ('detect_body' in optional) pin.detect_body = 'enable';
      if ('detect_hand' in optional) pin.detect_hand = 'enable';
      if ('detect_face' in optional) pin.detect_face = 'disable';
      g[pi] = { class_type: 'OpenposePreprocessor', inputs: pin };
      const cin: any = { ...widgetDefaults(cnApply) };
      const cp = linkFor(cnApply, 'CONDITIONING') ?? 'positive';
      const reqKeys = Object.entries<any>(cnApply?.input?.required ?? {}).filter(([, d]) => Array.isArray(d) && d[0] === 'CONDITIONING').map(([k]) => k);
      const [kPos, kNeg] = reqKeys.length >= 2 ? reqKeys : [cp, 'negative'];
      cin[kPos] = pos; cin[kNeg] = neg;
      cin[linkFor(cnApply, 'CONTROL_NET') ?? 'control_net'] = ['60', 0];
      cin[linkFor(cnApply, 'IMAGE') ?? 'image'] = [pi, 0];
      if ('strength' in cin) cin.strength = 0.9;
      if (linkFor(cnApply, 'VAE', true)) cin[linkFor(cnApply, 'VAE', true)!] = ['4', 2];
      g[ci] = { class_type: 'ControlNetApplyAdvanced', inputs: cin };
      pos = [ci, 0]; neg = [ci, 1];
    });
    g['3'].inputs.positive = pos; g['3'].inputs.negative = neg;
  }
  return g;
}

/** Generate on the local ComfyUI with IP-Adapter, one pass per reference picture. Nothing leaves the PC. */
export async function comfyReferenceImage(url: string, r: ImageRequest, refs: { buf: Buffer; ext: string; roles: string[] }[], o: { checkpoint?: string; signal?: AbortSignal; fetchImpl?: typeof fetch } = {}): Promise<MediaResult & { support: ConditioningSupport }> {
  const base = url.replace(/\/+$/, '');
  const info: any = await (await (o.fetchImpl ?? fetch)(base + '/object_info', { signal: o.signal })).json();
  const support = parseConditioning(info);
  const poseOnly = refs.length > 0 && refs.every((ref) => ref.roles.length > 0 && ref.roles.every((x) => POSE_ONLY.has(x)));
  const needs = [...(poseOnly ? [] : support.missing), ...(refs.some((ref) => ref.roles.includes('pose')) ? support.missingPose : [])];
  if (needs.length) throw new Error(`Local reference pictures need: ${[...new Set(needs)].join(', ')}. See Settings → Media Studio → Reference models (nothing is downloaded without your OK).`);
  const ckpts = await comfyCheckpoints(base);
  const ckpt = o.checkpoint && ckpts.includes(o.checkpoint) ? o.checkpoint : ckpts[0];
  if (!ckpt) throw new Error('ComfyUI has no checkpoints.');
  const uploaded: { uploaded: string; roles: string[] }[] = [];
  for (const ref of refs) uploaded.push({ uploaded: await comfyUpload(base, ref.buf, ref.ext, o.signal), roles: ref.roles });
  const graph = comfyReferenceGraph(info, ckpt, r, uploaded);
  const out = await comfyRun(base, graph, 'image', 20 * 60_000, o.signal);
  const ipCount = Object.values<any>(graph).filter((n) => n?.class_type === 'IPAdapterAdvanced').length;
  const parts = ipCount ? [`IP-Adapter (${ipCount} reference${ipCount > 1 ? 's' : ''})`] : [];
  if (graph['21']) parts.push('Plus Face');
  if (graph['60']) parts.push('OpenPose ControlNet');
  return { ...out, engine: `ComfyUI · ${ckpt.replace(/\.(safetensors|ckpt)$/i, '')} · ${parts.join(' · ')}`, width: r.width, height: r.height, method: 'native', native: { width: r.width, height: r.height }, support };
}
