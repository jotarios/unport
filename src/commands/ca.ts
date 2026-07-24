/** `unport ca path | trust | untrust` — certificate authority lifecycle.
 *
 *  Split out from `init` because trusting a root CA is the one step people
 *  reasonably refuse, defer, or want to inspect first. `path` exists so it can
 *  be pointed at a language runtime's own trust store:
 *
 *      NODE_EXTRA_CA_CERTS=$(unport ca path) node app.js
 */

import { access } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { trustStep, untrustStep } from '../core/ca.ts';
import { paths } from '../core/paths.ts';
import { readState, writeState } from '../core/state.ts';
import { dim, green, red, yellow } from '../util/fmt.ts';

const err = (s: string) => process.stderr.write(`${s}\n`);

const runInteractive = (cmd: string, args: string[]): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`exited ${code}`))));
  });

export async function caCommand(sub: string): Promise<number> {
  const p = paths();
  const exists = await access(p.caCert).then(() => true).catch(() => false);

  if (!exists) {
    err(`${red('no CA')} at ${p.caCert}`);
    err(dim('run `unport init` first'));
    return 1;
  }

  switch (sub) {
    case 'path':
      // stdout only, so it composes: NODE_EXTRA_CA_CERTS=$(unport ca path)
      process.stdout.write(`${p.caCert}\n`);
      return 0;

    case 'trust': {
      const t = trustStep(p.caCert);
      err(`${yellow('→')} ${t.what}`);
      try {
        await runInteractive(t.cmd, t.args);
      } catch {
        err(`${red('failed')} — run it yourself:`);
        err(`  ${dim([t.cmd, ...t.args].join(' '))}`);
        return 1;
      }
      const state = await readState();
      if (state) await writeState({ ...state, caTrusted: true });
      err(`${green('✓')} CA trusted`);
      return 0;
    }

    case 'untrust': {
      const u = untrustStep(p.caCert);
      try {
        await runInteractive(u.cmd, u.args);
      } catch {
        err(`${red('failed')} — run it yourself:`);
        err(`  ${dim([u.cmd, ...u.args].join(' '))}`);
        return 1;
      }
      const state = await readState();
      if (state) await writeState({ ...state, caTrusted: false });
      err(`${green('✓')} CA untrusted`);
      return 0;
    }

    default:
      err(`${red('unknown')} "${sub}" — expected: path | trust | untrust`);
      return 1;
  }
}
