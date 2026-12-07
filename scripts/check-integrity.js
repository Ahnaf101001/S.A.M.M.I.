// Integrity scan for the S.A.M.M.I. ecosystem: source tree, Installer output and the Android package.
// Usage: node scripts/check-integrity.js   (exit code 1 when a problem is found)
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const TOP = path.dirname(ROOT);
const problems = [];
const counts = {};
const bump = (k) => (counts[k] = (counts[k] || 0) + 1);
const bad = (file, msg) => problems.push(`${path.relative(TOP, file)}: ${msg}`);

const SKIP = /[\\/](node_modules|dist|\.venv|models|build[\\/]intermediates|__pycache__|\.git|outputs|logs|run|vault|win-unpacked|signing)([\\/]|$)/i;
const TEXT = /\.(ts|js|json|html|css|md|ps1|py|java|xml|nsh|bat|txt|yml|example)$/i;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (SKIP.test(p)) continue;
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const psFiles = [];
for (const f of walk(ROOT).concat(fs.existsSync(path.join(TOP, 'Guide')) ? walk(path.join(TOP, 'Guide')) : [])) {
  if (!TEXT.test(f) && !/\.env\.example$/.test(f)) continue;
  bump('text');
  const buf = fs.readFileSync(f);
  if (buf.length === 0) { bad(f, 'empty file'); continue; }
  let text;
  try { text = decoder.decode(buf); } catch { bad(f, 'not valid UTF-8 (corrupted bytes)'); continue; }
  if (text.includes('\u0000')) bad(f, 'contains NUL bytes');
  if (/Ð|Ã©|â€|в†’|вЂ”/.test(text) && !/check-integrity/.test(f)) bad(f, 'mojibake (double-encoded UTF-8)');
  const ext = path.extname(f).toLowerCase();
  if (ext === '.json') { try { JSON.parse(text.replace(/^﻿/, '')); bump('json'); } catch (e) { bad(f, 'invalid JSON: ' + e.message); } }
  if (ext === '.js') { try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); bump('js'); } catch (e) { bad(f, 'JS syntax: ' + String(e.stderr).split('\n').slice(0, 4).join(' ')); } }
  if (ext === '.html' && !/<\/html>\s*$/i.test(text)) bad(f, 'HTML looks truncated (no closing </html>)');
  if (ext === '.ps1') psFiles.push(f);
  if (ext === '.py') { try { execFileSync(path.join(ROOT, 'python', '.venv', 'Scripts', 'python.exe'), ['-m', 'py_compile', f], { stdio: 'pipe' }); bump('py'); } catch (e) { if (e.code !== 'ENOENT') bad(f, 'Python syntax: ' + String(e.stderr).slice(0, 200)); } }
  if (ext === '.java' && (text.match(/\{/g) || []).length !== (text.match(/\}/g) || []).length) bad(f, 'unbalanced braces (truncated?)');
}

// PowerShell: parse every script with the real parser
if (psFiles.length) {
  const script = `$bad=0; foreach ($f in $args) { $e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($f,[ref]$null,[ref]$e); if ($e) { $bad++; Write-Output ("PSERR|" + $f + "|" + $e[0].Message + " (line " + $e[0].Extent.StartLineNumber + ")") } }; Write-Output ("PSOK|" + ($args.Count - $bad))`;
  const tmp = path.join(require('os').tmpdir(), `sammi-psparse-${process.pid}.ps1`);
  fs.writeFileSync(tmp, script, 'utf8');
  let out = '';
  try { out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmp, ...psFiles], { encoding: 'utf8', windowsHide: true }); }
  finally { fs.rmSync(tmp, { force: true }); }
  for (const l of out.split(/\r?\n/)) {
    const [k, a, b] = l.split('|');
    if (k === 'PSERR') bad(a, 'PowerShell parse error: ' + b);
    if (k === 'PSOK') counts.ps1 = Number(a);
  }
}

// Installer output
const inst = path.join(TOP, 'Installer');
const pkg = require(path.join(ROOT, 'package.json'));
const setup = path.join(inst, `SAMMI-Setup-${pkg.version}.exe`);
if (fs.existsSync(setup)) {
  const b = fs.readFileSync(setup);
  if (b.length < 50e6) bad(setup, `installer is only ${(b.length / 1e6).toFixed(1)} MB (truncated?)`);
  if (b.readUInt16LE(0) !== 0x5a4d) bad(setup, 'not a Windows executable (missing MZ header)');
  const bm = setup + '.blockmap';
  if (!fs.existsSync(bm)) bad(setup, 'blockmap missing');
  counts.installer = `${(b.length / 1e6).toFixed(1)} MB`;
} else bad(setup, 'installer not built');
const asar = path.join(inst, 'win-unpacked', 'resources', 'app.asar');
if (fs.existsSync(asar)) {
  try {
    const list = require(path.join(ROOT, 'node_modules', '@electron', 'asar')).listPackage(asar);
    for (const need of ['/dist/main/main.js', '/dist/main/media/engine.js', '/dist/main/tools/launcher.js', '/dist/renderer/index.html', '/package.json']) if (!list.some((x) => x.replace(/\\/g, '/') === need)) bad(asar, 'missing ' + need);
    counts.asarFiles = list.length;
  } catch (e) { bad(asar, 'unreadable asar: ' + e.message); }
  for (const r of ['scripts/Setup-ImageEngine.ps1', 'scripts/Setup-Voice.ps1', 'python/stt_server.py', 'python/tts_server.py']) if (!fs.existsSync(path.join(inst, 'win-unpacked', 'resources', r))) bad(asar, 'resource missing: ' + r);
}

// Android package
const apk = path.join(TOP, 'APK', 'S.A.M.M.I.apk');
if (fs.existsSync(apk)) {
  const b = fs.readFileSync(apk);
  if (b.readUInt32LE(0) !== 0x04034b50) bad(apk, 'not a zip/APK');
  const eocd = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || b.length - eocd > 65557) bad(apk, 'truncated (no end-of-central-directory)');
  counts.apk = `${(b.length / 1024).toFixed(0)} KB`;
} else bad(apk, 'APK not built');

console.log('S.A.M.M.I. integrity scan');
console.log('  checked:', JSON.stringify(counts));
if (problems.length) { console.log(`  ✖ ${problems.length} problem(s):`); for (const p of problems) console.log('   - ' + p); process.exit(1); }
console.log('  ✔ no corrupted, truncated or broken files found');
