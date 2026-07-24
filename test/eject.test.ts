import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { ejectHeader, ejectRunCommand } from '../src/commands/eject.ts';

const run = promisify(execFile);

describe('ejectRunCommand', () => {
  it('lists every base file plus the ejected one, in order', () => {
    assert.equal(
      ejectRunCommand(['docker-compose.yml'], 'compose.unport.yml'),
      'docker compose -f docker-compose.yml -f compose.unport.yml up -d',
    );
  });

  it('preserves a multi-file base (override sibling and all)', () => {
    assert.equal(
      ejectRunCommand(['compose.yaml', 'compose.override.yaml'], 'compose.unport.yml'),
      'docker compose -f compose.yaml -f compose.override.yaml -f compose.unport.yml up -d',
    );
  });
});

describe('ejectHeader', () => {
  const h = ejectHeader({ project: 'shop', label: 'shop', command: 'docker compose -f a.yml -f compose.unport.yml up -d' });

  it('does not carry the managed-file banner — the developer owns this file now', () => {
    assert.doesNotMatch(h, /regenerate with/i);
    assert.doesNotMatch(h, /unport unlink/i);
    assert.doesNotMatch(h, /do not edit/i);
  });

  it('embeds the exact run command', () => {
    assert.match(h, /docker compose -f a\.yml -f compose\.unport\.yml up -d/);
  });

  it('is honest that the edge is still required', () => {
    assert.match(h, /unport init/);
  });
});

/** The contract: eject leaves a real, committable compose file that no longer
 *  mentions unport as its manager, and hands back the plain command. */
describe('eject CLI contract', () => {
  const cli = path.resolve('src/cli.ts');

  const fixture = async (compose: string): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), 'unport-eject-'));
    await writeFile(path.join(dir, 'docker-compose.yml'), compose, 'utf8');
    return dir;
  };

  const eject = async (dir: string, args: string[] = []) => {
    try {
      const { stdout, stderr } = await run('node', [cli, 'eject', '-C', dir, ...args]);
      return { code: 0, stdout, stderr };
    } catch (e) {
      const x = e as { code?: number; stdout?: string; stderr?: string };
      return { code: x.code ?? 1, stdout: x.stdout ?? '', stderr: x.stderr ?? '' };
    }
  };

  it('writes a standalone compose file and prints the plain command', async () => {
    const dir = await fixture('services:\n  web:\n    image: nginx\n    ports: ["8080:80"]\n');
    const r = await eject(dir);
    assert.equal(r.code, 0);

    const file = await readFile(path.join(dir, 'compose.unport.yml'), 'utf8');
    // It routes web (traefik labels) and is owned by the developer, not unport.
    assert.match(file, /traefik\.enable/);
    assert.doesNotMatch(file, /regenerate with `unport link`/);
    // The printed command is copy-pasteable and includes the ejected file.
    assert.match(r.stdout, /docker compose -f docker-compose\.yml -f compose\.unport\.yml up -d/);
  });

  it('refuses to clobber an existing target without --force', async () => {
    const dir = await fixture('services:\n  web:\n    image: nginx\n    ports: ["8080:80"]\n');
    await writeFile(path.join(dir, 'compose.unport.yml'), '# mine\n', 'utf8');
    const r = await eject(dir);
    assert.equal(r.code, 1);
    // The file the user already had is untouched.
    assert.equal(await readFile(path.join(dir, 'compose.unport.yml'), 'utf8'), '# mine\n');
  });

  it('--dry-run writes nothing', async () => {
    const dir = await fixture('services:\n  web:\n    image: nginx\n    ports: ["8080:80"]\n');
    const r = await eject(dir, ['--dry-run']);
    assert.equal(r.code, 0);
    await assert.rejects(readFile(path.join(dir, 'compose.unport.yml'), 'utf8'));
  });
});
