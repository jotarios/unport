/** Detect other services squatting the loopback address unport routes through.
 *
 *  portless was one instance of a general hazard: something other than unport's
 *  edge answers on a loopback address+port that unport believes it owns, and
 *  nothing notices until a browser lands on the wrong 404. The old port checks
 *  could not have caught it — `docker ps` only sees containers and unprivileged
 *  `lsof` cannot see a root-owned daemon, and neither looks at `::1` at all.
 *
 *  A TLS handshake sees all of them. Every local-HTTPS dev proxy — portless,
 *  Caddy, mkcert-based setups, another Traefik, puma-dev — signs with its own
 *  CA, and the issuer CN of the certificate it presents is a stable, privilege-
 *  free fingerprint. unport's own edge always presents `unport local CA`, so
 *  anything else answering is, by definition, foreign.
 *
 *  The IO lives here; the decision (`classify`, `identify`) is pure and tested. */

import net from 'node:net';
import tls from 'node:tls';

/** The CN unport's CA signs with — see core/ca.ts. */
export const OUR_CA_CN = 'unport local CA';

/** The loopback addresses a client might use for a name that resolves to
 *  loopback. The edge binds only 127.0.0.1, but browsers prefer IPv6, so `::1`
 *  is where the surprises live and is checked first. */
export const LOOPBACK = ['::1', '127.0.0.1'] as const;

const CONNECT_TIMEOUT_MS = 1500;

export interface Responder {
  address: string;
  port: number;
  reachable: boolean;
  /** issuer CN of the presented certificate, when the handshake succeeded */
  issuer?: string;
}

/** TLS-probe one address:port and read the issuer CN it presents. Never
 *  rejects: an unreachable port is a result, not an error. */
export function probeTls(address: string, port: number, servername: string): Promise<Responder> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: Responder): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(r);
    };
    const socket = tls.connect({
      host: address,
      port,
      servername,
      rejectUnauthorized: false,
      timeout: CONNECT_TIMEOUT_MS,
    });
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      // Node types issuer.CN as string | string[]; a multi-valued CN is
      // pathological but flatten it rather than crash on it.
      const cn = cert && typeof cert.issuer === 'object' ? cert.issuer.CN : undefined;
      const issuer = Array.isArray(cn) ? cn[0] : cn;
      finish({ address, port, reachable: true, ...(issuer ? { issuer } : {}) });
    });
    socket.once('timeout', () => finish({ address, port, reachable: false }));
    socket.once('error', () => finish({ address, port, reachable: false }));
  });
}

/** Is anything at all listening here? Used for plaintext ports, where there is
 *  no certificate to fingerprint. */
export function probeTcp(address: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: address, port, timeout: CONNECT_TIMEOUT_MS });
    const done = (v: boolean): void => {
      socket.destroy();
      resolve(v);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export interface Conflict {
  address: string;
  port: number;
  /** friendly name of the squatter */
  who: string;
  /** the CA CN it presented, for the record */
  issuer?: string;
  /** what it does to the user */
  impact: string;
  fix: string;
}

/** Name the squatter from the CA that signed its certificate. */
export function identify(issuer: string | undefined): string {
  if (!issuer) return 'an unrecognised TLS service';
  const cn = issuer.toLowerCase();
  if (cn.includes('portless')) return 'portless';
  if (cn.includes('caddy')) return 'Caddy';
  if (cn.includes('puma-dev')) return 'puma-dev';
  if (cn.includes('mkcert')) return 'an mkcert-based proxy';
  if (cn.includes('traefik')) return 'another Traefik (not unport’s edge)';
  return `a proxy signing with "${issuer}"`;
}

/** unport's own edge, in every cert it might present. Normally the per-project
 *  CA-signed cert; before any project is linked, Traefik's built-in default. */
function isOurs(issuer: string | undefined): boolean {
  if (!issuer) return false;
  return issuer === OUR_CA_CN || /traefik default cert/i.test(issuer);
}

/** Turn a probe result into a conflict, or nothing when the responder is ours
 *  or absent. Pure, so the whole policy is testable without a socket. */
export function classify(r: Responder): Conflict | undefined {
  if (!r.reachable || isOurs(r.issuer)) return undefined;

  const who = identify(r.issuer);
  const ipv6 = r.address.includes(':');
  const at = ipv6 ? `[${r.address}]:${r.port}` : `${r.address}:${r.port}`;

  return {
    address: r.address,
    port: r.port,
    who,
    ...(r.issuer ? { issuer: r.issuer } : {}),
    // unport now resolves .test to IPv4 only, so a fresh client is safe. The
    // residual hazard is a client that already reached the squatter and cached
    // the connection — which is precisely how this surfaced.
    impact: ipv6
      ? `${who} answers on ${at}; a browser that reached it before unport will keep hitting it until its socket pool is cleared`
      : `${who} answers on ${at}, competing with unport for the same port`,
    fix: ipv6
      ? 'stop that proxy; then in the browser clear chrome://net-internals/#sockets (or fully quit it)'
      : 'stop that proxy, or move unport’s edge to another port',
  };
}

/** Probe both loopback families on the edge's HTTPS port and report anything
 *  that is not unport answering there. */
export async function detectEdgeConflicts(opts: {
  tld: string;
  httpsPort?: number;
  addresses?: readonly string[];
}): Promise<Conflict[]> {
  const port = opts.httpsPort ?? 443;
  const addresses = opts.addresses ?? LOOPBACK;
  // A servername unport would serve, so its edge presents the unport-CA cert
  // rather than a bare default. The exact host does not matter — the edge
  // presents the same CA for any .<tld> name.
  const servername = `unport-conflict-probe.${opts.tld}`;

  const results = await Promise.all(addresses.map((a) => probeTls(a, port, servername)));
  return results.map(classify).filter((c): c is Conflict => c !== undefined);
}
