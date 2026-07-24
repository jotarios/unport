import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { corefile } from '../src/core/edge.ts';

describe('corefile — IPv4-only loopback resolution', () => {
  it('answers A with 127.0.0.1', () => {
    assert.match(corefile('test'), /template IN A \{[^}]*answer "\{\{ \.Name \}\} 60 IN A 127\.0\.0\.1"/s);
  });

  // Regression: the edge publishes 127.0.0.1:443, not [::1]:443. Synthesizing
  // AAAA ::1 handed every IPv6-preferring client (browsers, default curl) an
  // address nothing on unport's side listened on — connection refused, or
  // whatever else squats ::1:443 (portless runs a root daemon there) answering
  // its own 404. AAAA must be NODATA so clients fall back to the A record.
  it('does not answer AAAA with ::1', () => {
    assert.doesNotMatch(corefile('test'), /IN AAAA ::1/);
    assert.doesNotMatch(corefile('test'), /answer.*AAAA/);
  });

  it('returns NOERROR (NODATA) for AAAA so the name still resolves via A', () => {
    // Not NXDOMAIN: the name exists, it just has no IPv6 address. NXDOMAIN would
    // make the client abandon the name entirely instead of trying IPv4.
    assert.match(corefile('test'), /template IN AAAA \{[^}]*rcode NOERROR/s);
  });

  it('scopes the zone to the requested tld', () => {
    assert.match(corefile('localhost'), /^localhost:53 \{/m);
  });
});
