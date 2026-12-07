import type { ToolDef } from './registry';
import { runPS, runPSJson, psq } from '../ps';
import { loadSettings } from '../config';

const APP_ALIASES: Record<string, string> = {
  notepad: 'notepad.exe', calculator: 'calc.exe', calc: 'calc.exe', paint: 'mspaint.exe', mspaint: 'mspaint.exe',
  explorer: 'explorer.exe', 'file explorer': 'explorer.exe', files: 'explorer.exe', cmd: 'cmd.exe', 'command prompt': 'cmd.exe',
  powershell: 'powershell.exe', terminal: 'wt.exe', 'windows terminal': 'wt.exe', 'task manager': 'taskmgr.exe', taskmgr: 'taskmgr.exe',
  settings: 'ms-settings:', 'control panel': 'control.exe', chrome: 'chrome.exe', 'google chrome': 'chrome.exe', edge: 'msedge.exe',
  'microsoft edge': 'msedge.exe', msedge: 'msedge.exe', firefox: 'firefox.exe', 'vs code': 'code', vscode: 'code', code: 'code',
  'visual studio code': 'code', 'snipping tool': 'snippingtool.exe', word: 'winword.exe', excel: 'excel.exe', powerpoint: 'powerpnt.exe',
  outlook: 'outlook.exe', spotify: 'spotify:', 'microsoft store': 'ms-windows-store:', store: 'ms-windows-store:',
};

const C_USER32 = `
Add-Type -Namespace S -Name W -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool ShowWindow(System.IntPtr h, int n);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool MoveWindow(System.IntPtr h, int x, int y, int w, int ht, bool r);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, System.UIntPtr extra);
'@ -ErrorAction SilentlyContinue
`;

const C_AUDIO = `
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioEndpointVolume {
  int f(); int g(); int h(); int i();
  int SetMasterVolumeLevelScalar(float fLevel, System.Guid pguidEventContext);
  int j();
  int GetMasterVolumeLevelScalar(out float pfLevel);
  int k(); int l(); int m(); int n();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool bMute, System.Guid pguidEventContext);
  int GetMute(out bool pbMute);
}
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice { int Activate(ref System.Guid id, int clsCtx, int activationParams, out IAudioEndpointVolume aev); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator { int f(); int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumeratorComObject { }
public class SammiAudio {
  static IAudioEndpointVolume Vol() {
    var enumerator = new MMDeviceEnumeratorComObject() as IMMDeviceEnumerator;
    IMMDevice dev = null; Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0, 1, out dev));
    IAudioEndpointVolume epv = null; var epvid = typeof(IAudioEndpointVolume).GUID;
    Marshal.ThrowExceptionForHR(dev.Activate(ref epvid, 23, 0, out epv)); return epv;
  }
  public static float Volume { get { float v = -1; Marshal.ThrowExceptionForHR(Vol().GetMasterVolumeLevelScalar(out v)); return v; }
    set { Marshal.ThrowExceptionForHR(Vol().SetMasterVolumeLevelScalar(value, System.Guid.Empty)); } }
  public static bool Mute { get { bool m = false; Marshal.ThrowExceptionForHR(Vol().GetMute(out m)); return m; }
    set { Marshal.ThrowExceptionForHR(Vol().SetMute(value, System.Guid.Empty)); } }
}
'@ -ErrorAction SilentlyContinue
`;

