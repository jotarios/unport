import assert from 'node:assert/strict';
import { describe as suite, it } from 'node:test';
import {
  blocks,
  describe,
  fileDrift,
  identityDrift,
  rank,
  routeDrift,
  type Drift,
} from '../src/core/drift.ts';

suite('fileDrift — the override going stale on its own', () => {
  it('reports the compose files that changed after the override', () => {
    const d = fileDrift({
      generated: 1000,
      sources: [
        { file: 'docker-compose.yml', mtime: 2000 },
        { file: 'compose.override.yml', mtime: 500 },
      ],
    });
    assert.deepEqual(d, { kind: 'stale', files: ['docker-compose.yml'] });
  });

  it('is quiet when the override is the newest thing', () => {
    assert.equal(
      fileDrift({ generated: 3000, sources: [{ file: 'docker-compose.yml', mtime: 2000 }] }),
      undefined,
    );
  });

  it('calls an absent override unlinked rather than stale', () => {
    // There is nothing to be stale, and "re-run link" is the wrong advice for a
    // project that was never linked in the first place.
    assert.deepEqual(fileDrift({ sources: [{ file: 'compose.yaml', mtime: 1 }] }), {
      kind: 'unlinked',
    });
  });

  it('does not trip on an equal mtime', () => {
    // link writes the override immediately after reading the compose file; on a
    // coarse filesystem clock they can land on the same millisecond, and a
    // strict comparison would report drift on every freshly linked project.
    assert.equal(
      fileDrift({ generated: 1000, sources: [{ file: 'compose.yaml', mtime: 1000 }] }),
      undefined,
    );
  });
});

suite('identityDrift — the project name moving out from under the override', () => {
  it('reports a renamed directory', () => {
    assert.deepEqual(identityDrift('oldname', 'newname'), {
      kind: 'renamed',
      was: 'oldname',
      now: 'newname',
    });
  });

  it('is quiet when the name still matches', () => {
    assert.equal(identityDrift('demo', 'demo'), undefined);
  });

  it('says nothing about a project that was never linked', () => {
    assert.equal(identityDrift(undefined, 'demo'), undefined);
  });
});

suite('routeDrift — the plan against what is actually serving', () => {
  it('reports a planned address no container answers on', () => {
    assert.deepEqual(routeDrift(['api.shop.test', 'web.shop.test'], ['web.shop.test'], true), {
      kind: 'divergent',
      unserved: ['api.shop.test'],
      orphaned: [],
    });
  });

  it('reports an address still being served that the plan dropped', () => {
    assert.deepEqual(routeDrift(['web.shop.test'], ['web.shop.test', 'old.shop.test'], true), {
      kind: 'divergent',
      unserved: [],
      orphaned: ['old.shop.test'],
    });
  });

  it('is quiet when both sides agree', () => {
    assert.equal(routeDrift(['web.shop.test'], ['web.shop.test'], true), undefined);
  });

  it('says nothing when nothing is running', () => {
    // Nothing to disagree with is not the same as agreement. Reporting every
    // stopped project as divergent would make the check noise, and noise is
    // how a real warning gets skipped.
    assert.equal(routeDrift(['web.shop.test'], [], false), undefined);
  });
});

suite('ordering and severity', () => {
  it('puts the drift the user actually hits first', () => {
    const all: Drift[] = [
      { kind: 'stale', files: ['compose.yaml'] },
      { kind: 'divergent', unserved: ['a.test'], orphaned: [] },
      { kind: 'renamed', was: 'a', now: 'b' },
    ];
    assert.deepEqual(rank(all).map((d) => d.kind), ['divergent', 'renamed', 'stale']);
  });

  it('does not let a touched file block a working address', () => {
    // Refusing to open a URL that works because a compose file was saved would
    // train people to reach for --force, at which point the checks that do
    // matter stop being read.
    assert.equal(blocks({ kind: 'stale', files: ['compose.yaml'] }), false);
    assert.equal(blocks({ kind: 'divergent', unserved: ['a.test'], orphaned: [] }), true);
    assert.equal(blocks({ kind: 'renamed', was: 'a', now: 'b' }), true);
    assert.equal(blocks({ kind: 'unlinked' }), true);
  });
});

suite('describe — every drift names its fix', () => {
  const cases: Drift[] = [
    { kind: 'unlinked' },
    { kind: 'stale', files: ['docker-compose.yml'] },
    { kind: 'renamed', was: 'oldname', now: 'newname' },
    { kind: 'divergent', unserved: ['api.shop.test'], orphaned: [] },
  ];

  for (const d of cases) {
    it(`${d.kind} carries a runnable command`, () => {
      const { message, fix } = describe(d);
      assert.ok(message.length > 0, 'has a message');
      assert.match(fix, /unport|docker/, 'names a command, not a vague suggestion');
    });
  }

  it('names the old project in the rename fix, since that is where the containers are', () => {
    const { fix } = describe({ kind: 'renamed', was: 'oldname', now: 'newname' });
    assert.match(fix, /oldname/);
  });
});
