// Builds the S.A.M.M.I. documentation pack (run with: npm run docs  →  electron scripts/build-docs.js)
//  1. Injects the live tool reference (from the compiled tool registry) into the User Manual
//  2. Renders an annotated HUD screenshot (numbered callouts)
//  3. Converts every Guide/*.md into a styled, paginated PDF via Chromium printToPDF
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { marked } = require('marked');

const ROOT = path.resolve(__dirname, '..');
const GUIDE = path.resolve(ROOT, '..', 'Guide');
const IMG = path.join(GUIDE, 'images');
const DOCS = ['SAMMI_Installation_Guide', 'SAMMI_User_Manual', 'SAMMI_Start_and_Stop_System_Guide'];

app.disableHardwareAcceleration();
app.on('window-all-closed', () => { /* keep running between temporary windows */ });

function toolReference() {
  const { createRegistry } = require(path.join(ROOT, 'dist', 'main', 'tools'));
  const reg = createRegistry();
  const DOMAIN = { os: 'Window & OS control', hardware: 'Hardware diagnostics & PC optimization', memory: 'Memory vault & files', developer: 'Developer & terminal', web: 'Live web research & real-time info', productivity: 'Productivity & background scheduler', vision: 'Multimodal vision', media: 'Image & video creation (Media Studio)' };
  const tierLabel = (t) => {
    if (typeof t.tier === 'number') return t.tier === 1 ? 'Tier 1' : '**Tier 2**';
    return 'Tier 1 / **Tier 2**¹';
  };
  let md = '';
  let n = 0;
  for (const [d, title] of Object.entries(DOMAIN)) {
    const tools = reg.list().filter((t) => t.domain === d);
    if (!tools.length) continue;
    md += `\n### ${title} (${tools.length})\n\n| # | Tool | What it does | Safety | Example prompts |\n|---|---|---|---|---|\n`;
    for (const t of tools) {
      n++;
      md += `| ${n} | \`${t.name}\` | ${t.description.replace(/\|/g, '\\|')} | ${tierLabel(t)} | ${t.examples.map((e) => `*"${e.replace(/\|/g, '/')}"*`).join('<br>')} |\n`;
    }
  }
  md += `\n¹ *Dynamic tier: read/list/scan/draft actions are Tier 1; the destructive variant (disable, clean, restart, replace, send, risky hotkey, mutating command) is Tier 2.*\n\n**Total: ${n} tools.**\n`;
  return md;
}

function injectTools() {
  const f = path.join(GUIDE, 'SAMMI_User_Manual.md');
  let s = fs.readFileSync(f, 'utf8');
  s = s.replace(/<!-- TOOLS:START -->[\s\S]*?<!-- TOOLS:END -->/, `<!-- TOOLS:START -->\n${toolReference()}\n<!-- TOOLS:END -->`);
  fs.writeFileSync(f, s, 'utf8');
}

async function annotate() {
  const src = path.join(IMG, 'hud-overview.png');
  if (!fs.existsSync(src)) return;
  // [number, x%, y%] on the 1360x840 capture
  const pins = [
    [1, 15.5, 3.4], [2, 40.6, 3.4], [3, 58.3, 7.6], [4, 66.7, 7.6], [5, 75.9, 7.6], [6, 82, 7.6], [7, 85.8, 7.6], [8, 88.8, 7.6], [9, 94.6, 7.6],
    [10, 16, 11.6], [11, 48.5, 11.1], [12, 64, 36], [13, 57, 85.7], [14, 85.6, 11.6],
    [15, 3.2, 90.3], [16, 30, 92.9], [17, 62, 90.6], [18, 79.4, 90.6], [19, 88.3, 90.6], [20, 96, 90.6],
  ];
  const html = `<html><body style="margin:0;background:#030812"><div style="position:relative;width:1360px;height:840px">
    <img src="${pathToFileURL(src)}" style="width:1360px;height:840px;display:block">
    ${pins.map(([n, x, y]) => `<div style="position:absolute;left:${x}%;top:${y}%;transform:translate(-50%,-50%);width:26px;height:26px;border-radius:50%;background:#f59e0b;color:#111;font:700 14px Segoe UI;display:grid;place-items:center;box-shadow:0 0 0 3px rgba(3,8,18,.9),0 0 14px #f59e0b">${n}</div>`).join('')}
  </div></body></html>`;
  const tmp = path.join(IMG, '_annot.html');
  fs.writeFileSync(tmp, html);
  const w = new BrowserWindow({ width: 1360, height: 840, show: false, useContentSize: true, webPreferences: { offscreen: true } });
  await w.loadFile(tmp);
  await new Promise((r) => setTimeout(r, 500));
  const img = await w.webContents.capturePage({ x: 0, y: 0, width: 1360, height: 840 });
  fs.writeFileSync(path.join(IMG, 'hud-annotated.png'), img.toPNG());
  w.destroy();
  fs.unlinkSync(tmp);
}

