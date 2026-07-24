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

import http from 'node:http';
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

/** Name the squatter from any signature it exposes — the CA CN on its cert
 *  (:443) or the `Server` header on its response (:80). Both are stable
 *  fingerprints for the proxies people actually run. */
export function identify(signature: string | undefined): string {
  if (!signature) return 'an unrecognised service';
  const s = signature.toLowerCase();
  if (s.includes('portless')) return 'portless';
  if (s.includes('caddy')) return 'Caddy';
  if (s.includes('puma-dev')) return 'puma-dev';
  if (s.includes('mkcert')) return 'an mkcert-based proxy';
  if (s.includes('traefik')) return 'another Traefik (not unport’s edge)';
  if (s.includes('nginx')) return 'an nginx';
  return `a proxy identifying as "${signature}"`;
}

/** Build the conflict record shared by the TLS and HTTP paths. */
function toConflict(address: string, port: number, who: string, issuer?: string): Conflict {
  const ipv6 = address.includes(':');
  const at = ipv6 ? `[${address}]:${port}` : `${address}:${port}`;
  return {
    address,
    port,
    who,
    ...(issuer ? { issuer } : {}),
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

/** unport's own edge, in every cert it might present. Normally the per-project
 *  CA-signed cert; before any project is linked, Traefik's built-in default. */
function isOurs(issuer: string | undefined): boolean {
  if (!issuer) return false;
  return issuer === OUR_CA_CN || /traefik default cert/i.test(issuer);
}

/** Turn a TLS probe result into a conflict, or nothing when the responder is
 *  ours or absent. Pure, so the whole policy is testable without a socket. */
export function classify(r: Responder): Conflict | undefined {
  if (!r.reachable || isOurs(r.issuer)) return undefined;
  return toConflict(r.address, r.port, identify(r.issuer), r.issuer);
}

export interface HttpResponder {
  address: string;
  port: number;
  reachable: boolean;
  status?: number;
  location?: string;
  server?: string;
  /** true when an identifying header (e.g. x-portless) was present */
  portless?: boolean;
}

/** Probe an HTTP port. There is no certificate to fingerprint on :80, so the
 *  tell is behaviour: unport's edge redirects every request to https on the
 *  same host. Anything else — a page, a 404, a redirect elsewhere — is foreign,
 *  and its `Server` header usually names it. */
export function probeHttp(address: string, port: number, host: string): Promise<HttpResponder> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r: HttpResponder): void => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const req = http.request(
      { host: address, port, method: 'GET', path: '/', headers: { host }, timeout: CONNECT_TIMEOUT_MS },
      (res) => {
        res.resume(); // drain, or the socket never frees
        const header = (v: string | string[] | undefined): string | undefined =>
          Array.isArray(v) ? v[0] : v;
        finish({
          address,
          port,
          reachable: true,
          ...(res.statusCode !== undefined ? { status: res.statusCode } : {}),
          ...(header(res.headers.location) ? { location: header(res.headers.location) } : {}),
          ...(header(res.headers.server) ? { server: header(res.headers.server) } : {}),
          ...(res.headers['x-portless'] ? { portless: true } : {}),
        });
      },
    );
    req.once('timeout', () => { req.destroy(); finish({ address, port, reachable: false }); });
    req.once('error', () => finish({ address, port, reachable: false }));
    req.end();
  });
}

/** unport's edge redirects every :80 request to https on the same host. That
 *  exact behaviour — a permanent redirect whose target is https on the host the
 *  client asked for — is the plaintext equivalent of presenting our CA. */
function isOurRedirect(r: HttpResponder, expectedHost: string): boolean {
  const permanent = r.status === 301 || r.status === 308;
  return permanent && (r.location ?? '').startsWith(`https://${expectedHost}`);
}

export function classifyHttp(r: HttpResponder, expectedHost: string): Conflict | undefined {
  if (!r.reachable || isOurRedirect(r, expectedHost)) return undefined;
  // x-portless is decisive; otherwise the Server header is the best signature.
  const who = r.portless ? 'portless' : identify(r.server);
  return toConflict(r.address, r.port, who);
}

/** Probe both loopback families on both edge ports and report anything that is
 *  not unport answering there. :443 is fingerprinted by cert, :80 by the
 *  redirect behaviour — a squatter on either is a squatter. */
export async function detectEdgeConflicts(opts: {
  tld: string;
  httpsPort?: number;
  httpPort?: number;
  addresses?: readonly string[];
}): Promise<Conflict[]> {
  const httpsPort = opts.httpsPort ?? 443;
  const httpPort = opts.httpPort ?? 80;
  const addresses = opts.addresses ?? LOOPBACK;
  // A name unport would serve. On :443 the edge presents the unport-CA cert for
  // any .<tld> host; on :80 it redirects that same host to https. The exact
  // name does not matter, only that it is under the routed tld.
  const host = `unport-conflict-probe.${opts.tld}`;

  const [tls, htp] = await Promise.all([
    Promise.all(addresses.map((a) => probeTls(a, httpsPort, host).then(classify))),
    Promise.all(addresses.map((a) => probeHttp(a, httpPort, host).then((r) => classifyHttp(r, host)))),
  ]);

  return [...tls, ...htp].filter((c): c is Conflict => c !== undefined);
}
