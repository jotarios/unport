/** The machinery `up` and `down` share.
 *
 *  Both commands are wrappers around one `docker compose <verb>` invocation,
 *  and the two things that make a wrapper correct rather than merely convenient
 *  — targeting exactly the project compose would target, and getting out of the
 *  way of the terminal — have to be identical in both. A `down` that computes
 *  its file list or its project name differently from `up` tears down something
 *  other than what it started. */

import { spawn } from 'node:child_process';
import { access, stat } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import path from 'node:path';
import type { PassthroughArgs } from '../core/argv.ts';
import { createNetwork, edgeStatus, edgeUp } from '../core/edge.ts';
import { NETWORK } from '../core/paths.ts';
import { red } from '../util/fmt.ts';
import { OVERRIDE_FILE } from './link.ts';

/** The compose invocation, with unport's files and project identity pinned.
 *
 *  The files are named explicitly rather than relying on COMPOSE_FILE in `.env`
 *  so the command is the same whether or not that wiring survived, and `-p`
 *  carries compose's OWN resolved project name — containers must land in, and
 *  be torn down from, the project the labels were generated for. */
export function composeArgs(opts: {
  verb: string;
  args: PassthroughArgs;
  baseFiles: readonly string[];
  projectName: string;
  withOverride: boolean;
}): string[] {
  const { args: a } = opts;
  const args = ['compose'];
  for (const f of opts.baseFiles) args.push('-f', f);
  if (opts.withOverride) args.push('-f', OVERRIDE_FILE);
  args.push('-p', opts.projectName);
  for (const p of a.profiles) args.push('--profile', p);
  for (const e of a.envFiles) args.push('--env-file', e);
  args.push(...a.globals);
  args.push(opts.verb, ...a.rest);
  return args;
}

export type LinkState =
  | { action: 'create'; because?: undefined }
  | { action: 'refresh'; because: string }
  | { action: 'none'; because?: undefined };

/** Is the override missing, or older than the files it was generated from?
 *
 *  `.env` is deliberately not consulted even though it is a compose input:
 *  `link` writes the override first and `.env` second, so `.env` is always the
 *  newer file and every `up` would relink forever. */
export async function linkState(dir: string, baseFiles: readonly string[]): Promise<LinkState> {
  let generated: number;
  try {
    generated = (await stat(path.join(dir, OVERRIDE_FILE))).mtimeMs;
  } catch {
    return { action: 'create' };
  }
  for (const f of baseFiles) {
    try {
      if ((await stat(path.resolve(dir, f))).mtimeMs > generated) {
        return { action: 'refresh', because: f };
      }
    } catch {
      /* compose already validated the file list */
    }
  }
  return { action: 'none' };
}

export const overrideExists = (dir: string): Promise<boolean> =>
  access(path.join(dir, OVERRIDE_FILE)).then(() => true).catch(() => false);

export interface EdgeProblem {
  message: string;
  fatal: boolean;
}

/** The shared network is required — compose refuses to start a project whose
 *  external network is missing. The edge only affects reachability, so a failure
 *  there is a warning: the user asked to run their project, not to fix DNS. */
export async function ensureEdge(): Promise<EdgeProblem | undefined> {
  try {
    await createNetwork();
  } catch (e) {
    return {
      message: `could not create the "${NETWORK}" network — ${(e as Error).message}`,
      fatal: true,
    };
  }
  const status = await edgeStatus();
  if (status.length > 0 && status.every((c) => c.state === 'running')) return undefined;
  try {
    await edgeUp();
  } catch (e) {
    return { message: `the edge is not running — ${(e as Error).message}`, fatal: false };
  }
  return undefined;
}

/** Run compose with the terminal handed over, and return its exit code. */
export function runCompose(args: readonly string[], cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn('docker', [...args], { cwd, stdio: 'inherit' });

    // Never die before the child. Exiting on a signal would hand the shell
    // prompt back while compose is still stopping containers, and its shutdown
    // output would land on top of whatever the user types next.
    //
    // Whether to relay the signal depends on how it arrived. On a terminal the
    // line discipline delivers Ctrl-C to the entire foreground process group,
    // so compose already has it — sending a second SIGINT would escalate its
    // graceful stop into a force-kill. Off a terminal (CI, a supervisor,
    // `kill -INT $pid`) only this process was signalled, so relaying is the
    // only way the child ever learns. SIGTERM is never sent by a terminal, so
    // it is always relayed.
    const onInt = (): void => {
      if (!process.stdin.isTTY) child.kill('SIGINT');
    };
    const onTerm = (): void => void child.kill('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    const release = (): void => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
    };

    child.on('error', (e: NodeJS.ErrnoException) => {
      release();
      process.stderr.write(
        e.code === 'ENOENT'
          ? `${red('docker not found')} on PATH\n`
          : `${red('could not run docker')} — ${e.message}\n`,
      );
      resolve(127);
    });

    child.on('close', (code, signal) => {
      release();
      // A signal death gives code === null; shells report those as 128+n and
      // anything wrapping unport expects the same.
      if (signal) {
        const n = (osConstants.signals as unknown as Record<string, number>)[signal];
        resolve(128 + (n ?? 0));
        return;
      }
      resolve(code ?? 0);
    });
  });
}
