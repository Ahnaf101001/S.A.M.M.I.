// Generates assets/icon.png (256), assets/tray.png (32) and assets/icon.ico — no external tools needed.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const CRC_TABLE = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, px) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; px.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function draw(size) {
  const px = Buffer.alloc(size * size * 4);
  const c = size / 2, S = 4; // 4x4 supersampling
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const dx = (x + (sx + 0.5) / S - c) / c, dy = (y + (sy + 0.5) / S - c) / c;
      const d = Math.hypot(dx, dy), ang = Math.atan2(dy, dx);
      let pr = 0, pg = 0, pb = 0, pa = 0;
      if (d <= 0.98) { pr = 4; pg = 12; pb = 26; pa = 255; } // dark disc
      const ring = (rad, w) => Math.abs(d - rad) < w;
      const cy = [34, 211, 238], em = [52, 211, 153];
      let col = null;
      if (ring(0.86, 0.05) && (Math.sin(ang * 3) > -0.6)) col = cy;
      else if (ring(0.68, 0.035) && Math.sin(ang * 5 + 1) > -0.2) col = em;
      else if (ring(0.5, 0.03)) col = cy;
      else if (d < 0.26) { const k = 1 - d / 0.26; col = [34 + 180 * k, 211 + 40 * k, 238 + 17 * k].map((v) => Math.min(255, v)); }
      if (col) { pr = col[0]; pg = col[1]; pb = col[2]; pa = 255; }
      r += pr; g += pg; b += pb; a += pa;
    }
    const n = S * S, i = (y * size + x) * 4;
    px[i] = r / n; px[i + 1] = g / n; px[i + 2] = b / n; px[i + 3] = a / n;
  }
  return png(size, px);
}

const out = path.join(__dirname, '..', 'assets');
fs.mkdirSync(out, { recursive: true });
const big = draw(256), tray = draw(32), mid = draw(48);
fs.writeFileSync(path.join(out, 'icon.png'), big);
fs.writeFileSync(path.join(out, 'tray.png'), tray);
// ICO with embedded PNGs (Vista+)
const imgs = [[256, big], [48, mid], [32, tray]];
const header = Buffer.alloc(6); header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(imgs.length, 4);
let offset = 6 + 16 * imgs.length;
const dir = imgs.map(([s, data]) => { const e = Buffer.alloc(16); e[0] = s >= 256 ? 0 : s; e[1] = s >= 256 ? 0 : s; e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6); e.writeUInt32LE(data.length, 8); e.writeUInt32LE(offset, 12); offset += data.length; return e; });
fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([header, ...dir, ...imgs.map((i) => i[1])]));
console.log('icons written to', out);
