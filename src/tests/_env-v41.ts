// Imported first by v41-features.test.ts: isolate settings, media and certificates in a temp data folder.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'sammi-v41-'));
process.env.SAMMI_DATA = TMP_DATA;
