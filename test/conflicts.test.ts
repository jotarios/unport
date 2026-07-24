import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  classify,
  classifyHttp,
  identify,
  OUR_CA_CN,
  type HttpResponder,
  type Responder,
} from '../src/core/conflicts.ts';

describe('identify — naming a squatter from its CA', () => {
  it('recognises the proxies people actually run', () => {
    assert.equal(identify('portless Local CA'), 'portless');
    assert.equal(identify('Caddy Local Authority - 2024 ECC Root'), 'Caddy');
    assert.equal(identify('puma-dev CA'), 'puma-dev');
    assert.equal(identify('mkcert development CA'), 'an mkcert-based proxy');
  });

  it('falls back to quoting the signature it could not place', () => {
    assert.equal(identify('Acme Corp Proxy CA'), 'a proxy identifying as "Acme Corp Proxy CA"');
  });

  it('handles a responder that presented no cert', () => {
    assert.match(identify(undefined), /unrecognised/);
  });
});

describe('classify — deciding what is a conflict', () => {
  it('says nothing about unport’s own edge', () => {
    const ours: Responder = { address: '127.0.0.1', port: 443, reachable: true, issuer: OUR_CA_CN };
    assert.equal(classify(ours), undefined);
  });

  it('treats the bare Traefik default cert as ours, not a stranger', () => {
    // Before any project is linked the edge presents Traefik's built-in cert;
    // flagging our own edge as foreign would be a self-inflicted false alarm.
    const bare: Responder = { address: '::1', port: 443, reachable: true, issuer: 'TRAEFIK DEFAULT CERT' };
    assert.equal(classify(bare), undefined);
  });

  it('says nothing when nothing answered', () => {
    assert.equal(classify({ address: '::1', port: 443, reachable: false }), undefined);
  });

  it('flags a foreign proxy and names it', () => {
    const c = classify({ address: '::1', port: 443, reachable: true, issuer: 'portless Local CA' });
    assert.ok(c);
    assert.equal(c.who, 'portless');
    assert.equal(c.issuer, 'portless Local CA');
  });

  it('spells the IPv6 impact in terms of the browser-cache trap that caused it', () => {
    // The address is right (unport resolves to IPv4), so the failure mode is a
    // client that already connected to ::1 and cached the socket — the message
    // must point at that, not at "wrong DNS".
    const c = classify({ address: '::1', port: 443, reachable: true, issuer: 'portless Local CA' })!;
    assert.match(c.impact, /\[::1\]:443/);
    assert.match(c.fix, /socket/i);
  });

  it('uses bracket notation only for IPv6', () => {
    const v4 = classify({ address: '127.0.0.1', port: 443, reachable: true, issuer: 'portless Local CA' })!;
    assert.match(v4.impact, /127\.0\.0\.1:443/);
    assert.doesNotMatch(v4.impact, /\[/);
  });
});

describe('classifyHttp — :80 has no cert, so behaviour is the fingerprint', () => {
  const PROBE = 'unport-conflict-probe.test';
  const ours = (extra: Partial<HttpResponder> = {}): HttpResponder => ({
    address: '127.0.0.1', port: 80, reachable: true,
    status: 301, location: `https://${PROBE}/`, ...extra,
  });

  it('treats unport’s own http→https redirect as ours', () => {
    assert.equal(classifyHttp(ours(), PROBE), undefined);
    assert.equal(classifyHttp(ours({ status: 308 }), PROBE), undefined);
  });

  it('says nothing when nothing is listening', () => {
    assert.equal(classifyHttp({ address: '::1', port: 80, reachable: false }, PROBE), undefined);
  });

  it('flags a proxy that serves a page instead of redirecting', () => {
    // A 200 on :80 means something is terminating there, not handing off to
    // unport's https edge.
    const c = classifyHttp({ address: '::1', port: 80, reachable: true, status: 200, server: 'nginx/1.27' }, PROBE);
    assert.ok(c);
    assert.equal(c.who, 'an nginx');
    assert.equal(c.port, 80);
  });

  it('flags a redirect that points somewhere other than our host', () => {
    // A 301 to a different host is a foreign proxy's redirect, not ours.
    const c = classifyHttp(
      { address: '127.0.0.1', port: 80, reachable: true, status: 301, location: 'https://login.example.com/' },
      PROBE,
    );
    assert.ok(c);
  });

  it('uses the x-portless header when a foreign proxy also runs plaintext', () => {
    const c = classifyHttp({ address: '::1', port: 80, reachable: true, status: 404, portless: true }, PROBE)!;
    assert.equal(c.who, 'portless');
  });

  it('names Caddy from its Server header', () => {
    const c = classifyHttp({ address: '::1', port: 80, reachable: true, status: 200, server: 'Caddy' }, PROBE)!;
    assert.equal(c.who, 'Caddy');
  });
});
