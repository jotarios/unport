/** Local certificate authority, via openssl.
 *
 *  Node's crypto can parse X.509 but cannot issue it, and adding a JS PKI
 *  library would cost the package its zero-dependency property. openssl is
 *  present on macOS and essentially every Linux. If `mkcert` happens to be
 *  installed we defer to it — it handles the Firefox NSS store and the Java
 *  keystore, which `security add-trusted-cert` does not (§4.6).
 *
 *  Leaf lifetime is 397 days: Apple rejects TLS certificates valid for more
 *  than 398 days, even when the root is user-trusted. */

import { execFile } from 'node:child_process';
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { paths } from './paths.ts';

const run = promisify(execFile);

const LEAF_DAYS = 397;
const CA_DAYS = 3650;

export const hasMkcert = async (): Promise<boolean> =>
  run('mkcert', ['-help']).then(() => true).catch(() => false);

export interface Step {
  what: string;
  cmd: string;
  args: string[];
}

/** Commands `init` would run to create the CA — returned rather than executed
 *  so --dry-run can print exactly what will happen. */
export function caSteps(): Step[] {
  const p = paths();
  return [
    {
      what: 'generate the local CA (4096-bit RSA, 10 years)',
      cmd: 'openssl',
      args: [
        'req', '-x509', '-newkey', 'rsa:4096', '-sha256', '-nodes',
        '-days', String(CA_DAYS),
        '-keyout', p.caKey,
        '-out', p.caCert,
        '-subj', '/O=unport/CN=unport local CA',
        '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
        '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
      ],
    },
  ];
}

export const caExists = (): Promise<boolean> =>
  access(paths().caCert).then(() => true).catch(() => false);

/** Returns false when an existing CA was kept.
 *
 *  Regenerating is destructive in a way that is easy to miss: every leaf minted
 *  so far was signed by the old CA, and the copy the user trusted in their
 *  keychain becomes the wrong one. So `init` is idempotent here — re-running it
 *  keeps the existing CA unless explicitly forced. */
export async function createCA(force = false): Promise<boolean> {
  const p = paths();
  await mkdir(p.certs, { recursive: true });
  if (!force && (await caExists())) return false;
  for (const s of caSteps()) await run(s.cmd, s.args);
  // The CA key is a machine-compromise vector (§4.9).
  await run('chmod', ['600', p.caKey]);
  return true;
}

/** macOS system-keychain trust. Requires sudo, and is the single most invasive
 *  thing unport does — always surfaced explicitly before it runs. */
export function trustStep(caCert: string): Step {
  return {
    what: 'add the CA to the system trust store (requires sudo)',
    cmd: 'sudo',
    args: [
      'security', 'add-trusted-cert', '-d', '-r', 'trustRoot',
      '-k', '/Library/Keychains/System.keychain', caCert,
    ],
  };
}

export function untrustStep(caCert: string): Step {
  return {
    what: 'remove the CA from the system trust store (requires sudo)',
    cmd: 'sudo',
    args: ['security', 'remove-trusted-cert', '-d', caCert],
  };
}

/** Mint a leaf covering a label: `<label>.<tld>` plus `*.<label>.<tld>`.
 *  Wildcards are single-label, so `*.test` would NOT cover `api.canals.test`
 *  (§4.6) — each project gets its own certificate instead. */
export async function mintCert(label: string, tld: string): Promise<string> {
  const p = paths();
  await mkdir(p.certs, { recursive: true });
  const base = path.join(p.certs, `${label}.${tld}`);
  const csr = `${base}.csr`;
  const ext = `${base}.ext`;

  const sans =
    label === '*'
      ? [`DNS:*.${tld}`, `DNS:${tld}`]
      : [`DNS:${label}.${tld}`, `DNS:*.${label}.${tld}`];

  await writeFile(
    ext,
    [
      'basicConstraints=CA:FALSE',
      'keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth',
      `subjectAltName=${sans.join(',')}`,
      '',
    ].join('\n'),
    'utf8',
  );

  await run('openssl', [
    'req', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', `${base}-key.pem`,
    '-out', csr,
    '-subj', `/CN=${label}.${tld}`,
  ]);

  await run('openssl', [
    'x509', '-req', '-in', csr,
    '-CA', p.caCert, '-CAkey', p.caKey, '-CAcreateserial',
    '-out', `${base}.pem`,
    '-days', String(LEAF_DAYS),
    '-sha256', '-extfile', ext,
  ]);

  await writeTraefikCertRef(label, tld);
  return `${base}.pem`;
}

/** Traefik's file provider watches this directory and hot-reloads. */
async function writeTraefikCertRef(label: string, tld: string): Promise<void> {
  const p = paths();
  await mkdir(p.dynamic, { recursive: true });
  const body = [
    'tls:',
    '  certificates:',
    `    - certFile: /etc/traefik/certs/${label}.${tld}.pem`,
    `      keyFile: /etc/traefik/certs/${label}.${tld}-key.pem`,
    '',
  ].join('\n');
  await writeFile(path.join(p.dynamic, `cert-${label}.yml`), body, 'utf8');
}
