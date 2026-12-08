// Windows launcher for open_app: shell folders ("This PC", Downloads, Recycle Bin), drive letters, Settings pages,
// URLs, folders/files, and installed apps (aliases → PATH/where → App Paths registry → Start-menu shortcuts → UWP AppsFolder).
import * as fs from 'fs';
import { spawn } from 'child_process';
import { runPS, psq } from '../ps';
import { isExcludedReal, EXCLUSION_REFUSAL } from '../exclusion';

export type LaunchPlan =
  | { kind: 'explorer'; target: string; label: string }   // explorer.exe <target>
  | { kind: 'uri'; target: string; label: string }        // ms-settings:, spotify:, https:// …
  | { kind: 'exe'; target: string; label: string }        // known executable / command on PATH
  | { kind: 'search'; target: string; label: string };    // resolve an installed app by name (PowerShell)

const norm = (s: string) => s.trim().toLowerCase().replace(/[“”"']/g, '').replace(/\s+/g, ' ').replace(/\.$/, '');

/** Shell folders → explorer.exe target. */
export const SHELL_TARGETS: Record<string, [string, string]> = {
  'this pc': ['shell:MyComputerFolder', 'This PC'], 'my computer': ['shell:MyComputerFolder', 'This PC'], computer: ['shell:MyComputerFolder', 'This PC'],
  'my pc': ['shell:MyComputerFolder', 'This PC'], 'amar pc': ['shell:MyComputerFolder', 'This PC'], 'drives': ['shell:MyComputerFolder', 'This PC'], 'all drives': ['shell:MyComputerFolder', 'This PC'],
  'file explorer': ['shell:MyComputerFolder', 'File Explorer'], explorer: ['shell:MyComputerFolder', 'File Explorer'], 'windows explorer': ['shell:MyComputerFolder', 'File Explorer'], files: ['shell:MyComputerFolder', 'File Explorer'], 'file manager': ['shell:MyComputerFolder', 'File Explorer'],
  'recycle bin': ['shell:RecycleBinFolder', 'Recycle Bin'], trash: ['shell:RecycleBinFolder', 'Recycle Bin'], bin: ['shell:RecycleBinFolder', 'Recycle Bin'],
  downloads: ['shell:Downloads', 'Downloads'], 'downloads folder': ['shell:Downloads', 'Downloads'], 'my downloads': ['shell:Downloads', 'Downloads'],
  documents: ['shell:Personal', 'Documents'], 'my documents': ['shell:Personal', 'Documents'], 'documents folder': ['shell:Personal', 'Documents'],
  desktop: ['shell:Desktop', 'Desktop'], 'desktop folder': ['shell:Desktop', 'Desktop'],
  pictures: ['shell:My Pictures', 'Pictures'], photos: ['shell:My Pictures', 'Pictures'], 'my pictures': ['shell:My Pictures', 'Pictures'],
  music: ['shell:My Music', 'Music'], 'my music': ['shell:My Music', 'Music'], videos: ['shell:My Video', 'Videos'], 'my videos': ['shell:My Video', 'Videos'],
  'home folder': ['shell:Profile', 'your home folder'], 'user folder': ['shell:Profile', 'your home folder'], 'quick access': ['shell:::{679f85cb-0220-4080-b29b-5540cc05aab6}', 'Quick access'],
  network: ['shell:NetworkPlacesFolder', 'Network'], 'network folder': ['shell:NetworkPlacesFolder', 'Network'], 'control panel': ['shell:ControlPanelFolder', 'Control Panel'],
  'startup folder': ['shell:Startup', 'Startup folder'], 'apps folder': ['shell:AppsFolder', 'All apps'], 'all apps': ['shell:AppsFolder', 'All apps'],
  'fonts': ['shell:Fonts', 'Fonts'], 'printers': ['shell:PrintersFolder', 'Printers'],
};

/** Windows Settings pages. */
export const SETTINGS_PAGES: Record<string, string> = {
  settings: 'ms-settings:', 'windows settings': 'ms-settings:', 'pc settings': 'ms-settings:',
  'display settings': 'ms-settings:display', display: 'ms-settings:display', 'sound settings': 'ms-settings:sound', sound: 'ms-settings:sound', 'audio settings': 'ms-settings:sound',
  'bluetooth settings': 'ms-settings:bluetooth', bluetooth: 'ms-settings:bluetooth', 'wifi settings': 'ms-settings:network-wifi', 'wi-fi settings': 'ms-settings:network-wifi', wifi: 'ms-settings:network-wifi', 'wi-fi': 'ms-settings:network-wifi',
  'network settings': 'ms-settings:network', 'internet settings': 'ms-settings:network', 'windows update': 'ms-settings:windowsupdate', 'update settings': 'ms-settings:windowsupdate', updates: 'ms-settings:windowsupdate',
  'apps settings': 'ms-settings:appsfeatures', 'installed apps': 'ms-settings:appsfeatures', 'apps and features': 'ms-settings:appsfeatures', 'default apps': 'ms-settings:defaultapps',
  'battery settings': 'ms-settings:batterysaver', battery: 'ms-settings:batterysaver', 'power settings': 'ms-settings:powersleep', 'storage settings': 'ms-settings:storagesense', storage: 'ms-settings:storagesense',
  'personalization': 'ms-settings:personalization', 'background settings': 'ms-settings:personalization-background', 'themes': 'ms-settings:themes', 'colors': 'ms-settings:colors',
  'privacy settings': 'ms-settings:privacy', 'camera settings': 'ms-settings:privacy-webcam', 'microphone settings': 'ms-settings:privacy-microphone', 'notifications': 'ms-settings:notifications',
  'mouse settings': 'ms-settings:mousetouchpad', 'touchpad settings': 'ms-settings:devices-touchpad', 'keyboard settings': 'ms-settings:typing', 'language settings': 'ms-settings:regionlanguage',
  'date and time': 'ms-settings:dateandtime', 'time settings': 'ms-settings:dateandtime', 'about': 'ms-settings:about', 'about this pc': 'ms-settings:about', 'system settings': 'ms-settings:system',
  'accounts': 'ms-settings:yourinfo', 'vpn settings': 'ms-settings:network-vpn', 'hotspot': 'ms-settings:network-mobilehotspot', 'night light': 'ms-settings:nightlight', 'gaming settings': 'ms-settings:gaming-gamebar',
  'printer settings': 'ms-settings:printers', 'devices': 'ms-settings:connecteddevices', 'focus assist': 'ms-settings:quiethours', 'clipboard settings': 'ms-settings:clipboard', 'multitasking': 'ms-settings:multitasking',
  'microsoft store': 'ms-windows-store:', store: 'ms-windows-store:', spotify: 'spotify:', 'xbox': 'xbox:', calendar: 'outlookcal:', mail: 'outlookmail:', 'camera': 'microsoft.windows.camera:', 'clock': 'ms-clock:', 'alarms': 'ms-clock:',
  'photos app': 'ms-photos:', 'weather app': 'bingweather:', 'maps': 'bingmaps:', 'feedback hub': 'feedback-hub:', 'get help': 'ms-contact-support:',
};

/** Friendly names → executable / command. */
export const APP_ALIASES: Record<string, string> = {
  notepad: 'notepad.exe', calculator: 'calc.exe', calc: 'calc.exe', paint: 'mspaint.exe', mspaint: 'mspaint.exe', 'ms paint': 'mspaint.exe',
  cmd: 'cmd.exe', 'command prompt': 'cmd.exe', powershell: 'powershell.exe', 'windows powershell': 'powershell.exe', terminal: 'wt.exe', 'windows terminal': 'wt.exe', wt: 'wt.exe',
  'task manager': 'taskmgr.exe', taskmgr: 'taskmgr.exe', 'registry editor': 'regedit.exe', regedit: 'regedit.exe', 'device manager': 'devmgmt.msc', 'disk management': 'diskmgmt.msc',
  'services': 'services.msc', 'event viewer': 'eventvwr.msc', 'resource monitor': 'resmon.exe', 'system information': 'msinfo32.exe', 'snipping tool': 'snippingtool.exe', 'snip': 'snippingtool.exe',
  'magnifier': 'magnify.exe', 'on-screen keyboard': 'osk.exe', 'onscreen keyboard': 'osk.exe', 'character map': 'charmap.exe', 'wordpad': 'write.exe', 'remote desktop': 'mstsc.exe', 'sticky notes': 'explorer.exe shell:AppsFolder\\Microsoft.MicrosoftStickyNotes_8wekyb3d8bbwe!App',
  chrome: 'chrome.exe', 'google chrome': 'chrome.exe', edge: 'msedge.exe', 'microsoft edge': 'msedge.exe', msedge: 'msedge.exe', firefox: 'firefox.exe', 'mozilla firefox': 'firefox.exe', brave: 'brave.exe', opera: 'opera.exe',
  'vs code': 'code', vscode: 'code', code: 'code', 'visual studio code': 'code', word: 'winword.exe', 'microsoft word': 'winword.exe', 'ms word': 'winword.exe', excel: 'excel.exe', 'microsoft excel': 'excel.exe',
  powerpoint: 'powerpnt.exe', 'microsoft powerpoint': 'powerpnt.exe', outlook: 'outlook.exe', onenote: 'onenote.exe', vlc: 'vlc.exe', 'vlc media player': 'vlc.exe', steam: 'steam.exe', discord: 'discord', obs: 'obs64.exe', 'obs studio': 'obs64.exe',
};

const URL_RE = /^(https?:\/\/|www\.)\S+$/i;
const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|org|net|io|ai|dev|app|bd|co|edu|gov|tv|me|gg|uk|in)(\/\S*)?$/i;

/** Drive letter phrasing → "E:\" (accepts "E:", "e drive", "drive E", "local disk C", "E ড্রাইভ"). */
export function driveOf(raw: string): string | null {
  const s = norm(raw).replace(/^(open|show|go to)\s+/, '');
  const m = s.match(/^(?:local disk |drive |disk |partition )?\(?([a-z])\)?\s*(?::\\?|:|\s*(?:drive|ড্রাইভ|disk|partition))?$/i)
    ?? s.match(/^(?:local disk|drive|disk)\s*\(?([a-z]):?\)?$/i);
  if (!m) return null;
  // a bare single letter must come with ":" or "drive" — "c" alone is too ambiguous unless written "c:"
  if (/^[a-z]$/i.test(s)) return null;
  return m[1].toUpperCase() + ':\\';
}

/** Decide how to open `name` without touching the system (pure — unit-tested). */
export function planLaunch(name: string, exists: (p: string) => boolean = fs.existsSync): LaunchPlan {
  const raw = name.trim().replace(/^["']|["']$/g, '');
  const k0 = norm(raw).replace(/^(the|my) (?=\S)/, (m) => (SHELL_TARGETS[norm(raw)] ? m : ''));
  const known = (x: string) => !!(SHELL_TARGETS[x] || SETTINGS_PAGES[x] || APP_ALIASES[x]);
  const k = known(k0) ? k0 : k0.replace(/\s+(app|application|program|window)$/, '');
  const key = k.replace(/\.exe$/, '');
  const shell = SHELL_TARGETS[k] ?? SHELL_TARGETS[key];
  if (shell) return { kind: 'explorer', target: shell[0], label: shell[1] };
  const drive = driveOf(raw);
  if (drive) return { kind: 'explorer', target: drive, label: `${drive.slice(0, 2)} drive` };
  if (/^shell:/i.test(raw)) return { kind: 'explorer', target: raw, label: raw };
  const page = SETTINGS_PAGES[k] ?? SETTINGS_PAGES[key];
  if (page) return { kind: 'uri', target: page, label: k === 'settings' ? 'Settings' : raw };
  if (/^[a-z][a-z0-9+.-]*:(?!\\)/i.test(raw) && !/^[a-z]:/i.test(raw)) return { kind: 'uri', target: raw, label: raw }; // ms-settings:display, spotify:, mailto:
  if (URL_RE.test(raw) || DOMAIN_RE.test(raw)) return { kind: 'uri', target: /^https?:/i.test(raw) ? raw : 'https://' + raw.replace(/^www\./i, 'www.'), label: raw };
  if (/^[a-z]:\\|^\\\\/i.test(raw) && exists(raw)) return { kind: 'explorer', target: raw, label: raw };
  const alias = APP_ALIASES[key] ?? APP_ALIASES[k];
  if (alias) return { kind: 'exe', target: alias, label: raw };
  return { kind: 'search', target: raw.replace(/\.exe$/i, ''), label: raw };
}

/** Back-compat helper used by close_app. */
export function resolveApp(name: string): string {
  const p = planLaunch(name, () => false);
  if (p.kind === 'exe') return p.target.split(' ')[0];
  if (p.kind === 'explorer') return 'explorer.exe';
  return name.trim();
}

function spawnDetached(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const c = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: false });
      c.once('error', reject);
      c.once('spawn', () => { c.unref(); resolve(); });
    } catch (e) { reject(e); }
  });
}

