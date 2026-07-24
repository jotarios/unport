import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ComposeProject } from '../src/compose/types.ts';
import { classify, collapseTlsTwins, groupContiguous } from '../src/core/classify.ts';
import { detectGateway } from '../src/core/gateway.ts';
import { dnsLabel, findLabelCollisions, hostname, validateHostname } from '../src/core/naming.ts';
import { buildPlan } from '../src/core/plan.ts';
import { allocate, hashPort } from '../src/core/ports.ts';

const freeAll = async () => true;
const busy = (ports: number[]) => async (p: number) => !ports.includes(p);

describe('classify', () => {
  it('recognises wire protocols that cannot be host-header routed', () => {
    assert.equal(classify(5432).kind, 'tcp');
    assert.equal(classify(5432).wire, 'postgresql');
    assert.equal(classify(29092).wire, 'kafka');
  });

  it('recognises common HTTP ports', () => {
    assert.equal(classify(8000).kind, 'http');
    assert.equal(classify(80).kind, 'http');
  });

  it('admits when it does not know — the corpus had 25 such ports', () => {
    assert.equal(classify(4566).kind, 'unknown');
    assert.equal(classify(26257).kind, 'tcp', 'cockroachdb is in the registry');
  });
});

describe('collapseTlsTwins', () => {
  it('folds an https twin into its plaintext port', () => {
    const r = collapseTlsTwins([8000, 8443]);
    assert.deepEqual(r.kept, [8000]);
    assert.deepEqual(r.dropped, [{ tls: 8443, plain: 8000 }]);
  });

  it('leaves an unpaired tls port alone', () => {
    assert.deepEqual(collapseTlsTwins([8443]).kept, [8443]);
  });

  it('handles minio 9000+9001, which are NOT twins', () => {
    assert.deepEqual(collapseTlsTwins([9000, 9001]).kept, [9000, 9001]);
  });
});

describe('groupContiguous', () => {
  it("collapses localstack's 50-port range", () => {
    const ports = Array.from({ length: 50 }, (_, i) => 4510 + i).concat(4566);
    const r = groupContiguous(ports);
    assert.deepEqual(r.runs, [{ from: 4510, to: 4559 }]);
    assert.deepEqual(r.singles, [4566]);
  });

  it('does not collapse a short run', () => {
    const r = groupContiguous([3000, 3001]);
    assert.equal(r.runs.length, 0);
    assert.deepEqual(r.singles, [3000, 3001]);
  });
});

describe('naming', () => {
  it('converts compose underscores to DNS hyphens', () => {
    assert.equal(dnsLabel('my_api'), 'my-api');
  });

  it('detects the my_api / my-api collision class', () => {
    const c = findLabelCollisions(['my_api', 'my-api', 'web']);
    assert.deepEqual(c.get('my-api'), ['my_api', 'my-api']);
    assert.equal(c.has('web'), false);
  });

  it('suffixes the port only when a service needs several hostnames', () => {
    assert.equal(hostname({ service: 'api', project: 'shop', tld: 'test' }), 'api.shop.test');
    assert.equal(
      hostname({ service: 'api', project: 'shop', tld: 'test', port: 9229 }),
      'api-9229.shop.test',
    );
  });

  it('prefers a compose port name over a numeric suffix', () => {
    assert.equal(
      hostname({ service: 'api', project: 'shop', tld: 'test', port: 9000, portName: 'admin' }),
      'admin.api.shop.test',
    );
  });

  it('truncates labels past the 63-char DNS limit', () => {
    const long = 'a'.repeat(100);
    assert.ok(dnsLabel(long).length <= 63);
    assert.deepEqual(validateHostname(`${dnsLabel(long)}.p.test`), []);
  });
});

