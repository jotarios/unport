/** What `init` changed on this machine, so `uninstall` can reverse exactly
 *  that and nothing else. A tool that installs a root CA has to be provably
 *  reversible before anyone should be willing to run it. */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { paths } from './paths.ts';

export interface InstallState {
  version: number;
  tld: string;
  createdAt: string;
  /** absolute paths unport created and may delete */
  files: string[];
  /** docker networks unport created */
  networks: string[];
  /** true once the CA has been added to the system trust store */
  caTrusted: boolean;
  /** resolver file, when unport wrote one */
  resolver?: string;
  dnsPort: number;
}

export const EMPTY: InstallState = {
  version: 1,
  tld: 'test',
  createdAt: '',
  files: [],
  networks: [],
  caTrusted: false,
  dnsPort: 15353,
};

export async function readState(): Promise<InstallState | undefined> {
  try {
    return JSON.parse(await readFile(paths().state, 'utf8')) as InstallState;
  } catch {
    return undefined;
  }
}

export async function writeState(s: InstallState): Promise<void> {
  const p = paths().state;
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, `${JSON.stringify(s, null, 2)}\n`, 'utf8');
}