const C_RADIO = (kind: 'WiFi' | 'Bluetooth', state: 'On' | 'Off') => `
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | ? { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
Function Await($t, $r) { $n = $asTask.MakeGenericMethod($r); $x = $n.Invoke($null, @($t)); $x.Wait(-1) | Out-Null; $x.Result }
[Windows.Devices.Radios.Radio,Windows.System.Devices,ContentType=WindowsRuntime] | Out-Null
[Windows.Devices.Radios.RadioAccessStatus,Windows.System.Devices,ContentType=WindowsRuntime] | Out-Null
Await ([Windows.Devices.Radios.Radio]::RequestAccessAsync()) ([Windows.Devices.Radios.RadioAccessStatus]) | Out-Null
$radios = Await ([Windows.Devices.Radios.Radio]::GetRadiosAsync()) ([System.Collections.Generic.IReadOnlyList[Windows.Devices.Radios.Radio]])
$r = $radios | ? { $_.Kind -eq '${kind}' }
if (-not $r) { throw 'No ${kind} radio found' }
[Windows.Devices.Radios.RadioState,Windows.System.Devices,ContentType=WindowsRuntime] | Out-Null
foreach ($x in $r) { Await ($x.SetStateAsync('${state}')) ([Windows.Devices.Radios.RadioAccessStatus]) | Out-Null }
'${kind} ${state}'
`;

const VK: Record<string, number> = {
  ctrl: 0x11, control: 0x11, alt: 0x12, shift: 0x10, win: 0x5b, windows: 0x5b, tab: 0x09, enter: 0x0d, esc: 0x1b, escape: 0x1b,
  space: 0x20, left: 0x25, up: 0x26, right: 0x27, down: 0x28, delete: 0x2e, del: 0x2e, backspace: 0x08, home: 0x24, end: 0x23,
  pageup: 0x21, pagedown: 0x22, printscreen: 0x2c, volumeup: 0xaf, volumedown: 0xae, mute: 0xad, playpause: 0xb3, nexttrack: 0xb0, prevtrack: 0xb1,
};
for (let i = 1; i <= 12; i++) VK['f' + i] = 0x6f + i;

export function parseHotkey(combo: string): number[] {
  return combo.toLowerCase().split('+').map((k) => k.trim()).filter(Boolean).map((k) => {
    if (VK[k] !== undefined) return VK[k];
    if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
    throw new Error(`Unknown key: ${k}`);
  });
}

const DANGEROUS_HOTKEYS = [/alt\s*\+\s*f4/i, /ctrl\s*\+\s*w\b/i, /\bdel(ete)?\b/i, /shift\s*\+\s*del/i, /ctrl\s*\+\s*shift\s*\+\s*esc/i, /win\s*\+\s*l\b/i, /ctrl\s*\+\s*alt/i];

export function resolveApp(name: string): string {
  const k = name.trim().toLowerCase().replace(/\.exe$/, '');
  return APP_ALIASES[k] ?? name.trim();
}