describe('port allocation — preserve first', () => {
  it('keeps the port the project already chose', async () => {
    const a = await allocate(
      { project: 'p', service: 'db', containerPort: 5432, preferred: 5433 },
      new Set(),
      freeAll,
    );
    assert.equal(a.port, 5433);
    assert.equal(a.reason, 'preserved');
  });

  it('only hashes when the chosen port is genuinely taken', async () => {
    const a = await allocate(
      { project: 'p', service: 'db', containerPort: 5432, preferred: 5433 },
      new Set(),
      busy([5433]),
    );
    assert.equal(a.reason, 'collision-hashed');
    assert.equal(a.displaced, 5433);
    assert.ok(a.port >= 20000 && a.port < 30000);
  });

  it('honours an explicit pin', async () => {
    const a = await allocate(
      { project: 'p', service: 'db', containerPort: 5432, preferred: 5433, pinned: 15432 },
      new Set(),
      freeAll,
    );
    assert.equal(a.port, 15432);
    assert.equal(a.reason, 'pinned');
  });

  it('hashes deterministically so generated .env files stay portable', () => {
    assert.equal(hashPort('p', 'db', 5432), hashPort('p', 'db', 5432));
    assert.notEqual(hashPort('p', 'db', 5432), hashPort('q', 'db', 5432));
  });

  it('never hands the same host port to two services', async () => {
    const taken = new Set<number>();
    const a = await allocate({ project: 'p', service: 'a', containerPort: 5432, preferred: 5433 }, taken, freeAll);
    const b = await allocate({ project: 'p', service: 'b', containerPort: 5432, preferred: 5433 }, taken, freeAll);
    assert.notEqual(a.port, b.port);
  });
});

const project = (services: ComposeProject['services'], name = 'proj'): ComposeProject => ({
  name,
  services,
});

describe('gateway detection', () => {
  it('finds a bundled proxy when services sit behind it', () => {
    const p = project({
      traefik: { image: 'traefik:3.0', ports: [{ target: 80, published: '80' }] },
      api: { image: 'app' },
      worker: { image: 'app' },
    });
    const g = detectGateway(p);
    assert.equal(g?.service, 'traefik');
    assert.equal(g?.confidence, 'inferred');
  });

  it('does not call an ordinary nginx web app a gateway', () => {
    // nginx is the most common web server image there is; `image: nginx`
    // publishing :80 is an app far more often than a gateway. With nothing
    // unpublished behind it there is nothing to front.
    const p = project({
      web: { image: 'nginx:alpine', ports: [{ target: 80, published: '8080' }] },
      db: { image: 'postgres:16', ports: [{ target: 5432, published: '5433' }] },
    });
    assert.equal(detectGateway(p), undefined);
  });

  it('respects an explicit x-unport.gateway declaration', () => {
    const p = project({
      edge: { image: 'custom', ports: [{ target: 8080, published: '8080' }], 'x-unport': { gateway: true } },
    });
    assert.equal(detectGateway(p)?.confidence, 'declared');
  });

  it('does not mistake an ordinary app for a gateway', () => {
    const p = project({ api: { image: 'node:24', ports: [{ target: 3000, published: '3000' }] } });
    assert.equal(detectGateway(p), undefined);
  });
});

