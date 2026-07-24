import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { selectAddresses } from '../src/commands/url.ts';

const run = promisify(execFile);

describe('selectAddresses', () => {
  const one = [{ address: 'https://a.test', port: 80 }];
  const two = [
    { address: 'https://minio-9000.p.test', port: 9000 },
    { address: 'https://minio-9001.p.test', port: 9001 },
  ];

  it('returns the single address when there is no ambiguity', () => {
    assert.deepEqual(selectAddresses(one, {}), { ok: true, addresses: ['https://a.test'] });
  });

  it('refuses to guess between two addresses', () => {
    // Picking one would bind the caller's script to whichever sorted first and
    // break silently the day the other one was meant.
    const s = selectAddresses(two, {});
    assert.equal(s.ok, false);
    assert.equal(s.ok === false && s.reason, 'ambiguous');
  });

  it('resolves ambiguity with an explicit port', () => {
    assert.deepEqual(selectAddresses(two, { port: 9001 }), {
      ok: true,
      addresses: ['https://minio-9001.p.test'],
    });
  });

  it('reports a port that does not exist, listing what does', () => {
    const s = selectAddresses(two, { port: 1234 });
    assert.equal(s.ok === false && s.reason, 'no-such-port');
    assert.equal(s.ok === false && s.candidates.length, 2);
  });

  it('--all returns every address rather than erroring', () => {
    const s = selectAddresses(two, { all: true });
    assert.equal(s.ok && s.addresses.length, 2);
  });

  it('reports none when there is nothing to return', () => {
    assert.equal(selectAddresses([], {}).ok, false);
  });
});

/** The contract scripts actually depend on: bare address on stdout, nothing
 *  else, and a non-zero exit with EMPTY stdout on every failure. */
describe('url CLI contract', () => {
  const cli = path.resolve('src/cli.ts');

  const fixture = async (compose: string): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'unport-url-'));
    await writeFile(path.join(dir, 'docker-compose.yml'), compose, 'utf8');
    return dir;
  };

  const url = async (dir: string, args: string[]) => {
    try {
      const { stdout } = await run('node', [cli, 'url', '-C', dir, ...args]);
      return { code: 0, stdout };
    } catch (e) {
      const x = e as { code?: number; stdout?: string };
      return { code: x.code ?? 1, stdout: x.stdout ?? '' };
    }
  };

  it('prints exactly the address and nothing else', async () => {
    const dir = await fixture('services:\n  web:\n    image: nginx\n    ports: ["8080:80"]\n');
    const r = await url(dir, ['web']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^https:\/\/web\.[a-z0-9-]+\.test\n$/);
  });

  it('keeps stdout empty when it fails, so $(...) yields nothing', async () => {
    const dir = await fixture('services:\n  web:\n    image: nginx\n    ports: ["8080:80"]\n');
    const r = await url(dir, ['nosuch']);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
  });

  it('errors rather than guessing when the project has several URLs', async () => {
    const dir = await fixture(
      'services:\n  a:\n    image: nginx\n    ports: ["8080:80"]\n' +
        '  b:\n    image: nginx\n    ports: ["8081:80"]\n',
    );
    const r = await url(dir, []);
    assert.equal(r.code, 1);
    assert.equal(r.stdout, '');
  });

  it('emits one address per line under --all', async () => {
    const dir = await fixture(
      'services:\n  a:\n    image: nginx\n    ports: ["8080:80"]\n' +
        '  b:\n    image: nginx\n    ports: ["8081:80"]\n',
    );
    const r = await url(dir, ['--all']);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim().split('\n').length, 2);
  });
});
