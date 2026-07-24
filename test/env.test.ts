import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractServiceExtensions } from '../src/compose/resolve.ts';
import type { ComposeProject } from '../src/compose/types.ts';
import { buildEnv, connectionString, credentialsFor, formatEnv } from '../src/core/env.ts';
import { buildPlan } from '../src/core/plan.ts';

const freeAll = async () => true;

describe('service-level x- extension recovery', () => {
  // `docker compose config --format json` drops service-level extensions while
  // the YAML output keeps them, so every per-service x-unport setting silently
  // did nothing until these were read back out.
  const YAML = `name: proj
services:
  a:
    image: nginx
    ports:
      - mode: ingress
        target: 80
    x-unport:
      env: DATABASE_URL
      gateway: true
      tcp_port: 15432
  b:
    image: nginx
networks:
  default:
    name: proj_default
x-unport:
  name: toplevel
`;

  it('reads scalars with their types', () => {
    const x = extractServiceExtensions(YAML);
    assert.equal(x['a']?.['x-unport.env'], 'DATABASE_URL');
    assert.equal(x['a']?.['x-unport.gateway'], true);
    assert.equal(x['a']?.['x-unport.tcp_port'], 15432);
  });

  it('does not invent entries for services without extensions', () => {
    assert.equal(extractServiceExtensions(YAML)['b'], undefined);
  });

  it('does not mistake the top-level block for a service', () => {
    assert.equal(extractServiceExtensions(YAML)['x-unport'], undefined);
  });

  it('survives empty input', () => {
    assert.deepEqual(extractServiceExtensions(''), {});
  });
});

describe('credentials', () => {
  it('applies the postgres image defaults', () => {
    // Without these, an image that only sets POSTGRES_PASSWORD yields
    // `postgresql://:secret@host` — a URL that parses and fails to connect.
    const c = credentialsFor({ environment: { POSTGRES_PASSWORD: 'secret' } }, 'postgresql');
    assert.deepEqual(c, { user: 'postgres', password: 'secret', database: 'postgres' });
  });

  it('reads a pooler that spells them differently', () => {
    const c = credentialsFor(
      { environment: { DB_USER: 'canals', DB_PASSWORD: 'canals', DB_NAME: 'canals' } },
      'postgresql',
    );
    assert.equal(c.user, 'canals');
    assert.equal(c.database, 'canals');
  });

  it('extracts a redis password from REDIS_ARGS', () => {
    const c = credentialsFor({ environment: { REDIS_ARGS: '--requirepass hunter2' } }, 'redis');
    assert.equal(c.password, 'hunter2');
  });
});

describe('connection strings', () => {
  it('percent-encodes credentials so the URL stays parseable', () => {
    const { value } = connectionString('postgresql', '127.0.0.1:5433', {
      user: 'a b', password: 'p@ss:w/rd', database: 'db',
    });
    assert.equal(new URL(value).password, 'p%40ss%3Aw%2Frd');
    assert.equal(decodeURIComponent(new URL(value).password), 'p@ss:w/rd');
  });

  it('emits kafka as a bootstrap address, not a URL', () => {
    assert.equal(connectionString('kafka', '127.0.0.1:29092', {}).value, '127.0.0.1:29092');
  });

  it('handles a password with no user', () => {
    assert.equal(connectionString('redis', '127.0.0.1:6379', { password: 'x' }).value,
      'redis://:x@127.0.0.1:6379');
  });
});

const proj = (services: ComposeProject['services']): ComposeProject => ({ name: 'p', services });

describe('variable naming', () => {
  const twoPostgres = () =>
    proj({
      db: { image: 'postgres', ports: [{ target: 5432, published: '5433' }],
            environment: { POSTGRES_USER: 'u', POSTGRES_PASSWORD: 'p', POSTGRES_DB: 'd' } },
      pgbouncer: { image: 'edoburu/pgbouncer', ports: [{ target: 5432, published: '6432' }],
            environment: { DB_USER: 'u', DB_PASSWORD: 'p', DB_NAME: 'd' } },
    });

  it('suffixes BOTH names when two services want one variable', async () => {
    // Leaving a bare DATABASE_URL pointing at whichever sorted first is worse
    // than omitting it: it connects, so nothing looks wrong until the pooler
    // and the database behave differently.
    const p = twoPostgres();
    const vars = buildEnv(p, await buildPlan(p, { probe: freeAll }));
    const names = vars.map((v) => v.name).sort();
    assert.deepEqual(names, ['DATABASE_URL_DB', 'DATABASE_URL_PGBOUNCER']);
    assert.equal(names.includes('DATABASE_URL'), false);
  });

  it('lets x-unport.env nominate one to keep the bare name', async () => {
    const p = twoPostgres();
    p.services['db']!['x-unport'] = { env: 'DATABASE_URL' };
    const vars = buildEnv(p, await buildPlan(p, { probe: freeAll }));
    const names = vars.map((v) => v.name).sort();
    assert.deepEqual(names, ['DATABASE_URL', 'DATABASE_URL_PGBOUNCER']);
    assert.equal(vars.find((v) => v.name === 'DATABASE_URL')?.service, 'db');
  });

  it('names a lone service canonically', async () => {
    const p = proj({ cache: { image: 'redis', ports: [{ target: 6379, published: '6379' }] } });
    const vars = buildEnv(p, await buildPlan(p, { probe: freeAll }));
    assert.equal(vars[0]?.name, 'REDIS_URL');
  });

  it('gives HTTP services a _URL variable', async () => {
    const p = proj({ 'my-api': { image: 'nginx', ports: [{ target: 8000, published: '8000' }] } });
    const vars = buildEnv(p, await buildPlan(p, { probe: freeAll }));
    assert.equal(vars[0]?.name, 'MY_API_URL');
  });
});

describe('formatting', () => {
  const vars = [{ name: 'A', value: "it's", service: 's', secret: false }];

  it('quotes for eval so a password cannot break out', () => {
    assert.equal(formatEnv(vars, 'shell'), "export A='it'\\''s'\n");
  });

  it('emits dotenv without export', () => {
    assert.equal(formatEnv(vars, 'dotenv'), "A=it's\n");
  });

  it('emits json as an object', () => {
    assert.deepEqual(JSON.parse(formatEnv(vars, 'json')), { A: "it's" });
  });
});