const CSS = `
@page { size: A4; margin: 16mm 14mm 18mm 14mm; }
* { box-sizing: border-box; }
body { font-family: "Segoe UI", "Nirmala UI", "Vrinda", sans-serif; color: #0f172a; font-size: 10.5pt; line-height: 1.5; margin: 0; }
.cover { height: 255mm; display: flex; flex-direction: column; justify-content: center; align-items: flex-start; padding: 0 10mm;
  background: radial-gradient(600px 400px at 70% 40%, rgba(34,211,238,.25), transparent 60%), linear-gradient(160deg, #020617, #061325 60%, #03101c); color: #e0f2fe; page-break-after: always; border-radius: 4px; }
.cover .logo { width: 70px; height: 70px; border-radius: 50%; margin-bottom: 26px; background: radial-gradient(circle, #22d3ee 0 18%, transparent 19% 38%, #34d399 39% 43%, transparent 44% 60%, rgba(34,211,238,.5) 61% 64%, transparent 65%); box-shadow: 0 0 40px rgba(34,211,238,.6); }
.cover .brand { letter-spacing: .45em; font-size: 13pt; color: #67e8f9; font-weight: 600; }
.cover h1 { font-size: 34pt; margin: 10px 0 6px; color: #fff; border: 0; }
.cover .sub { color: #94a3b8; font-size: 12pt; }
.cover .meta { margin-top: 40px; color: #64748b; font-size: 9.5pt; }
.cover img { margin-top: 30px; width: 100%; border-radius: 10px; border: 1px solid rgba(34,211,238,.35); box-shadow: 0 10px 40px rgba(0,0,0,.6); }
h1 { font-size: 21pt; color: #0e7490; border-bottom: 2px solid #22d3ee; padding-bottom: 4px; margin-top: 0; }
h2 { font-size: 14.5pt; color: #0f172a; margin-top: 22px; padding-left: 10px; border-left: 4px solid #22d3ee; page-break-after: avoid; }
h3 { font-size: 12pt; color: #0e7490; margin-top: 16px; page-break-after: avoid; }
p, li { orphans: 3; widows: 3; }
a { color: #0e7490; text-decoration: none; }
code { font-family: Consolas, "Cascadia Mono", monospace; font-size: 9pt; background: #ecfeff; color: #155e75; padding: 1px 4px; border-radius: 3px; }
pre { background: #0b1220; color: #e2e8f0; padding: 10px 12px; border-radius: 8px; font-size: 8.6pt; line-height: 1.45; white-space: pre-wrap; page-break-inside: avoid; border-left: 3px solid #22d3ee; }
pre code { background: none; color: inherit; padding: 0; }
table { border-collapse: collapse; width: 100%; margin: 10px 0 14px; font-size: 9pt; page-break-inside: auto; }
tr { page-break-inside: avoid; }
th { background: #0e7490; color: #fff; text-align: left; padding: 6px 7px; font-weight: 600; }
td { border-bottom: 1px solid #e2e8f0; padding: 5px 7px; vertical-align: top; }
tr:nth-child(even) td { background: #f8fafc; }
td img { width: 100%; border-radius: 6px; border: 1px solid #cbd5e1; }
blockquote { margin: 12px 0; padding: 8px 14px; background: #ecfeff; border-left: 4px solid #06b6d4; border-radius: 0 6px 6px 0; color: #164e63; }
img { max-width: 100%; border-radius: 8px; border: 1px solid #cbd5e1; page-break-inside: avoid; display: block; margin: 8px auto; }
hr { border: 0; border-top: 1px solid #e2e8f0; margin: 18px 0; }
`;

async function toPdf(name) {
  const mdPath = path.join(GUIDE, name + '.md');
  let md = fs.readFileSync(mdPath, 'utf8');
  const title = (md.match(/^#\s+(.+)$/m) || [, name])[1].replace(/^S\.A\.M\.M\.I\.\s*[—-]\s*/, '');
  md = md.replace(/^#\s+.+\n+\*\*Sophisticated Adaptive[^\n]*\n/, ''); // title goes on the cover
  const body = marked.parse(md, { gfm: true });
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${CSS}</style></head><body>
    <section class="cover"><div class="logo"></div><div class="brand">S.A.M.M.I.</div><h1>${title}</h1>
      <div class="sub">Sophisticated Adaptive Multimodal Machine Intelligence</div>
      <img src="images/hud-overview.png">
      <div class="meta">Version 1.0 · ${new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })} · H:\\S.A.M.M.I\\S.A.M.M.I</div></section>
    ${body}</body></html>`;
  const tmp = path.join(GUIDE, `_${name}.html`);
  fs.writeFileSync(tmp, html, 'utf8');
  const w = new BrowserWindow({ show: false, width: 1000, height: 1400 });
  await w.loadFile(tmp);
  await w.webContents.executeJavaScript('Promise.all([...document.images].map(i => i.complete ? 1 : new Promise(r => { i.onload = i.onerror = r; })))');
  const pdf = await w.webContents.printToPDF({
    printBackground: true, pageSize: 'A4', displayHeaderFooter: true,
    headerTemplate: '<div></div>',
    footerTemplate: `<div style="width:100%;font-size:7.5pt;color:#64748b;padding:0 14mm;display:flex;justify-content:space-between;font-family:Segoe UI"><span>S.A.M.M.I. · ${title}</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`,
    margins: { top: 0.55, bottom: 0.7, left: 0.5, right: 0.5 },
  });
  fs.writeFileSync(path.join(GUIDE, name + '.pdf'), pdf);
  w.destroy();
  fs.unlinkSync(tmp);
  console.log(`  ${name}.pdf  ${(pdf.length / 1024).toFixed(0)} KB`);
}

app.whenReady().then(async () => {
  try {
    injectTools();
    await annotate();
    for (const d of DOCS) await toPdf(d);
    console.log('docs built in', GUIDE);
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
});
