const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const dst = path.join(root, 'dist', 'renderer');
fs.mkdirSync(dst, { recursive: true });
fs.copyFileSync(path.join(root, 'src', 'renderer', 'index.html'), path.join(dst, 'index.html'));
console.log('static files copied');
