import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parsePortHolders } from '../src/core/edge.ts';

// Real `docker ps` output shape, captured from a running install.
const PS = [
  'unport-edge-edge-1|unport-edge|edge|127.0.0.1:80->80/tcp, 127.0.0.1:443->443/tcp',
  'demo-db-1|demo|db|127.0.0.1:5433->5432/tcp',
  'demo-web-1|demo|web|80/tcp',
  'unport-edge-dns-1|unport-edge|dns|127.0.0.1:15353->53/tcp, 127.0.0.1:15353->53/udp',
].join('\n');

describe('port ownership', () => {
  const holders = parsePortHolders(PS);

  it("recognises unport's own edge", () => {
    // Docker Desktop attributes every published port to "com.docker.backend",
    // so the process name cannot tell our edge apart from a real conflict and a
    // healthy install would read as broken.
    assert.equal(holders.get(80)?.isEdge, true);
    assert.equal(holders.get(443)?.isEdge, true);
    assert.equal(holders.get(80)?.service, 'edge');
    assert.equal(holders.get(15353)?.service, 'dns');
  });

  it('attributes a foreign port to its container and project', () => {
    const h = holders.get(5433);
    assert.equal(h?.isEdge, false);
    assert.equal(h?.container, 'demo-db-1');
    assert.equal(h?.project, 'demo');
  });

  it('ignores container-internal ports with no host binding', () => {
    // demo-web-1 exposes 80/tcp with no `->`, so nothing reaches the host.
    assert.equal([...holders.values()].some((h) => h.container === 'demo-web-1'), false);
  });

  it('handles IPv6 bindings and blank input', () => {
    const v6 = parsePortHolders('c|p|s|[::1]:8080->80/tcp');
    assert.equal(v6.get(8080)?.container, 'c');
    assert.equal(parsePortHolders('').size, 0);
  });
});
