import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classify, identify, OUR_CA_CN, type Responder } from '../src/core/conflicts.ts';

describe('identify — naming a squatter from its CA', () => {
  it('recognises the proxies people actually run', () => {
    assert.equal(identify('portless Local CA'), 'portless');
    assert.equal(identify('Caddy Local Authority - 2024 ECC Root'), 'Caddy');
    assert.equal(identify('puma-dev CA'), 'puma-dev');
    assert.equal(identify('mkcert development CA'), 'an mkcert-based proxy');
  });

  it('falls back to quoting the CA it could not place', () => {
    assert.equal(identify('Acme Corp Proxy CA'), 'a proxy signing with "Acme Corp Proxy CA"');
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
