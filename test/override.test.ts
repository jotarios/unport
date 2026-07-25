import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ComposeProject } from '../src/compose/types.ts';
import { stripFromEnv } from '../src/commands/compose-files.ts';
import { buildOverride } from '../src/core/override.ts';
import { buildPlan } from '../src/core/plan.ts';
import { override, RESET, toYaml } from '../src/core/yaml.ts';

const freeAll = async () => true;

const gen = async (services: ComposeProject['services'], name = 'proj') => {
  const project: ComposeProject = { name, services };
  const plan = await buildPlan(project, { probe: freeAll });
  return buildOverride({ plan, project });
};

describe('yaml emitter', () => {
  it('emits !reset for a removed value', () => {
    assert.equal(toYaml({ ports: RESET }), 'ports: !reset null');
  });

  it('emits !override above a replaced list', () => {
    assert.equal(
      toYaml({ ports: override(['127.0.0.1:5433:5432']) }),
      'ports: !override\n  - "127.0.0.1:5433:5432"',
    );
  });

  it('quotes scalars so compose never reinterprets them', () => {
    assert.equal(toYaml({ v: 'true' }), 'v: "true"');
    assert.equal(toYaml({ v: true }), 'v: true');
  });
});

describe('override — the default-network rule', () => {
  // Regression: `docker compose config` injects `default` into every service
  // that did not name its own networks, but the override merges against the
  // ORIGINAL file where that key is absent. Emitting only `unport` drops the
  // service off `default` and silently breaks every internal DNS name.
  it('restates default when the resolved service is on it', async () => {
    const { yaml } = await gen({
      api: {
        image: 'app',
        ports: [{ target: 8000, published: '8000' }],
        networks: { default: null },
      },
    });
    assert.match(yaml, /networks:\n\s+default: null\n\s+unport: null/);
  });

  it('does not add default when the service is on its own networks only', async () => {
    const { yaml } = await gen({
      api: {
        image: 'app',
        ports: [{ target: 8000, published: '8000' }],
        networks: { backend: null },
      },
    });
    assert.doesNotMatch(yaml, /default: null/);
    assert.match(yaml, /unport: null/);
  });

  it('never touches the network of a service it does not route', async () => {
    const { yaml, touched } = await gen({
      api: { image: 'app', ports: [{ target: 8000, published: '8000' }], networks: { default: null } },
      worker: { image: 'app', networks: { default: null } },
    });
    assert.deepEqual(touched, ['api']);
    assert.doesNotMatch(yaml, /worker/);
  });
});

