import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import type { ToolDef } from './registry';
import { runPS, runPSJson, psq } from '../ps';
import { telemetry } from '../telemetry';
import { paths } from '../paths';
import { diagnoseMemory } from '../memdiag';
import { ollama } from '../providers/ollama';
import { imageEngine } from '../media/engine';
import { isExcluded, isExcludedReal, excludedPaths, containsExcluded, EXCLUSION_REFUSAL } from '../exclusion';

const arr = <T>(x: T | T[] | null | undefined): T[] => (x == null ? [] : Array.isArray(x) ? x : [x]);

export function tempRoots(): string[] {
  const roots = [os.tmpdir(), path.join(process.env.LOCALAPPDATA ?? '', 'Temp'), path.join(process.env.WINDIR ?? 'C:\\Windows', 'Temp')];
  return [...new Set(roots.filter((r) => r && fs.existsSync(r)).map((r) => path.resolve(r).toLowerCase()))];
}

/** Scan temp dirs for files older than minAgeHours. Never follows links, never leaves temp roots. */
export function scanTemp(minAgeHours = 24, roots = tempRoots()) {
  const cutoff = Date.now() - minAgeHours * 3600_000;
  const files: { path: string; size: number }[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6 || files.length > 50000) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink() || isExcluded(p)) continue;
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) {
        try { const s = fs.statSync(p); if (s.mtimeMs < cutoff) files.push({ path: p, size: s.size }); } catch { /* locked */ }
      }
    }
  };
  roots.forEach((r) => walk(r, 0));
  return { files, totalBytes: files.reduce((a, f) => a + f.size, 0) };
}

