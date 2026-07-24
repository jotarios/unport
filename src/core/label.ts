/** The hostname label — deliberately NOT the compose project name.
 *
 *  Changing compose's project name would rename containers, networks and
 *  volumes: `canals-takehome-eda_pgdata` becomes `canals_pgdata` and the
 *  developer's database appears to vanish. The label affects hostnames only;
 *  compose's identity is left exactly as it was.
 *
 *  Precedence, most-local first:
 *    1. --name                     this invocation
 *    2. UNPORT_NAME in .env        machine-local, persisted by `unport link`
 *    3. x-unport.name in compose   checked in, shared with the team
 *    4. compose project name       fallback */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { dnsLabel } from './naming.ts';

export type LabelSource = 'flag' | 'env' | 'compose-file' | 'project-name';

export interface LabelSources {
  flag?: string | undefined;
  env?: string | undefined;
  composeFile?: string | undefined;
  projectName: string;
}

export interface ResolvedLabel {
  label: string;
  source: LabelSource;
  /** the raw input, when normalization had to change it */
  raw?: string;
}

export function resolveLabel(s: LabelSources): ResolvedLabel {
  const pick: Array<[LabelSource, string | undefined]> = [
    ['flag', s.flag],
    ['env', s.env],
    ['compose-file', s.composeFile],
    ['project-name', s.projectName],
  ];

  for (const [source, raw] of pick) {
    if (raw === undefined || raw.trim() === '') continue;
    const label = dnsLabel(raw.trim());
    if (label === '') continue;
    return label === raw.trim() ? { label, source } : { label, source, raw: raw.trim() };
  }
  return { label: dnsLabel(s.projectName), source: 'project-name' };
}

/** Read a single key out of a project's .env without interpreting the rest. */
export async function readEnvVar(dir: string, key: string): Promise<string | undefined> {
  try {
    const body = await readFile(path.join(dir, '.env'), 'utf8');
    for (const line of body.split('\n')) {
      const m = new RegExp(`^\\s*${key}\\s*=(.*)$`).exec(line);
      if (m) return m[1]!.trim().replace(/^["']|["']$/g, '');
    }
  } catch {
    /* no .env */
  }
  return undefined;
}

/** Upsert a key in a .env body, preserving everything else. */
export function upsertEnvVar(body: string, key: string, value: string): string {
  const lines = body.split('\n');
  const idx = lines.findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
  if (idx === -1) {
    const sep = body.length === 0 || body.endsWith('\n') ? '' : '\n';
    return `${body}${sep}${key}=${value}\n`;
  }
  lines[idx] = `${key}=${value}`;
  return lines.join('\n');
}

export function removeEnvVar(body: string, key: string): string {
  const lines = body.split('\n');
  const idx = lines.findIndex((l) => new RegExp(`^\\s*${key}\\s*=`).test(l));
  if (idx === -1) return body;
  lines.splice(idx, 1);
  return lines.join('\n');
}