describe('override — ports', () => {
  it('resets ports for an HTTP service', async () => {
    const { yaml } = await gen({
      api: { image: 'app', ports: [{ target: 8000, published: '8000' }], networks: { default: null } },
    });
    assert.match(yaml, /ports: !reset null/);
  });

  it('rebinds a TCP service to loopback on its preserved port', async () => {
    const { yaml } = await gen({
      db: { image: 'postgres', ports: [{ target: 5432, published: '5433' }] },
    });
    assert.match(yaml, /ports: !override\n\s+- "127\.0\.0\.1:5433:5432"/);
  });

  it('keeps a UDP port published rather than breaking it', async () => {
    const { yaml } = await gen({
      jvb: { image: 'jitsi/jvb', ports: [{ target: 10000, published: '10000', protocol: 'udp' }] },
    });
    assert.match(yaml, /10000:10000\/udp/);
  });

  it('keeps a port range as a range', async () => {
    const ports = Array.from({ length: 50 }, (_, i) => ({
      target: 4510 + i,
      published: String(4510 + i),
    }));
    const { yaml } = await gen({ localstack: { image: 'localstack/localstack', ports } });
    assert.match(yaml, /4510-4559:4510-4559/);
    const portLines = yaml.split('\n').filter((l) => /^\s+- ".*45\d\d/.test(l));
    assert.equal(portLines.length, 1, 'one range line, not 50 individual ports');
  });
});

describe('override — dev-server host guard (§4.11)', () => {
  it('sets passHostHeader:false for a Vite dev server so the .test host is accepted', async () => {
    const { yaml } = await gen({
      frontend: { image: 'node', ports: [{ target: 5173, published: '5173' }] },
    });
    assert.match(yaml, /loadbalancer\.passhostheader: "false"/);
  });

  it('does not set it for an ordinary HTTP service', async () => {
    const { yaml } = await gen({
      api: { image: 'app', ports: [{ target: 8000, published: '8000' }] },
    });
    assert.doesNotMatch(yaml, /passhostheader/);
  });

  it('honors x-unport.devServer: false on a known dev-server port', async () => {
    const { yaml } = await gen({
      frontend: {
        image: 'node',
        ports: [{ target: 5173, published: '5173' }],
        'x-unport': { devServer: false },
      },
    });
    assert.doesNotMatch(yaml, /passhostheader/);
  });

  it('honors x-unport.devServer: true on a generic port', async () => {
    const { yaml } = await gen({
      web: {
        image: 'node',
        ports: [{ target: 3000, published: '3000' }],
        'x-unport': { devServer: true },
      },
    });
    assert.match(yaml, /loadbalancer\.passhostheader: "false"/);
  });

  it('explains the decision in a plan note', async () => {
    const project: ComposeProject = {
      name: 'p',
      services: { frontend: { image: 'node', ports: [{ target: 5173, published: '5173' }] } },
    };
    const plan = await buildPlan(project, { probe: freeAll });
    const note = plan.warnings.find((w) => w.code === 'host-guard');
    assert.ok(note, 'a host-guard note is emitted');
    assert.match(note.message, /dev server|blocks unknown hostnames/i);
  });
});

describe('override — self-advertised addresses', () => {
  it('rewrites the advertised port when it could not be preserved', async () => {
    const project: ComposeProject = {
      name: 'p',
      services: {
        kafka: {
          image: 'apache/kafka',
          ports: [{ target: 29092, published: '29092' }],
          environment: { KAFKA_ADVERTISED_LISTENERS: 'PLAINTEXT_HOST://localhost:29092' },
        },
      },
    };
    const plan = await buildPlan(project, { probe: async (p) => p !== 29092 });
    const { envRewrites, yaml } = buildOverride({ plan, project });
    assert.equal(envRewrites.length, 1);
    assert.match(envRewrites[0]!.to, /PLAINTEXT_HOST:\/\/localhost:2\d{4}/);
    assert.doesNotMatch(yaml, /localhost:29092/);
  });

  it('leaves it alone when the port was preserved', async () => {
    const { envRewrites } = await gen({
      kafka: {
        image: 'apache/kafka',
        ports: [{ target: 29092, published: '29092' }],
        environment: { KAFKA_ADVERTISED_LISTENERS: 'PLAINTEXT_HOST://localhost:29092' },
      },
    });
    assert.equal(envRewrites.length, 0);
  });
});

describe('.env round trip', () => {
  it('drops a COMPOSE_FILE that only restates what compose discovers', () => {
    const body = 'COMPOSE_FILE=docker-compose.yml:.unport.override.yml\n';
    assert.equal(stripFromEnv(body, ['docker-compose.yml']).trim(), '');
  });

  it("preserves the project's own COMPOSE_FILE entries", () => {
    const body = 'FOO=bar\nCOMPOSE_FILE=docker-compose.yml:custom.yml:.unport.override.yml\n';
    const after = stripFromEnv(body, ['docker-compose.yml']);
    assert.match(after, /COMPOSE_FILE=docker-compose\.yml:custom\.yml/);
    assert.match(after, /FOO=bar/);
  });

  it('is a no-op when unport was never linked', () => {
    const body = 'FOO=bar\n';
    assert.equal(stripFromEnv(body, ['docker-compose.yml']), body);
  });
});
