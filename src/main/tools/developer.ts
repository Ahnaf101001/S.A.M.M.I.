import * as fs from 'fs';
import * as path from 'path';
import { shellPolicy, SHELL_REFUSAL, isExcludedReal, EXCLUSION_REFUSAL } from '../exclusion';
import type { ToolDef, Tier } from './registry';
import { runProcess, runPSJson } from '../ps';

const READONLY_CMDS = new Set([
  'dir', 'ls', 'gci', 'cat', 'type', 'gc', 'echo', 'write-output', 'where', 'where.exe', 'whoami', 'hostname', 'ipconfig', 'systeminfo', 'tasklist',
  'netstat', 'ping', 'tracert', 'nslookup', 'pwd', 'cd', 'set-location', 'date', 'ver', 'tree', 'findstr', 'select-string', 'sls', 'measure-object',
  'select-object', 'where-object', 'sort-object', 'format-table', 'format-list', 'ft', 'fl', 'group-object', 'convertto-json', 'out-string', 'resolve-dnsname',
  'node', 'python', 'py', 'npm', 'pip', 'git', 'nvidia-smi', 'wsl', 'docker', 'ollama', 'code', 'java', 'dotnet', 'go', 'cargo', 'rustc', 'gcc',
]);
// sub-commands of multi-purpose tools that are read-only
const READONLY_SUB: Record<string, RegExp> = {
  git: /^(status|log|diff|show|branch|remote|rev-parse|describe|blame|shortlog|ls-files|tag|config\s+--get|--version)\b/i,
  npm: /^(ls|list|view|outdated|-v|--version|config\s+get|root|bin|help)\b/i,
  pip: /^(list|show|freeze|--version|-v)\b/i,
  node: /^(-v|--version|-e\s+["']?console\.log)/i,
  python: /^(--version|-V|-c\s+["']?print)/i, py: /^(-0p?|--version|-V)\b/i,
  docker: /^(ps|images|version|info|logs|inspect)\b/i, wsl: /^(-l|--list|--status)\b/i, ollama: /^(list|ps|show|--version)\b/i,
  code: /^(--version|--list-extensions)\b/i, java: /^(-version|--version)\b/i, dotnet: /^(--info|--version|--list-sdks)\b/i,
  go: /^(version|env)\b/i, cargo: /^(--version|tree)\b/i, rustc: /^(--version)\b/i, gcc: /^(--version)\b/i, 'nvidia-smi': /^|/,
};

/** Classify a shell command: tier 1 only if every segment is a known read-only command and there's no redirection. */
export function classifyShell(cmd: string): Tier {
  if (/(^|[^2])>{1,2}|\bout-file\b|\btee\b|`|\$\(|\binvoke-expression\b|\biex\b|\bstart-process\b/i.test(cmd)) return 2;
  const segments = cmd.split(/\|\||&&|[|;&\n]/).map((s) => s.trim()).filter(Boolean);
  if (!segments.length) return 2;
  for (const seg of segments) {
    const m = seg.match(/^([\w.\-]+)\s*(.*)$/);
    if (!m) return 2;
    const verb = m[1].toLowerCase(), rest = m[2];
    if (/^(get|test|measure|select|find|resolve|show|search|compare|read)-/i.test(verb)) continue;
    if (!READONLY_CMDS.has(verb)) return 2;
    const sub = READONLY_SUB[verb];
    if (sub && !sub.test(rest.trim())) return 2;
  }
  return 1;
}

const arr = <T>(x: T | T[] | null | undefined): T[] => (x == null ? [] : Array.isArray(x) ? x : [x]);

function detectScripts(dir: string): Record<string, string> {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts ?? {}; } catch { return {}; }
}

export const developerTools: ToolDef[] = [
  {
    name: 'run_shell', domain: 'developer', description: 'Run a PowerShell or CMD command and return its output. Read-only commands run immediately; anything that could change the system requires approval.',
    parameters: { type: 'object', properties: { command: { type: 'string' }, shell: { type: 'string', enum: ['powershell', 'cmd'], default: 'powershell' }, cwd: { type: 'string' }, timeoutSec: { type: 'integer', minimum: 1, maximum: 600, default: 60 } }, required: ['command'] },
    tier: (a: any) => classifyShell(a.command),
    describe: (a: any) => `Run ${a.shell === 'cmd' ? 'CMD' : 'PowerShell'} command: ${a.command}${a.cwd ? `  (in ${a.cwd})` : ''}`,
    examples: ['Run ipconfig', 'What node version do I have?', 'Run git status in H:\\projects\\app'],
    run: async (a: any) => {
      const pol = shellPolicy(a.command, a.cwd);
      if (!pol.ok) return { ok: false, summary: SHELL_REFUSAL(pol.reason!) };
      const args = a.shell === 'cmd' ? ['/d', '/s', '/c', a.command] : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', a.command];
      const r = await runProcess(a.shell === 'cmd' ? 'cmd.exe' : 'powershell.exe', args, a.timeoutSec * 1000, a.cwd);
      const out = (r.stdout + (r.stderr ? '\n[stderr]\n' + r.stderr : '')).trim();
      return { ok: r.code === 0, data: { code: r.code, timedOut: r.timedOut }, summary: `Exit ${r.code}${r.timedOut ? ' (timed out)' : ''}.\n${out.slice(-6000) || '(no output)'}` };
    },
  },
  {
    name: 'git_inspect', domain: 'developer', description: 'Inspect a Git repository: status, diff (stat or full), recent history, or branches.',
    parameters: { type: 'object', properties: { repo: { type: 'string', description: 'Repository folder' }, action: { type: 'string', enum: ['status', 'diff', 'diff_full', 'log', 'branches'], default: 'status' }, count: { type: 'integer', minimum: 1, maximum: 100, default: 10 } }, required: ['repo'] },
    tier: 1, describe: (a: any) => `git ${a.action} in ${a.repo}`,
    examples: ['What changed in my repo H:\\code\\site?', 'Show the last 5 commits', 'git status dekhao'],
    run: async (a: any) => {
      if (isExcludedReal(a.repo)) return { ok: false, summary: EXCLUSION_REFUSAL };
      const map: Record<string, string[]> = {
        status: ['status', '--short', '--branch'], diff: ['diff', '--stat'], diff_full: ['diff'], log: ['log', `-n${a.count}`, '--pretty=format:%h %ad %an %s', '--date=short'], branches: ['branch', '-a', '-vv'],
      };
      const r = await runProcess('git', ['-C', a.repo, ...map[a.action]], 30000);
      if (r.code !== 0) return { ok: false, summary: r.stderr.trim() || 'git failed' };
      return { ok: true, summary: r.stdout.trim().slice(0, 8000) || '(clean / nothing to show)' };
    },
  },
  {
    name: 'tail_log', domain: 'developer', description: 'Show the last N lines of a log/text file, optionally filtering lines containing a keyword (e.g. ERROR).',
    parameters: { type: 'object', properties: { file: { type: 'string' }, lines: { type: 'integer', minimum: 1, maximum: 2000, default: 50 }, filter: { type: 'string' } }, required: ['file'] },
    tier: 1, describe: (a: any) => `Tail ${a.file}`,
    examples: ['Tail the S.A.M.M.I. log', 'Show errors in H:\\app\\server.log'],
    run: async (a: any) => {
      let f = a.file;
      if (isExcludedReal(f)) return { ok: false, summary: EXCLUSION_REFUSAL };
      if (/sammi|s\.a\.m\.m\.i/i.test(f) && !fs.existsSync(f)) f = path.join(__dirname, '..', '..', '..', 'logs', 'sammi.log');
      if (!fs.existsSync(f)) return { ok: false, summary: `File not found: ${f}` };
      const size = fs.statSync(f).size;
      const fd = fs.openSync(f, 'r');
      const len = Math.min(size, 2_000_000);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      fs.closeSync(fd);
      let lines = buf.toString('utf8').split(/\r?\n/);
      if (a.filter) lines = lines.filter((l) => l.toLowerCase().includes(a.filter.toLowerCase()));
      const out = lines.slice(-a.lines).join('\n');
      return { ok: true, summary: out || '(no matching lines)' };
    },
  },
  {
    name: 'localhost_ports', domain: 'developer', description: 'List listening TCP ports on this machine with the owning process (find what is using port 3000, etc.).',
    parameters: { type: 'object', properties: { port: { type: 'integer', minimum: 1, maximum: 65535 } } },
    tier: 1, describe: (a: any) => `Inspect listening ports${a.port ? ' ' + a.port : ''}`,
    examples: ['What is running on port 3000?', 'List my localhost servers'],
    run: async (a: any) => {
      const rows = arr(await runPSJson<any[]>(`@(Get-NetTCPConnection -State Listen ${a.port ? `-LocalPort ${a.port}` : ''} -ErrorAction SilentlyContinue | Sort-Object LocalPort -Unique | Select-Object LocalAddress, LocalPort, OwningProcess, @{n='Process';e={(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName}}) | ConvertTo-Json -Compress`));
      if (!rows.length) return { ok: true, summary: a.port ? `Nothing is listening on port ${a.port}.` : 'No listening ports found.' };
      const dev = rows.filter((r: any) => r.LocalPort >= 1024 && r.LocalPort < 49152);
      return { ok: true, data: rows, summary: (a.port ? '' : `${rows.length} listening ports. User/dev ports: `) + (a.port ? rows : dev).slice(0, 40).map((r: any) => `${r.LocalAddress}:${r.LocalPort} → ${r.Process} (PID ${r.OwningProcess})`).join('; ') };
    },
  },
  {
    name: 'run_project_script', domain: 'developer', description: 'Run a project build/test/lint script (npm/pnpm/yarn script, pytest, cargo, dotnet) in a project folder and report the result.',
    parameters: { type: 'object', properties: { project: { type: 'string', description: 'Project folder' }, script: { type: 'string', description: 'e.g. "test", "build", "lint"; or "list" to show available scripts' } }, required: ['project', 'script'] },
    tier: (a: any) => (a.script === 'list' ? 1 : 2),
    describe: (a: any) => `Run project script "${a.script}" in ${a.project} (executes project code)`,
    examples: ['Run the tests in H:\\code\\api', 'Build my project', 'List the scripts in this project'],
    run: async (a: any) => {
      const dir = a.project;
      if (isExcludedReal(dir)) return { ok: false, summary: EXCLUSION_REFUSAL };
      if (!fs.existsSync(dir)) return { ok: false, summary: `Folder not found: ${dir}` };
      const scripts = detectScripts(dir);
      if (a.script === 'list') return { ok: true, summary: Object.keys(scripts).length ? 'Scripts: ' + Object.entries(scripts).map(([k, v]) => `${k} → ${v}`).join('; ') : 'No package.json scripts found.' };
      let cmd: string;
      if (scripts[a.script]) cmd = `npm run ${a.script} --silent`;
      else if (fs.existsSync(path.join(dir, 'Cargo.toml'))) cmd = `cargo ${a.script}`;
      else if (/test/.test(a.script) && (fs.existsSync(path.join(dir, 'pytest.ini')) || fs.existsSync(path.join(dir, 'pyproject.toml')))) cmd = 'python -m pytest -q';
      else if (fs.readdirSync(dir).some((f) => /\.(sln|csproj)$/.test(f))) cmd = `dotnet ${a.script}`;
      else return { ok: false, summary: `No script "${a.script}" found. Available: ${Object.keys(scripts).join(', ') || 'none'}` };
      const t0 = Date.now();
      const r = await runProcess('cmd.exe', ['/d', '/s', '/c', cmd], 600000, dir);
      const out = (r.stdout + '\n' + r.stderr).trim();
      return { ok: r.code === 0, summary: `${cmd} → exit ${r.code} in ${((Date.now() - t0) / 1000).toFixed(1)}s.\n${out.slice(-4000)}` };
    },
  },
];