export const osTools: ToolDef[] = [
  {
    name: 'open_app', domain: 'os', description: 'Launch an application, Windows Settings page or URL by friendly name (e.g. "chrome", "notepad", "vs code", "spotify").',
    parameters: { type: 'object', properties: { name: { type: 'string', description: 'App name, alias, or Start-menu name' }, args: { type: 'string', description: 'Optional arguments, e.g. a URL or file path' } }, required: ['name'] },
    tier: (a: any) => {
      const n = String(a.name).toLowerCase();
      const known = loadSettings().safeApps.some((s) => n.includes(s)) || APP_ALIASES[n.replace(/\.exe$/, '')] !== undefined;
      return known && !/[\\/]/.test(n) ? 1 : (/[\\/]|\.(bat|cmd|ps1|vbs|msi|exe)$/.test(n) ? 2 : 1);
    },
    describe: (a: any) => `Launch application "${a.name}"${a.args ? ` with arguments "${a.args}"` : ''}`,
    examples: ['Open Chrome', 'Launch VS Code', 'notepad kholo', 'ক্যালকুলেটর খোলো'],
    run: async (a: any) => {
      const target = resolveApp(a.name);
      const script = `
$t=${psq(target)}; $args2=${psq(a.args ?? '')}; $name=${psq(a.name)}
try {
  if ($t -match ':$') { Start-Process $t; 'started ' + $t; return }
  if ($args2) { Start-Process -FilePath $t -ArgumentList $args2 } else { Start-Process -FilePath $t }
  'started ' + $t
} catch {
  $app = Get-StartApps | Where-Object { $_.Name -like "*$name*" } | Select-Object -First 1
  if ($app) { Start-Process ("shell:AppsFolder\\" + $app.AppID); 'started ' + $app.Name } else { throw "Could not find an app named '$name'" }
}`;
      const r = await runPS(script, 15000);
      if (r.code !== 0) return { ok: false, summary: r.stderr.split('\n')[0] || `Could not open ${a.name}` };
      return { ok: true, summary: `Opened ${r.stdout.trim().replace(/^started /, '')}.` };
    },
  },
  {
    name: 'close_app', domain: 'os', description: 'Quit / close a running application by process or app name. Graceful close first, force-kill only if force=true.',
    parameters: { type: 'object', properties: { name: { type: 'string' }, force: { type: 'boolean', default: false } }, required: ['name'] },
    tier: 2,
    describe: (a: any) => `${a.force ? 'FORCE-TERMINATE' : 'Close'} every running process named "${resolveApp(a.name).replace(/\.exe$/, '')}"`,
    examples: ['Close Spotify', 'Quit Chrome', 'notepad bondho koro'],
    run: async (a: any) => {
      const n = resolveApp(a.name).replace(/\.exe$/i, '').replace(/:$/, '');
      const script = `
$p = Get-Process -Name ${psq(n)} -ErrorAction SilentlyContinue
if (-not $p) { $p = Get-Process | Where-Object { $_.MainWindowTitle -like ${psq('*' + a.name + '*')} } }
if (-not $p) { throw 'No running process matches ${n.replace(/'/g, '')}' }
$count = @($p).Count
if (${a.force ? '$true' : '$false'}) { $p | Stop-Process -Force } else { foreach ($x in $p) { if ($x.MainWindowHandle -ne 0) { [void]$x.CloseMainWindow() } else { $x | Stop-Process } } }
"$count"`;
      const r = await runPS(script);
      if (r.code !== 0) return { ok: false, summary: r.stderr.split('\n')[0] };
      return { ok: true, summary: `Closed ${r.stdout.trim()} process(es) for ${n}.` };
    },
  },
  {
    name: 'window_control', domain: 'os', description: 'List, focus, minimize, maximize, restore or snap (left/right half) application windows.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'focus', 'minimize', 'maximize', 'restore', 'snap_left', 'snap_right'] }, target: { type: 'string', description: 'Window title or process name substring' } }, required: ['action'] },
    tier: 1, describe: (a: any) => `${a.action} window "${a.target ?? ''}"`,
    examples: ['List my open windows', 'Focus VS Code', 'Snap Chrome to the left', 'Minimize Spotify'],
    run: async (a: any) => {
      if (a.action === 'list') {
        const rows = await runPSJson<any[]>(`@(Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | Select-Object Id, ProcessName, MainWindowTitle) | ConvertTo-Json -Compress`);
        const list = ([] as any[]).concat(rows);
        return { ok: true, summary: `${list.length} windows open: ` + list.slice(0, 15).map((w) => `${w.ProcessName} — ${w.MainWindowTitle}`).join('; '), data: list };
      }
      if (!a.target) return { ok: false, summary: 'Which window? Please give a target.' };
      const cmd: Record<string, string> = {
        focus: '[S.W]::ShowWindow($h,9)|Out-Null;[S.W]::SetForegroundWindow($h)|Out-Null',
        minimize: '[S.W]::ShowWindow($h,6)|Out-Null', maximize: '[S.W]::ShowWindow($h,3)|Out-Null', restore: '[S.W]::ShowWindow($h,9)|Out-Null',
        snap_left: '[S.W]::ShowWindow($h,9)|Out-Null;$a=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea;[S.W]::MoveWindow($h,$a.X,$a.Y,[int]($a.Width/2),$a.Height,$true)|Out-Null;[S.W]::SetForegroundWindow($h)|Out-Null',
        snap_right: '[S.W]::ShowWindow($h,9)|Out-Null;$a=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea;[S.W]::MoveWindow($h,$a.X+[int]($a.Width/2),$a.Y,[int]($a.Width/2),$a.Height,$true)|Out-Null;[S.W]::SetForegroundWindow($h)|Out-Null',
      };
      const script = `${C_USER32}Add-Type -AssemblyName System.Windows.Forms
$t=${psq(a.target)}
$p = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -like "*$t*" -or $_.MainWindowTitle -like "*$t*") } | Select-Object -First 1
if (-not $p) { throw "No window matches '$t'" }
$h=$p.MainWindowHandle; ${cmd[a.action]}
$p.ProcessName + ' — ' + $p.MainWindowTitle`;
      const r = await runPS(script);
      if (r.code !== 0) return { ok: false, summary: r.stderr.split('\n')[0] };
      return { ok: true, summary: `${a.action.replace('_', ' ')}: ${r.stdout.trim()}` };
    },
  },
  {
    name: 'set_volume', domain: 'os', description: 'Get or set the master system volume (0-100), step it up/down, or mute/unmute.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'set', 'up', 'down', 'mute', 'unmute'] }, level: { type: 'number', minimum: 0, maximum: 100 } }, required: ['action'] },
    tier: 1, describe: (a: any) => `Volume ${a.action} ${a.level ?? ''}`,
    examples: ['Set volume to 40', 'Turn the volume up', 'Mute', 'volume komao'],
    run: async (a: any) => {
      const step = a.level ?? 10;
      const body: Record<string, string> = {
        get: '', set: `[SammiAudio]::Volume=${Math.min(100, Math.max(0, a.level ?? 50)) / 100};[SammiAudio]::Mute=$false`,
        up: `[SammiAudio]::Volume=[math]::Min(1,[SammiAudio]::Volume+${step / 100})`, down: `[SammiAudio]::Volume=[math]::Max(0,[SammiAudio]::Volume-${step / 100})`,
        mute: '[SammiAudio]::Mute=$true', unmute: '[SammiAudio]::Mute=$false',
      };
      const r = await runPS(`${C_AUDIO}${body[a.action]}\n"{0}|{1}" -f [math]::Round([SammiAudio]::Volume*100), [SammiAudio]::Mute`);
      if (r.code !== 0) return { ok: false, summary: 'Volume control failed: ' + r.stderr.split('\n')[0] };
      const [v, m] = r.stdout.trim().split('|');
      return { ok: true, summary: `Volume is ${v}%${m === 'True' ? ' (muted)' : ''}.`, data: { volume: Number(v), muted: m === 'True' } };
    },
  },
  {
    name: 'set_brightness', domain: 'os', description: 'Get or set built-in display brightness (0-100). Works on laptop panels.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'set', 'up', 'down'] }, level: { type: 'number', minimum: 0, maximum: 100 } }, required: ['action'] },
    tier: 1, describe: (a: any) => `Brightness ${a.action} ${a.level ?? ''}`,
    examples: ['Set brightness to 70', 'Dim the screen', 'brightness barao'],
    run: async (a: any) => {
      const step = a.level ?? 15;
      const script = `
$cur = (Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightness | Select-Object -First 1).CurrentBrightness
$new = $cur
switch (${psq(a.action)}) { 'set' { $new=${Math.round(a.level ?? 50)} } 'up' { $new=[math]::Min(100,$cur+${step}) } 'down' { $new=[math]::Max(0,$cur-${step}) } }
if ($new -ne $cur) { Get-CimInstance -Namespace root/WMI -ClassName WmiMonitorBrightnessMethods | Invoke-CimMethod -MethodName WmiSetBrightness -Arguments @{Timeout=0;Brightness=[byte]$new} | Out-Null }
"$new"`;
      const r = await runPS(script);
      if (r.code !== 0) return { ok: false, summary: 'Brightness control is not supported on this display (external monitors need DDC/CI).' };
      return { ok: true, summary: `Brightness is ${r.stdout.trim()}%.` };
    },
  },
  {
    name: 'toggle_system_setting', domain: 'os', description: 'Turn Windows Dark Mode, Wi-Fi or Bluetooth on or off.',
    parameters: { type: 'object', properties: { setting: { type: 'string', enum: ['dark_mode', 'wifi', 'bluetooth'] }, state: { type: 'string', enum: ['on', 'off'] } }, required: ['setting', 'state'] },
    tier: 2, describe: (a: any) => `Turn ${a.setting.replace('_', ' ')} ${a.state.toUpperCase()} (changes a Windows system setting)`,
    examples: ['Turn on dark mode', 'Switch off Bluetooth', 'wifi off koro'],
    run: async (a: any) => {
      let script: string;
      if (a.setting === 'dark_mode') {
        const v = a.state === 'on' ? 0 : 1;
        script = `$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'; Set-ItemProperty $k AppsUseLightTheme ${v}; Set-ItemProperty $k SystemUsesLightTheme ${v}; 'ok'`;
      } else script = C_RADIO(a.setting === 'wifi' ? 'WiFi' : 'Bluetooth', a.state === 'on' ? 'On' : 'Off');
      const r = await runPS(script, 25000);
      if (r.code !== 0) return { ok: false, summary: `Could not change ${a.setting}: ` + r.stderr.split('\n')[0] };
      return { ok: true, summary: `${a.setting.replace('_', ' ')} turned ${a.state}.` };
    },
  },
  {
    name: 'send_hotkey', domain: 'os', description: 'Press a keyboard shortcut in the active window, e.g. "ctrl+s", "win+d", "alt+tab", "playpause".',
    parameters: { type: 'object', properties: { keys: { type: 'string' } }, required: ['keys'] },
    tier: (a: any) => (DANGEROUS_HOTKEYS.some((r) => r.test(a.keys)) ? 2 : 1),
    describe: (a: any) => `Press keyboard shortcut ${a.keys.toUpperCase()} in the currently focused window`,
    examples: ['Press control S', 'Show desktop (win+d)', 'Pause the music'],
    run: async (a: any) => {
      const codes = parseHotkey(a.keys);
      const down = codes.map((c) => `[S.W]::keybd_event(${c},0,0,[UIntPtr]::Zero)`).join(';');
      const up = [...codes].reverse().map((c) => `[S.W]::keybd_event(${c},0,2,[UIntPtr]::Zero)`).join(';');
      const r = await runPS(`${C_USER32}${down};Start-Sleep -Milliseconds 60;${up};'ok'`);
      return r.code === 0 ? { ok: true, summary: `Pressed ${a.keys}.` } : { ok: false, summary: r.stderr.split('\n')[0] };
    },
  },
  {
    name: 'clipboard', domain: 'os', description: 'Read the current clipboard text, or write text to the clipboard.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['read', 'write'] }, text: { type: 'string' } }, required: ['action'] },
    tier: 1, describe: (a: any) => `${a.action} clipboard`,
    examples: ["What's on my clipboard?", 'Copy this summary to the clipboard'],
    run: async (a: any) => {
      if (a.action === 'write') {
        const r = await runPS(`Set-Clipboard -Value ${psq(a.text ?? '')}; 'ok'`);
        return r.code === 0 ? { ok: true, summary: 'Copied to clipboard.' } : { ok: false, summary: r.stderr };
      }
      const r = await runPS('Get-Clipboard -Raw');
      const t = r.stdout.trim();
      return { ok: true, summary: t ? `Clipboard contains: ${t.slice(0, 1500)}` : 'The clipboard is empty.', data: t };
    },
  },
];