export const hardwareTools: ToolDef[] = [
  {
    name: 'system_telemetry', domain: 'hardware', description: 'Live CPU load/temperature, RAM, GPU load/VRAM/temperature, disk free space and network speed.',
    parameters: { type: 'object', properties: {} }, tier: 1, describe: () => 'Read live system telemetry',
    examples: ['How is my PC doing?', "What's my CPU temperature?", 'GPU usage koto?', 'আমার র‍্যাম কত ব্যবহার হচ্ছে?'],
    run: async () => {
      const t = await telemetry.snapshot();
      const g = t.gpu ? `GPU ${t.gpu.name}: ${t.gpu.load ?? '?'}% load, ${t.gpu.vramUsedMB ?? '?'}/${t.gpu.vramTotalMB ?? '?'} MB VRAM, ${t.gpu.temp ?? '?'}°C. ` : 'No GPU sensor data. ';
      const d = t.disks.map((x) => `${x.mount} ${x.freeGB} GB free of ${x.totalGB}`).join(', ');
      return { ok: true, data: t, summary: `CPU ${t.cpu.load}% load${t.cpu.temp ? `, ${t.cpu.temp}°C` : ''}. RAM ${t.ram.usedGB}/${t.ram.totalGB} GB (${t.ram.percent}%). ${g}Disks: ${d}. Network ↓${t.net.rxKBps} KB/s ↑${t.net.txKBps} KB/s.` };
    },
  },
  {
    name: 'memory_report', domain: 'hardware', description: 'Diagnose high RAM use: measured totals, the programs using the most memory (grouped, with process counts), the models S.A.M.M.I. has loaded, steadily growing programs (possible leaks), session peak/average, and what can safely be freed.',
    parameters: { type: 'object', properties: {} }, tier: 1, describe: () => 'Diagnose memory usage',
    examples: ['What is eating my RAM?', 'Why is my memory usage so high?', 'Show me the top memory-consuming processes', 'kon app beshi memory nicche?'],
    run: async () => {
      const r = await diagnoseMemory();
      return { ok: true, data: r, summary: r.text + ' (Measured just now from Windows. Memory shared between processes of one program is counted once per process, so per-program totals are approximate.)' };
    },
  },
  {
    name: 'optimize_memory', domain: 'hardware', description: 'Free memory S.A.M.M.I. itself holds: unload her local language model(s) and the image engine checkpoint from RAM/VRAM. Never closes or touches other applications. Reports measured RAM/VRAM before and after.',
    parameters: { type: 'object', properties: {} }, tier: 1, describe: () => 'Unload the models S.A.M.M.I. has loaded, to free memory',
    examples: ['Optimize your memory usage', 'Unload unnecessary models', 'Free up your RAM'],
    run: async () => {
      const before = await telemetry.snapshot();
      const names = await ollama.unloadAll().catch(() => [] as string[]);
      let img = false;
      try { await imageEngine.unload(); img = !!imageEngine.pid; } catch { /* engine not running */ }
      await new Promise((r) => setTimeout(r, 2500)); // let Windows reclaim the pages before measuring again
      (telemetry as any).latest = null;
      const after = await telemetry.snapshot();
      const vram = (t: any) => (t.gpu?.vramUsedMB != null ? `${t.gpu.vramUsedMB} MB VRAM` : 'VRAM n/a');
      const freed = Math.round((before.ram.usedGB - after.ram.usedGB) * 10) / 10;
      if (!names.length && !img) return { ok: true, data: { before, after }, summary: `Nothing of mine was loaded, so there was nothing to unload. RAM is ${after.ram.percent}% (${after.ram.usedGB}/${after.ram.totalGB} GB). The memory is being used by other programs; ask for a memory report to see which.` };
      return { ok: true, data: { before, after, unloaded: names, imageEngine: img }, summary: `Unloaded ${[...names, ...(img ? ['image engine checkpoint'] : [])].join(', ')}. RAM ${before.ram.usedGB} → ${after.ram.usedGB} GB (${freed >= 0 ? freed + ' GB freed' : 'other apps grew meanwhile'}), ${vram(before)} → ${vram(after)}. No other apps were touched.` };
    },
  },
  {
    name: 'top_processes', domain: 'hardware', description: 'List the top processes by CPU or memory usage.',
    parameters: { type: 'object', properties: { sort: { type: 'string', enum: ['cpu', 'memory'], default: 'memory' }, count: { type: 'integer', minimum: 1, maximum: 30, default: 8 } } },
    tier: 1, describe: () => 'List top processes',
    examples: ['Top CPU processes', 'Which processes use the most CPU?'],
    run: async (a: any) => {
      const script = a.sort === 'cpu'
        ? `$n=(Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors; @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.Name -notin '_Total','Idle' } | Sort-Object PercentProcessorTime -Descending | Select-Object -First ${a.count} @{n='Name';e={$_.Name}}, @{n='Id';e={$_.IDProcess}}, @{n='CPU';e={[math]::Round($_.PercentProcessorTime/$n,1)}}, @{n='MemMB';e={[math]::Round($_.WorkingSetPrivate/1MB)}}) | ConvertTo-Json -Compress`
        : `@(Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First ${a.count} Name, Id, @{n='MemMB';e={[math]::Round($_.WorkingSet64/1MB)}}, @{n='CPU';e={[math]::Round($_.CPU,1)}}) | ConvertTo-Json -Compress`;
      const rows = arr(await runPSJson<any[]>(script));
      return { ok: true, data: rows, summary: `Top by ${a.sort}: ` + rows.map((r: any) => `${r.Name} (PID ${r.Id}) ${a.sort === 'cpu' ? r.CPU + '% CPU, ' : ''}${r.MemMB} MB`).join('; ') };
    },
  },
  {
    name: 'event_log_errors', domain: 'hardware', description: 'Analyze recent Windows Event Viewer errors, critical events and app crashes (System + Application logs).',
    parameters: { type: 'object', properties: { hours: { type: 'integer', minimum: 1, maximum: 720, default: 24 }, max: { type: 'integer', minimum: 1, maximum: 100, default: 25 } } },
    tier: 1, describe: () => 'Read Windows event logs',
    examples: ['Why did my PC crash?', 'Show recent system errors', 'kono crash hoyeche?'],
    run: async (a: any) => {
      const script = `$s=(Get-Date).AddHours(-${a.hours}); @(Get-WinEvent -FilterHashtable @{LogName='System','Application'; Level=1,2; StartTime=$s} -MaxEvents ${a.max} -ErrorAction SilentlyContinue | Select-Object @{n='Time';e={$_.TimeCreated.ToString('yyyy-MM-dd HH:mm')}}, LogName, ProviderName, Id, LevelDisplayName, @{n='Message';e={($_.Message -split "\`n")[0].Trim()}}) | ConvertTo-Json -Compress`;
      const rows = arr(await runPSJson<any[]>(script, 30000));
      if (!rows.length) return { ok: true, summary: `No errors or critical events in the last ${a.hours} hours. 👍`, data: [] };
      const byProvider: Record<string, number> = {};
      rows.forEach((r: any) => (byProvider[r.ProviderName] = (byProvider[r.ProviderName] ?? 0) + 1));
      const top = Object.entries(byProvider).sort((x, y) => y[1] - x[1]).slice(0, 5).map(([p, n]) => `${p} ×${n}`).join(', ');
      const crash = rows.filter((r: any) => /Application Error|Kernel-Power|BugCheck|WER|Application Hang/i.test(r.ProviderName));
      return { ok: true, data: rows, summary: `${rows.length} error/critical events in ${a.hours}h. Most frequent sources: ${top}.${crash.length ? ` ${crash.length} crash-related: ` + crash.slice(0, 3).map((c: any) => `${c.Time} ${c.ProviderName}: ${c.Message}`).join(' | ') : ''} Latest: ${rows[0].Time} ${rows[0].ProviderName} — ${rows[0].Message}` };
    },
  },
  {
    name: 'disk_analyzer', domain: 'hardware', description: 'Free space of all drives (instant). For "what is taking space", pass a folder path with deep=true to list its largest sub-folders.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Drive (e.g. "H:") or folder' }, deep: { type: 'boolean', default: false, description: 'Measure sub-folder sizes (slow on big folders)' }, top: { type: 'integer', minimum: 1, maximum: 25, default: 10 } } },
    tier: 1, describe: (a: any) => `Analyze disk usage of ${a.path ?? 'all drives'}`,
    examples: ['How much disk space do I have?', 'What is taking space in my Downloads?'],
    run: async (a: any) => {
      const t = await telemetry.snapshot();
      const drives = t.disks.map((d) => `${d.mount} ${d.freeGB}/${d.totalGB} GB free`).join(', ');
      if (!a.path) return { ok: true, summary: `Drives: ${drives}.`, data: t.disks };
      const drive = String(a.path).trim().match(/^([a-z])(:\\?\\?)?$|^([a-z]):?\s*drive$/i);
      if (drive || !a.deep) {
        const letter = (drive?.[1] ?? drive?.[3] ?? String(a.path).trim()[0]).toUpperCase();
        const d = t.disks.find((x) => x.mount === letter + ':');
        if (d) return { ok: true, data: d, summary: `${d.mount} has ${d.freeGB} GB free of ${d.totalGB} GB (${Math.round((1 - d.freeGB / d.totalGB) * 100)}% used).${!drive ? ' Ask with deep analysis to list the largest folders.' : ''}` };
        if (drive) return { ok: false, summary: `Drive ${letter}: not found. Drives: ${drives}.` };
      }
      let p = a.path.replace(/^~|%USERPROFILE%/i, os.homedir());
      if (/^(downloads|documents|desktop|pictures|videos|music)$/i.test(p)) p = path.join(os.homedir(), p[0].toUpperCase() + p.slice(1).toLowerCase());
      if (isExcludedReal(p)) return { ok: false, summary: EXCLUSION_REFUSAL };
      // Privacy exclusions: a folder that contains an excluded folder is measured by a pruning walk that never enters it.
      const ex = excludedPaths();
      const pruned = containsExcluded(p, ex);
      const script = `$ex=@(${ex.map(psq).join(',')})
function X($q){ $n=$q.ToLower().TrimEnd('\\'); foreach($e in $ex){ if($n -eq $e -or $n.StartsWith($e+'\\')){ return $true } }; return $false }
function C($q){ $n=$q.ToLower().TrimEnd('\\')+'\\'; foreach($e in $ex){ if($e.StartsWith($n)){ return $true } }; return $false }
function Sz($d){ $s=0; foreach($i in @(Get-ChildItem -LiteralPath $d -Force -ErrorAction SilentlyContinue)){ if(X $i.FullName){ continue }; if($i.PSIsContainer){ if(-not ($i.Attributes -band [IO.FileAttributes]::ReparsePoint)){ $s+=Sz $i.FullName } } else { $s+=$i.Length } }; return $s }
@(Get-ChildItem -LiteralPath ${psq(p)} -Directory -Force -ErrorAction SilentlyContinue | Where-Object { -not (X $_.FullName) } | ForEach-Object { if (C $_.FullName) { $s=Sz $_.FullName } else { $s=(Get-ChildItem -LiteralPath $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum }; [pscustomobject]@{Name=$_.Name; GB=[math]::Round($s/1GB,2)} } | Sort-Object GB -Descending | Select-Object -First ${a.top}) | ConvertTo-Json -Compress`;
      const rows = arr(await runPSJson<any[]>(script, 90000));
      return { ok: true, data: rows, summary: `Largest folders in ${p}: ` + rows.map((r: any) => `${r.Name} ${r.GB} GB`).join(', ') + (pruned ? " (privacy-excluded folders were skipped, not measured)" : "") + `. Drives: ${drives}.` };
    },
  },
  {
    name: 'startup_programs', domain: 'hardware', description: 'List programs that start with Windows, or disable one (registry Run keys of the current user).',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'disable'], default: 'list' }, name: { type: 'string' } } },
    tier: (a: any) => (a.action === 'disable' ? 2 : 1),
    describe: (a: any) => a.action === 'disable' ? `DISABLE startup entry "${a.name}" (it will no longer launch at Windows login; a backup is saved in the vault)` : 'List startup programs',
    examples: ['What runs at startup?', 'Disable Discord from startup'],
    run: async (a: any) => {
      if (a.action === 'disable') {
        if (!a.name) return { ok: false, summary: 'Which startup entry?' };
        const script = `$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'; $p=Get-ItemProperty $k; $n=($p.PSObject.Properties | Where-Object { $_.Name -like ${psq('*' + a.name + '*')} -and $_.Name -notlike 'PS*' } | Select-Object -First 1)
if (-not $n) { throw 'No HKCU startup entry matches ${String(a.name).replace(/'/g, '')}. (Machine-wide entries need admin; use Task Manager > Startup.)' }
$b=Join-Path ${psq(path.join(paths.vault, 'knowledge'))} 'startup-backup.reg.txt'; Add-Content $b ("{0}\`t{1}\`t{2}" -f (Get-Date -Format s), $n.Name, $n.Value)
Remove-ItemProperty $k -Name $n.Name; $n.Name`;
        const r = await runPS(script);
        return r.code === 0 ? { ok: true, summary: `Disabled startup entry ${r.stdout.trim()} (backup saved to vault/knowledge/startup-backup.reg.txt).` } : { ok: false, summary: r.stderr.split('\n')[0] };
      }
      const rows = arr(await runPSJson<any[]>(`@(Get-CimInstance Win32_StartupCommand | Select-Object Name, Command, Location, User) | ConvertTo-Json -Compress`));
      return { ok: true, data: rows, summary: `${rows.length} startup programs: ` + rows.map((r: any) => `${r.Name} (${String(r.Location).replace(/.*\\/, '')})`).join(', ') };
    },
  },
  {
    name: 'clean_temp_files', domain: 'hardware', description: 'Scan (dry run) or safely delete temp files older than N hours from the user and Windows temp folders only.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['scan', 'clean'], default: 'scan' }, minAgeHours: { type: 'number', minimum: 1, default: 24 } } },
    tier: (a: any) => (a.action === 'clean' ? 2 : 1),
    describe: (a: any) => {
      if (a.action !== 'clean') return 'Scan temp folders';
      const s = scanTemp(a.minAgeHours ?? 24);
      return `PERMANENTLY DELETE ${s.files.length} temp files (${(s.totalBytes / 1048576).toFixed(1)} MB) older than ${a.minAgeHours ?? 24}h from: ${tempRoots().join(', ')}`;
    },
    examples: ['Clean my temp files', 'How much junk is in temp?', 'temp file clean koro'],
    run: async (a: any) => {
      const s = scanTemp(a.minAgeHours);
      if (a.action !== 'clean') return { ok: true, data: { count: s.files.length, bytes: s.totalBytes }, summary: `${s.files.length} temp files older than ${a.minAgeHours}h, ${(s.totalBytes / 1048576).toFixed(1)} MB reclaimable. Say "clean temp files" to delete them (requires approval).` };
      const roots = tempRoots();
      let freed = 0, deleted = 0, skipped = 0;
      for (const f of s.files) {
        const rp = path.resolve(f.path).toLowerCase();
        if (!roots.some((r) => rp.startsWith(r + path.sep))) { skipped++; continue; } // hard safety fence
        try { fs.unlinkSync(f.path); freed += f.size; deleted++; } catch { skipped++; }
      }
      return { ok: true, data: { deleted, skipped, freed }, summary: `Deleted ${deleted} temp files, freed ${(freed / 1048576).toFixed(1)} MB (${skipped} in use/skipped).` };
    },
  },
  {
    name: 'network_diagnostics', domain: 'hardware', description: 'Network diagnostics: ping a host, DNS lookup, active adapters and IPs, and internet connectivity check.',
    parameters: { type: 'object', properties: { host: { type: 'string', default: '8.8.8.8' }, mode: { type: 'string', enum: ['full', 'ping', 'dns', 'adapters'], default: 'full' } } },
    tier: 1, describe: (a: any) => `Run network diagnostics against ${a.host}`,
    examples: ['Is my internet working?', 'Ping google.com', 'net slow keno?'],
    run: async (a: any) => {
      const script = `
$o=[ordered]@{}
if ('${a.mode}' -in 'full','ping') { $p=Test-Connection -ComputerName ${psq(a.host)} -Count 4 -ErrorAction SilentlyContinue; if ($p) { $lat=@($p | ForEach-Object { if ($_.PSObject.Properties['ResponseTime']) { $_.ResponseTime } else { $_.Latency } }); $o.ping=@{ sent=4; received=@($p).Count; avgMs=[math]::Round(($lat | Measure-Object -Average).Average,1) } } else { $o.ping=@{sent=4;received=0} } }
if ('${a.mode}' -in 'full','dns') { try { $o.dns=@((Resolve-DnsName 'google.com' -Type A -ErrorAction Stop | Where-Object IPAddress | Select-Object -First 2).IPAddress) } catch { $o.dns='FAILED' } }
if ('${a.mode}' -in 'full','adapters') { $o.adapters=@(Get-NetIPConfiguration | Where-Object { $_.NetAdapter.Status -eq 'Up' } | ForEach-Object { [pscustomobject]@{ Name=$_.InterfaceAlias; IPv4=($_.IPv4Address.IPAddress -join ','); Gateway=($_.IPv4DefaultGateway.NextHop -join ','); DNS=($_.DNSServer.ServerAddresses -join ',') } }) }
$o | ConvertTo-Json -Depth 4 -Compress`;
      const j: any = await runPSJson(script, 40000);
      const parts: string[] = [];
      if (j.ping) parts.push(j.ping.received ? `Ping ${a.host}: ${j.ping.received}/4 replies, avg ${j.ping.avgMs} ms` : `Ping ${a.host}: no replies (host down or ICMP blocked)`);
      if (j.dns) parts.push(j.dns === 'FAILED' ? 'DNS resolution FAILED' : `DNS OK (google.com → ${arr(j.dns).join(', ')})`);
      if (j.adapters) parts.push('Adapters: ' + arr(j.adapters).map((x: any) => `${x.Name} ${x.IPv4} gw ${x.Gateway}`).join('; '));
      return { ok: true, data: j, summary: parts.join('. ') + '.' };
    },
  },
  {
    name: 'windows_service', domain: 'hardware', description: 'Check the status of a Windows service, list running services matching a name, or restart a service.',
    parameters: { type: 'object', properties: { action: { type: 'string', enum: ['status', 'restart'], default: 'status' }, name: { type: 'string' } }, required: ['name'] },
    tier: (a: any) => (a.action === 'restart' ? 2 : 1),
    describe: (a: any) => a.action === 'restart' ? `RESTART Windows service "${a.name}" (may need administrator rights; dependent services restart too)` : `Check service ${a.name}`,
    examples: ['Is the print spooler running?', 'Restart the Windows Audio service'],
    run: async (a: any) => {
      if (a.action === 'restart') {
        const r = await runPS(`$s=Get-Service | Where-Object { $_.Name -like ${psq(a.name)} -or $_.DisplayName -like ${psq('*' + a.name + '*')} } | Select-Object -First 1; if(-not $s){throw 'Service not found'}; Restart-Service -InputObject $s -Force; (Get-Service $s.Name).Status.ToString() + ' ' + $s.DisplayName`, 60000);
        return r.code === 0 ? { ok: true, summary: `Restarted: ${r.stdout.trim()}.` } : { ok: false, summary: 'Restart failed (administrator rights may be required): ' + r.stderr.split('\n')[0] };
      }
      const rows = arr(await runPSJson<any[]>(`@(Get-Service | Where-Object { $_.Name -like ${psq('*' + a.name + '*')} -or $_.DisplayName -like ${psq('*' + a.name + '*')} } | Select-Object -First 10 Name, DisplayName, @{n='Status';e={$_.Status.ToString()}}, @{n='StartType';e={$_.StartType.ToString()}}) | ConvertTo-Json -Compress`));
      if (!rows.length) return { ok: false, summary: `No service matches "${a.name}".` };
      return { ok: true, data: rows, summary: rows.map((r: any) => `${r.DisplayName} (${r.Name}): ${r.Status}, ${r.StartType}`).join('; ') };
    },
  },
];