/** PowerShell resolver for installed apps: PATH/where → App Paths → Start-menu .lnk → UWP (Get-StartApps). */
export function searchScript(name: string, args: string) {
  return `
$name=${psq(name)}; $a=${psq(args)}
function Go($file) { if ($a) { Start-Process -FilePath $file -ArgumentList $a } else { Start-Process -FilePath $file } }
$exe = ($name -replace '\\s','') + '.exe'
# 1) on PATH (where.exe)
$cmd = Get-Command $name, $exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($cmd) { Go $cmd.Source; 'started|' + $cmd.Name; return }
# 2) App Paths registry
foreach ($root in 'HKCU:','HKLM:') { foreach ($n in $exe, ($name + '.exe')) {
  $k = "$root\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\$n"
  if (Test-Path $k) { $p = (Get-ItemProperty $k -ErrorAction SilentlyContinue).'(default)'; if ($p) { $p = $p.Trim('"'); if (Test-Path $p) { Go $p; 'started|' + [IO.Path]::GetFileNameWithoutExtension($p); return } } }
} }
# 3) Start-menu shortcuts (exact, then starts-with, then contains)
$dirs = @("$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs", "$env:APPDATA\\Microsoft\\Windows\\Start Menu\\Programs")
$lnks = Get-ChildItem $dirs -Recurse -Include *.lnk,*.url,*.appref-ms -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -notmatch 'uninstall|readme|help|documentation|website' }
$hit = ($lnks | Where-Object { $_.BaseName -eq $name } | Select-Object -First 1)
if (-not $hit) { $hit = $lnks | Where-Object { $_.BaseName -like "$name*" } | Sort-Object { $_.BaseName.Length } | Select-Object -First 1 }
if (-not $hit) { $hit = $lnks | Where-Object { $_.BaseName -like "*$name*" } | Sort-Object { $_.BaseName.Length } | Select-Object -First 1 }
if ($hit) { if ($a) { Start-Process -FilePath $hit.FullName -ArgumentList $a } else { Start-Process -FilePath $hit.FullName }; 'started|' + $hit.BaseName; return }
# 4) Store / UWP apps
$apps = Get-StartApps
$app = ($apps | Where-Object { $_.Name -eq $name } | Select-Object -First 1)
if (-not $app) { $app = $apps | Where-Object { $_.Name -like "*$name*" } | Sort-Object { $_.Name.Length } | Select-Object -First 1 }
if ($app) { Start-Process ('shell:AppsFolder\\' + $app.AppID); 'started|' + $app.Name; return }
'notfound|'`;
}

