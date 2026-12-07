import * as path from 'path';
import * as fs from 'fs';

// Code root = folder containing package.json (dist/main/.. /..). Inside an installed build this is …\resources\app.asar.
export const ROOT = path.resolve(__dirname, '..', '..');

/** True when running from an installed (electron-builder) package. */
export const PACKAGED = /[\\/]app\.asar([\\/]|$)/i.test(ROOT);

/** Resources folder of an installed build (holds python/, Guide/, scripts/ copied as extraResources). */
const RESOURCES = PACKAGED ? path.dirname(ROOT) : ROOT;

/**
 * Writable data root. Dev / portable-folder install: the project folder itself (H:\S.A.M.M.I\S.A.M.M.I).
 * Installed build: %LOCALAPPDATA%\S.A.M.M.I (asar is read-only). SAMMI_DATA overrides both.
 */
export const DATA = process.env.SAMMI_DATA
  ? path.resolve(process.env.SAMMI_DATA)
  : PACKAGED ? path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local'), 'S.A.M.M.I') : ROOT;

let vaultOverride: string | null = null;

export const paths = {
  root: ROOT,
  data: DATA,
  get vault() { return vaultOverride ?? path.join(DATA, 'vault'); },
  logs: path.join(DATA, 'logs'),
  run: path.join(DATA, 'run'),
  config: path.join(DATA, 'config'),
  settingsFile: path.join(DATA, 'config', 'settings.json'),
  envFile: path.join(DATA, '.env'),
  media: path.join(DATA, 'outputs', 'media'),
  assets: path.join(ROOT, 'assets'),
  renderer: path.join(ROOT, 'dist', 'renderer'),
  /** stt_server.py + requirements (read-only in an installed build) */
  python: PACKAGED ? path.join(RESOURCES, 'python') : path.join(ROOT, 'python'),
  /** Python virtual environment for the local voice engine (writable). */
  venv: path.join(DATA, 'python', '.venv'),
  scripts: PACKAGED ? path.join(RESOURCES, 'scripts') : path.join(ROOT, 'scripts'),
  guide: PACKAGED ? path.join(RESOURCES, 'Guide') : path.resolve(ROOT, '..', 'Guide'),
  /** Default home of the local image engine (Setup-ImageEngine.ps1 installs ComfyUI here). */
  engines: PACKAGED ? path.join(DATA, 'Engines', 'ImageGen') : path.resolve(ROOT, '..', 'Engines', 'ImageGen'),
};

/** Used by tests to isolate the vault in a temp dir. */
export function setVaultRoot(p: string | null) { vaultOverride = p; }

export function ensureDir(p: string) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}
