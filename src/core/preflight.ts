/** Checks that run before init changes anything, and stand alone as `doctor`.
 *
 *  "Port in use" is a useless message. Every failure here names the specific
 *  process, file or command involved, because the whole value of this command
 *  is telling the user what is actually wrong (§5). */

import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';
import { detectEdgeConflicts } from './conflicts.ts';
import { hostPortHolders, type PortHolder } from './edge.ts';
import { DNS_PORT, resolverFile } from './paths.ts';
import { isHostPortFree } from './ports.ts';

const run = promisify(execFile);

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface Check {
  name: string;
  status: CheckStatus;
  detail: string;
  fix?: string;
}

/** Who is holding a port — the difference between a useful error and a shrug. */
async function portOwner(port: number): Promise<string | undefined> {
  try {
    const { stdout } = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'cn']);
    const cmd = /^c(.+)$/m.exec(stdout)?.[1];
    return cmd ?? undefined;
  } catch {
    return undefined;
  }
}

export async function preflight(tld: string): Promise<Check[]> {
  const checks: Check[] = [];

  // --- docker ---
  try {
    const { stdout } = await run('docker', ['version', '--format', '{{.Server.Version}}']);
    checks.push({ name: 'docker', status: 'ok', detail: `daemon ${stdout.trim()}` });
  } catch {
    checks.push({
      name: 'docker',
      status: 'fail',
      detail: 'cannot reach the Docker daemon',
      fix: 'start Docker Desktop (or your Colima/OrbStack context) and retry',
    });
  }

  // --- remote docker host (§4.2) ---
  const host = process.env['DOCKER_HOST'];
  if (host && !host.startsWith('unix://')) {
    checks.push({
      name: 'docker host',
      status: 'fail',
      detail: `DOCKER_HOST=${host} is not a local socket`,
      fix: 'unport maps *.test to 127.0.0.1, which is wrong for a remote daemon',
    });
  }

  // --- cert tooling ---
  const mkcert = await run('mkcert', ['-help']).then(() => true).catch(() => false);
  if (mkcert) {
    checks.push({ name: 'certificates', status: 'ok', detail: 'mkcert available' });
  } else {
    try {
      const { stdout } = await run('openssl', ['version']);
      checks.push({ name: 'certificates', status: 'ok', detail: stdout.trim() });
    } catch {
      checks.push({
        name: 'certificates',
        status: 'fail',
        detail: 'neither mkcert nor openssl found',
        fix: 'brew install mkcert',
      });
    }
  }

  // --- ports ---
  // A port being occupied is only a problem if something OTHER than unport is
  // holding it. Docker Desktop attributes every published port to
  // "com.docker.backend", so the process name cannot tell unport's own edge
  // apart from a genuine conflict — a healthy install would read as broken and
  // `init` would refuse to re-run. Ask Docker which container owns the port.
  const holders = await hostPortHolders();

  const describe = (h: PortHolder): string =>
    `container "${h.container}"${h.project ? ` (project ${h.project})` : ''}`;

  for (const port of [80, 443]) {
    if (await isHostPortFree(port)) {
      checks.push({ name: `port ${port}`, status: 'ok', detail: 'free' });
      continue;
    }
    const h = holders.get(port);
    if (h?.isEdge) {
      checks.push({
        name: `port ${port}`,
        status: 'ok',
        detail: `held by unport's edge (${h.service ?? h.container})`,
      });
    } else if (h) {
      checks.push({
        name: `port ${port}`,
        status: 'fail',
        detail: `held by ${describe(h)}`,
        fix: `stop that container, or run unport's edge on different ports`,
      });
    } else {
      const owner = await portOwner(port);
      checks.push({
        name: `port ${port}`,
        status: 'fail',
        detail: owner ? `held by "${owner}"` : 'in use by an unknown process',
        fix: owner
          ? `stop "${owner}", or run unport's edge on different ports`
          : `lsof -nP -iTCP:${port} -sTCP:LISTEN`,
      });
    }
  }

  if (await isHostPortFree(DNS_PORT)) {
    checks.push({ name: `port ${DNS_PORT}`, status: 'ok', detail: 'free (DNS)' });
  } else {
    const h = holders.get(DNS_PORT);
    if (h?.isEdge) {
      checks.push({
        name: `port ${DNS_PORT}`,
        status: 'ok',
        detail: `held by unport's edge (${h.service ?? h.container})`,
      });
    } else {
      checks.push({
        name: `port ${DNS_PORT}`,
        status: 'warn',
        detail: h ? `held by ${describe(h)}` : 'in use',
        fix: 'the DNS resolver needs this port; choose another with --dns-port',
      });
    }
  }

  // --- foreign proxies squatting the loopback edge ports (§4.9) ---
  // The port checks above see only what `docker ps` reports on 127.0.0.1. A
  // native daemon, a root-owned process, or anything on `::1` is invisible to
  // them — which is how portless served every browser request while doctor
  // reported a clean install. A TLS handshake sees all of it: whatever answers
  // that is not unport's own CA is a foreign proxy competing for dev traffic.
  for (const c of await detectEdgeConflicts({ tld })) {
    const at = c.address.includes(':') ? `[${c.address}]:${c.port}` : `${c.address}:${c.port}`;
    checks.push({
      name: `foreign proxy ${at}`,
      status: 'warn',
      detail: `${c.who} is answering there${c.issuer ? ` (CA: ${c.issuer})` : ''} — ${c.impact}`,
      fix: c.fix,
    });
  }

  // --- resolver ---
  if (process.platform === 'darwin') {
    const f = resolverFile(tld);
    const present = await access(f).then(() => true).catch(() => false);
    checks.push({
      name: 'dns resolver',
      status: present ? 'ok' : 'warn',
      detail: present ? `${f} exists` : `${f} not installed yet`,
      ...(present ? {} : { fix: 'unport init will write it (requires sudo, once)' }),
    });
  } else {
    checks.push({
      name: 'dns resolver',
      status: 'warn',
      detail: `${process.platform} is not macOS`,
      fix: 'point systemd-resolved/dnsmasq at 127.0.0.1 manually — see docs',
    });
  }

  // --- VPN DNS hijacking (§4.7) ---
  try {
    const { stdout } = await run('scutil', ['--dns']);
    const hijack = /Zscaler|GlobalProtect|AnyConnect|Cisco/i.exec(stdout);
    if (hijack) {
      checks.push({
        name: 'vpn',
        status: 'warn',
        detail: `${hijack[0]} appears in the resolver configuration`,
        fix: 'corporate VPNs commonly override .test resolution; verify with `dscacheutil -q host -a name api.foo.test`',
      });
    }
  } catch {
    /* non-macOS */
  }

  return checks;
}

export const worst = (checks: readonly Check[]): CheckStatus =>
  checks.some((c) => c.status === 'fail') ? 'fail'
  : checks.some((c) => c.status === 'warn') ? 'warn'
  : 'ok';
