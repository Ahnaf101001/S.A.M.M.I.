// Self-signed TLS certificate for the companion phone API.
// Made once with Windows' own New-SelfSignedCertificate (no extra dependency), exported to a password-protected PFX in
// the config folder, and removed from the certificate store again. The phone app pins the certificate's SHA-256
// fingerprint, which it gets from the pairing QR code (or compares by eye on manual pairing), so no CA is involved.
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { runPS, psq } from './ps';

export interface TlsMaterial { pfx: Buffer; passphrase: string; fingerprint: string; der: Buffer; notAfter: string }

/** "AB:CD:…" → "abcd…" (64 hex chars), the form used in QR codes and by the app. */
export function compactFingerprint(fp: string): string { return fp.replace(/[^0-9a-f]/gi, '').toLowerCase(); }
/** Short form people can compare on two screens: first 16 hex chars in groups of four. */
export function shortFingerprint(fp: string): string { return (compactFingerprint(fp).slice(0, 16).match(/.{4}/g) ?? []).join(' ').toUpperCase(); }

/** SHA-256 fingerprint of a DER certificate (same value Android computes over the encoded certificate). */
export function derFingerprint(der: Buffer): string { return crypto.createHash('sha256').update(der).digest('hex'); }

function read(dir: string): TlsMaterial | null {
  const pfxF = path.join(dir, 'remote-tls.pfx'), passF = path.join(dir, 'remote-tls.pass'), derF = path.join(dir, 'remote-tls.cer');
  if (![pfxF, passF, derF].every((f) => fs.existsSync(f))) return null;
  try {
    const der = fs.readFileSync(derF);
    const x = new crypto.X509Certificate(der);
    if (Date.parse(x.validTo) - Date.now() < 7 * 86_400_000) return null; // renew a week before expiry
    return { pfx: fs.readFileSync(pfxF), passphrase: fs.readFileSync(passF, 'utf8').trim(), fingerprint: derFingerprint(der), der, notAfter: new Date(x.validTo).toISOString() };
  } catch { return null; }
}

/** Load the certificate from `dir`, creating it on first use (or when it is missing, broken or about to expire). */
export async function ensureTls(dir: string, opts: { force?: boolean; log?: (m: string) => void } = {}): Promise<TlsMaterial> {
  if (!opts.force) { const cur = read(dir); if (cur) return cur; }
  fs.mkdirSync(dir, { recursive: true });
  const pass = crypto.randomBytes(24).toString('base64url');
  const pfxF = path.join(dir, 'remote-tls.pfx'), derF = path.join(dir, 'remote-tls.cer'), passF = path.join(dir, 'remote-tls.pass');
  const tmpPfx = pfxF + '.new', tmpDer = derF + '.new';
  const script = `
$c = New-SelfSignedCertificate -Subject 'CN=S.A.M.M.I. companion' -DnsName 'sammi.local','localhost' -CertStoreLocation 'Cert:\\CurrentUser\\My' -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 -KeyExportPolicy Exportable -KeyUsage DigitalSignature,KeyEncipherment -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.1') -NotAfter (Get-Date).AddYears(3) -FriendlyName 'S.A.M.M.I. companion (temporary)'
try {
  $pw = ConvertTo-SecureString -String ${psq(pass)} -Force -AsPlainText
  Export-PfxCertificate -Cert $c -FilePath ${psq(tmpPfx)} -Password $pw | Out-Null
  [IO.File]::WriteAllBytes(${psq(tmpDer)}, $c.RawData)
  $c.Thumbprint
} finally { Remove-Item -Path ('Cert:\\CurrentUser\\My\\' + $c.Thumbprint) -DeleteKey -ErrorAction SilentlyContinue }`;
  const r = await runPS(script, 60_000);
  if (r.code !== 0 || !fs.existsSync(tmpPfx) || !fs.existsSync(tmpDer)) {
    for (const f of [tmpPfx, tmpDer]) { try { fs.unlinkSync(f); } catch { /* none */ } }
    throw new Error('could not create the TLS certificate: ' + (r.stderr || r.stdout || 'unknown error').trim().slice(0, 200));
  }
  fs.renameSync(tmpPfx, pfxF); fs.renameSync(tmpDer, derF);
  fs.writeFileSync(passF, pass, { encoding: 'utf8', mode: 0o600 });
  const cur = read(dir);
  if (!cur) throw new Error('the new TLS certificate could not be read back');
  opts.log?.(`remote: created TLS certificate ${shortFingerprint(cur.fingerprint)} (valid until ${cur.notAfter.slice(0, 10)})`);
  return cur;
}
