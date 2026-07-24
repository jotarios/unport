import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { endpointsFromLabels, findCollisions, type LiveService } from '../src/core/routes.ts';

const svc = (over: Partial<LiveService>): LiveService => ({
  container: 'c', project: 'p', label: 'p', service: 's',
  state: 'running', health: undefined, exitCode: undefined, endpoints: [],
  ...over,
});

describe('endpointsFromLabels', () => {
  it('reads an HTTP route with its container port', () => {
    const e = endpointsFromLabels({
      'unport.host.demo-web': 'web.demo.test',
      'unport.port.demo-web': '80',
    });
    assert.deepEqual(e, [{ kind: 'http', address: 'web.demo.test', containerPort: 80 }]);
  });

  it('reads a TCP forward with its wire protocol', () => {
    const e = endpointsFromLabels({
      'unport.tcp.5432': '127.0.0.1:5433',
      'unport.wire.5432': 'postgresql',
    });
    assert.deepEqual(e, [
      { kind: 'tcp', address: '127.0.0.1:5433', containerPort: 5432, wire: 'postgresql' },
    ]);
  });

  it('reads several endpoints on one service', () => {
    const e = endpointsFromLabels({
      'unport.host.a-minio-9000': 'minio-9000.a.test', 'unport.port.a-minio-9000': '9000',
      'unport.host.a-minio-9001': 'minio-9001.a.test', 'unport.port.a-minio-9001': '9001',
    });
    assert.equal(e.length, 2);
    assert.deepEqual(e.map((x) => x.containerPort).sort(), [9000, 9001]);
  });

  it('ignores unrelated labels', () => {
    assert.deepEqual(endpointsFromLabels({ 'com.docker.compose.project': 'x' }), []);
  });
});

describe('collision detection', () => {
  it('flags one hostname claimed by two compose projects', () => {
    // Regression: keying owners by LABEL made this undetectable — both sides
    // produce "shop/api" and the clash cancels itself out. The colliding label
    // is exactly the thing that cannot identify the owners.
    const c = findCollisions([
      svc({ project: 'shop', label: 'shop', service: 'api',
            endpoints: [{ kind: 'http', address: 'api.shop.test', containerPort: 80 }] }),
      svc({ project: 'shop2', label: 'shop', service: 'api',
            endpoints: [{ kind: 'http', address: 'api.shop.test', containerPort: 80 }] }),
    ]);
    assert.equal(c.length, 1);
    assert.deepEqual(c[0]?.owners, ['shop/api', 'shop2/api']);
  });

  it('does not flag distinct hostnames', () => {
    const c = findCollisions([
      svc({ project: 'a', endpoints: [{ kind: 'http', address: 'a.test', containerPort: 80 }] }),
      svc({ project: 'b', endpoints: [{ kind: 'http', address: 'b.test', containerPort: 80 }] }),
    ]);
    assert.deepEqual(c, []);
  });

  it('does not flag the same service seen twice', () => {
    const one = svc({ project: 'a', service: 'web',
      endpoints: [{ kind: 'http', address: 'web.a.test', containerPort: 80 }] });
    assert.deepEqual(findCollisions([one, { ...one }]), []);
  });

  it('ignores TCP endpoints — a port clash is not a hostname clash', () => {
    const c = findCollisions([
      svc({ project: 'a', endpoints: [{ kind: 'tcp', address: '127.0.0.1:5433', containerPort: 5432 }] }),
      svc({ project: 'b', endpoints: [{ kind: 'tcp', address: '127.0.0.1:5433', containerPort: 5432 }] }),
    ]);
    assert.deepEqual(c, []);
  });
});

describe('open target selection', () => {
  // `open` must never launch a browser at something a browser cannot use.
  it('classifies a TCP service as not-a-web-service', async () => {
    const { buildPlan } = await import('../src/core/plan.ts');
    const plan = await buildPlan(
      {
        name: 'p',
        services: {
          db: { image: 'postgres', ports: [{ target: 5432, published: '5433' }] },
          web: { image: 'nginx', ports: [{ target: 80, published: '8080' }] },
        },
      },
      { probe: async () => true },
    );
    const http = plan.routes.filter((r) => r.kind === 'http').map((r) => r.service);
    const tcp = plan.routes.filter((r) => r.kind === 'tcp').map((r) => r.service);
    assert.deepEqual(http, ['web']);
    assert.deepEqual(tcp, ['db']);
  });
});
