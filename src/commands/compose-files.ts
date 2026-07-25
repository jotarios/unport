/** Which compose files a project uses, and how `.env` wires compose to the
 *  unport override.
 *
 *  This is the plumbing the read-only commands (`url`, `env`, `open`, `connect`,
 *  `plan`) need to resolve a project, plus the `.env` COMPOSE_FILE editing that
 *  `link` / `unlink` / `eject` do. It lives outside the link command so those
 *  six commands stop importing a command module just to find compose files. */

import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { COMPOSE_OVERRIDES, COMPOSE_PRIMARY } from '../compose/files.ts';
import { readEnvVar } from '../core/label.ts';
import { OVERRIDE_FILE } from '../core/override.ts';

const exists = async (p: string): Promise<boolean> =>
  access(p).then(() => true).catch(() => false);

/** Mirror compose's own file discovery so COMPOSE_FILE lists what it would
 *  have loaded anyway, plus ours. */
export async function detectComposeFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const f of COMPOSE_PRIMARY) {
    if (await exists(path.join(dir, f))) {
      found.push(f);
      break;
    }
  }
  for (const f of COMPOSE_OVERRIDES) {
    if (await exists(path.join(dir, f))) {
      found.push(f);
      break;
    }
  }
  return found;
}

/** The compose files the project would use WITHOUT unport.
 *
 *  `.env` sets COMPOSE_FILE to include our override, so a plain resolve feeds
 *  unport its own output: routed services already have `ports: !reset null`, so
 *  they look like unpublished internal services and get dropped. Re-linking
 *  would erode the routing a little more each time. */
export async function baseComposeFiles(dir: string, explicit?: string[]): Promise<string[]> {
  if (explicit?.length) return explicit;
  const configured = await readEnvVar(dir, 'COMPOSE_FILE');
  if (configured) {
    const parts = configured.split(':').filter((f) => f && f !== OVERRIDE_FILE);
    if (parts.length > 0) return parts;
  }
  return detectComposeFiles(dir);
}

interface EnvUpdate {
  action: 'create' | 'update' | 'none';
  content: string;
  value: string;
  line: string;
}

export async function planEnvUpdate(envPath: string, composeFiles: string[]): Promise<EnvUpdate> {
  const desired = [...composeFiles, OVERRIDE_FILE];
  const value = desired.join(':');
  const line = `COMPOSE_FILE=${value}`;

  if (!(await exists(envPath))) {
    return { action: 'create', content: `${line}\n`, value, line };
  }

  const body = await readFile(envPath, 'utf8');
  const lines = body.split('\n');
  const idx = lines.findIndex((l) => /^\s*COMPOSE_FILE\s*=/.test(l));

  if (idx === -1) {
    const sep = body.endsWith('\n') || body.length === 0 ? '' : '\n';
    return { action: 'update', content: `${body}${sep}${line}\n`, value, line };
  }

  const current = lines[idx]!.split('=').slice(1).join('=').trim();
  const parts = current.split(':').filter(Boolean);
  if (parts.includes(OVERRIDE_FILE)) {
    return { action: 'none', content: body, value: current, line: lines[idx]! };
  }

  // Preserve whatever the project already configured; append ours last so it
  // wins on merge.
  const merged = [...parts, OVERRIDE_FILE].join(':');
  lines[idx] = `COMPOSE_FILE=${merged}`;
  return { action: 'update', content: lines.join('\n'), value: merged, line: lines[idx]! };
}

export function stripFromEnv(body: string, discovered: readonly string[] = []): string {
  const lines = body.split('\n');
  const idx = lines.findIndex((l) => /^\s*COMPOSE_FILE\s*=/.test(l));
  if (idx === -1) return body;

  const value = lines[idx]!.split('=').slice(1).join('=').trim();
  const parts = value.split(':').filter((p) => p && p !== OVERRIDE_FILE);

  const redundant =
    parts.length === discovered.length && parts.every((p, i) => p === discovered[i]);

  if (parts.length === 0 || redundant) lines.splice(idx, 1);
  else lines[idx] = `COMPOSE_FILE=${parts.join(':')}`;
  return lines.join('\n');
}