describe('buildPlan', () => {
  it('leaves unpublished services internal', async () => {
    const plan = await buildPlan(
      project({
        api: { image: 'app', ports: [{ target: 8000, published: '8000' }] },
        worker: { image: 'app' },
        db: { image: 'postgres', expose: [5432] },
      }),
      { probe: freeAll },
    );
    assert.deepEqual(plan.internal.sort(), ['db', 'worker']);
    assert.equal(plan.routes.length, 1);
  });

  it('collapses a gateway project to a single hostname', async () => {
    const svcs: ComposeProject['services'] = {
      nginx: { image: 'nginx:alpine', ports: [{ target: 80, published: '80' }] },
    };
    for (let i = 0; i < 20; i++) svcs[`worker${i}`] = { image: 'app' };
    const plan = await buildPlan(project(svcs, 'sentry'), { probe: freeAll });
    assert.equal(plan.routes.length, 1);
    assert.equal(plan.routes[0]?.kind === 'http' && plan.routes[0].host, 'sentry.test');
    assert.equal(plan.internal.length, 20);
  });

  const kafka = () =>
    project({
      kafka: {
        image: 'apache/kafka',
        ports: [{ target: 29092, published: '29092' }],
        environment: { KAFKA_ADVERTISED_LISTENERS: 'PLAINTEXT_HOST://localhost:29092' },
      },
    });

  it('does not flag a self-advertising service whose port was preserved', async () => {
    // Preserving the original port is precisely what keeps the advertised
    // address correct — flagging it here would be a false positive that blocks
    // linking a working project.
    const plan = await buildPlan(kafka(), { probe: freeAll });
    assert.equal(plan.warnings.find((w) => w.code === 'self-advertising'), undefined);
  });

  it('flags a self-advertising service as rewritable once its port moves', async () => {
    const plan = await buildPlan(kafka(), { probe: async (p) => p !== 29092 });
    const w = plan.warnings.find((x) => x.code === 'self-advertising-rewritten');
    assert.equal(w?.level, 'info');
  });

  it('reports ambiguity when two services speak the same wire protocol', async () => {
    const plan = await buildPlan(
      project({
        db: { image: 'postgres', ports: [{ target: 5432, published: '5433' }] },
        pgbouncer: { image: 'edoburu/pgbouncer', ports: [{ target: 5432, published: '6432' }] },
      }),
      { probe: freeAll },
    );
    assert.ok(plan.warnings.some((w) => w.code === 'ambiguous-env'));
  });

  it('gives one service with several HTTP ports distinct hostnames', async () => {
    const plan = await buildPlan(
      project({
        minio: {
          image: 'minio/minio',
          ports: [
            { target: 9000, published: '9000' },
            { target: 9001, published: '9001' },
          ],
        },
      }),
      { probe: freeAll },
    );
    const hosts = plan.routes.flatMap((r) => (r.kind === 'http' ? [r.host] : []));
    assert.deepEqual(hosts.sort(), ['minio-9000.proj.test', 'minio-9001.proj.test']);
  });
});

describe('gateway projects are not assumed to be HTTP-only', () => {
  // Regression: mailu's `front` carries SMTP/IMAP/POP3 alongside 80/443.
  // Collapsing the whole service to one HTTP hostname unpublished all of them
  // and the mail server stopped receiving mail.
  const mailu = () =>
    project(
      {
        front: {
          image: 'mailu/nginx:2024.06',
          ports: [
            { target: 80, published: '80' }, { target: 443, published: '443' },
            { target: 25, published: '25' }, { target: 110, published: '110' },
            { target: 143, published: '143' }, { target: 465, published: '465' },
            { target: 587, published: '587' }, { target: 993, published: '993' },
            { target: 995, published: '995' },
          ],
        },
        admin: { image: 'mailu/admin' }, imap: { image: 'mailu/dovecot' },
        smtp: { image: 'mailu/postfix' }, redis: { image: 'redis' },
        webdav: { image: 'mailu/radicale' }, antispam: { image: 'mailu/rspamd' },
      },
      'mailu',
    );

  it('routes the gateway over HTTP', async () => {
    const plan = await buildPlan(mailu(), { probe: freeAll });
    assert.equal(plan.gateway?.service, 'front');
    const http = plan.routes.filter((r) => r.kind === 'http');
    assert.equal(http.length, 1);
    assert.equal(http[0]?.kind === 'http' && http[0].host, 'mailu.test');
  });

  it('keeps every non-HTTP port on the gateway published', async () => {
    const plan = await buildPlan(mailu(), { probe: freeAll });
    const tcp = plan.routes.flatMap((r) => (r.kind === 'tcp' ? [r.alloc.port] : []));
    assert.deepEqual(tcp.sort((a, b) => a - b), [25, 110, 143, 465, 587, 993, 995]);
  });

  it('does not republish the TLS twin of the entry port', async () => {
    const plan = await buildPlan(mailu(), { probe: freeAll });
    const ports = plan.routes.flatMap((r) => (r.kind === 'tcp' ? [r.containerPort] : []));
    assert.equal(ports.includes(443), false);
    assert.equal(ports.includes(80), false);
  });
});

describe('privileged ports are not mistaken for occupied ones', () => {
  // EACCES (cannot bind below 1024 unprivileged) is not EADDRINUSE. Docker
  // publishes privileged ports through its own helper, so treating a failed
  // bind as "busy" would displace every one of them.
  it('reports a free privileged port as free', async () => {
    const { isHostPortFree } = await import('../src/core/ports.ts');
    assert.equal(await isHostPortFree(81), true, 'port 81 is free but unbindable unprivileged');
  });
});