export interface LaunchResult { ok: boolean; label: string; how: string; error?: string }

/** Open anything the user names. Never throws. */
export async function launch(name: string, args = ''): Promise<LaunchResult> {
  const plan = planLaunch(name);
  // privacy exclusion: folder/file targets and file arguments are checked (with link and short-name resolution) before launch
  if ([plan.target, args].some((x) => x && /^("?[a-z]:[\\/]|\\\\)/i.test(x) && isExcludedReal(x.replace(/^"|"$/g, '')))) return { ok: false, label: plan.label, how: 'refused', error: EXCLUSION_REFUSAL };
  try {
    if (plan.kind === 'explorer') {
      if (/^[A-Z]:\\$/.test(plan.target) && !fs.existsSync(plan.target)) return { ok: false, label: plan.label, how: 'drive', error: `There's no ${plan.target.slice(0, 2)} drive on this PC` };
      await spawnDetached('explorer.exe', [plan.target]);
      return { ok: true, label: plan.label, how: 'explorer' };
    }
    if (plan.kind === 'uri') {
      const r = await runPS(`Start-Process ${psq(plan.target)}; 'ok'`, 15000);
      return r.code === 0 ? { ok: true, label: plan.label, how: 'uri' } : { ok: false, label: plan.label, how: 'uri', error: r.stderr };
    }
    if (plan.kind === 'exe') {
      if (plan.target.startsWith('explorer.exe ')) { await spawnDetached('explorer.exe', [plan.target.slice(13)]); return { ok: true, label: plan.label, how: 'uwp' }; }
      if (/\.msc$/i.test(plan.target)) { await spawnDetached('mmc.exe', [plan.target]); return { ok: true, label: plan.label, how: 'msc' }; }
      const r = await runPS(`$t=${psq(plan.target)}; $a=${psq(args)}; if ($a) { Start-Process -FilePath $t -ArgumentList $a } else { Start-Process -FilePath $t }; 'ok'`, 15000);
      if (r.code === 0) return { ok: true, label: plan.label, how: 'alias' };
      // alias exe not on PATH (e.g. chrome installed per-user): fall through to the full resolver
    }
    const target = plan.kind === 'exe' ? plan.label : plan.target;
    const r = await runPS(searchScript(target, args), 25000);
    const out = r.stdout.trim().split(/\r?\n/).pop() ?? '';
    if (r.code === 0 && out.startsWith('started|')) return { ok: true, label: out.slice(8) || target, how: 'search' };
    if (r.code === 0) return { ok: false, label: target, how: 'search', error: `I couldn't find an app called "${target}" on this PC` };
    return { ok: false, label: target, how: 'search', error: r.stderr || `Could not open ${target}` };
  } catch (e: any) {
    return { ok: false, label: plan.label, how: plan.kind, error: String(e?.message ?? e) };
  }
}
