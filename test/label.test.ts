import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ComposeProject } from '../src/compose/types.ts';
import { removeEnvVar, resolveLabel, upsertEnvVar } from '../src/core/label.ts';
import { buildPlan } from '../src/core/plan.ts';

const freeAll = async () => true;

describe('label precedence', () => {
  const base = { projectName: 'canals-takehome-eda' };

  it('falls back to the compose project name', () => {
    const r = resolveLabel(base);
    assert.equal(r.label, 'canals-takehome-eda');
    assert.equal(r.source, 'project-name');
  });

  it('prefers a name checked into the compose file over the directory name', () => {
    assert.deepEqual(resolveLabel({ ...base, composeFile: 'team' }), {
      label: 'team',
      source: 'compose-file',
    });
  });

  it('prefers machine-local .env over the checked-in name', () => {
    const r = resolveLabel({ ...base, composeFile: 'team', env: 'mine' });
    assert.equal(r.label, 'mine');
    assert.equal(r.source, 'env');
  });

  it('gives the flag the final say', () => {
    const r = resolveLabel({ ...base, composeFile: 'team', env: 'mine', flag: 'now' });
    assert.equal(r.label, 'now');
    assert.equal(r.source, 'flag');
  });

  it('normalizes an unusable label and reports the original', () => {
    const r = resolveLabel({ ...base, flag: 'My Cool App!' });
    assert.equal(r.label, 'mycoolapp');
    assert.equal(r.raw, 'My Cool App!');
  });

  it('skips blank sources rather than producing an empty label', () => {
    const r = resolveLabel({ ...base, flag: '   ', env: '' });
    assert.equal(r.label, 'canals-takehome-eda');
  });

  it('skips a source that normalizes away to nothing', () => {
    const r = resolveLabel({ ...base, flag: '!!!' });
    assert.equal(r.label, 'canals-takehome-eda');
  });
});

describe('label never touches compose identity', () => {
  it('changes hostnames but leaves plan.project alone', async () => {
    // Renaming the compose project would rename volumes too —
    // `canals-takehome-eda_pgdata` -> `canals_pgdata` — and the developer's
    // database would look like it vanished.
    const project: ComposeProject = {
      name: 'canals-takehome-eda',
      services: { api: { image: 'app', ports: [{ target: 8000, published: '8000' }] } },
    };
    const plan = await buildPlan(project, { label: 'canals', probe: freeAll });

    assert.equal(plan.project, 'canals-takehome-eda', 'compose identity preserved');
    assert.equal(plan.label, 'canals');
    assert.equal(plan.routes[0]?.kind === 'http' && plan.routes[0].host, 'api.canals.test');
  });

  it('applies to the gateway hostname too', async () => {
    const project: ComposeProject = {
      name: 'very-long-project-name',
      services: {
        nginx: { image: 'nginx:alpine', ports: [{ target: 80, published: '80' }] },
        a: { image: 'x' }, b: { image: 'x' }, c: { image: 'x' },
        d: { image: 'x' }, e: { image: 'x' },
      },
    };
    const plan = await buildPlan(project, { label: 'short', probe: freeAll });
    assert.equal(plan.routes[0]?.kind === 'http' && plan.routes[0].host, 'short.test');
  });
});

describe('.env var editing', () => {
  it('appends a key that is not present', () => {
    assert.equal(upsertEnvVar('FOO=bar\n', 'UNPORT_NAME', 'x'), 'FOO=bar\nUNPORT_NAME=x\n');
  });

  it('replaces in place without disturbing neighbours', () => {
    const r = upsertEnvVar('A=1\nUNPORT_NAME=old\nB=2\n', 'UNPORT_NAME', 'new');
    assert.equal(r, 'A=1\nUNPORT_NAME=new\nB=2\n');
  });

  it('adds a trailing newline when the file lacks one', () => {
    assert.equal(upsertEnvVar('FOO=bar', 'K', 'v'), 'FOO=bar\nK=v\n');
  });

  it('removes only the named key', () => {
    assert.equal(removeEnvVar('A=1\nUNPORT_NAME=x\nB=2\n', 'UNPORT_NAME'), 'A=1\nB=2\n');
  });

  it('is a no-op when the key is absent', () => {
    assert.equal(removeEnvVar('A=1\n', 'UNPORT_NAME'), 'A=1\n');
  });
});
