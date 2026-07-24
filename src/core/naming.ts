/** Hostname generation (DESIGN.md §1 "Naming").
 *
 *  Multi-port services are a primary path, not an edge case: 40% of surveyed
 *  projects have a service publishing more than one HTTP port (§8). */

import { createHash } from 'node:crypto';

const MAX_LABEL = 63;
const MAX_FQDN = 253;

/** Compose allows `_` in service names; DNS does not. */
export function dnsLabel(raw: string): string {
  const s = raw.toLowerCase().replace(/_/g, '-').replace(/[^a-z0-9-]/g, '');
  const trimmed = s.replace(/^-+/, '').replace(/-+$/, '');
  if (trimmed.length <= MAX_LABEL) return trimmed;
  const tag = createHash('sha256').update(raw).digest('hex').slice(0, 6);
  return `${trimmed.slice(0, MAX_LABEL - 7)}-${tag}`;
}

export interface HostnameInput {
  service: string;
  project: string;
  tld: string;
  /** disambiguating suffix when one service publishes several HTTP ports */
  port?: number;
  /** compose `ports[].name`, which wins over a numeric suffix */
  portName?: string;
}

export function hostname(input: HostnameInput): string {
  const svc = dnsLabel(input.service);
  const proj = dnsLabel(input.project);
  const head = input.portName
    ? `${dnsLabel(input.portName)}.${svc}`
    : input.port !== undefined
      ? dnsLabel(`${input.service}-${input.port}`)
      : svc;
  return `${head}.${proj}.${input.tld}`;
}

/** Returns a list of problems; empty means the name is usable. */
export function validateHostname(host: string): string[] {
  const errs: string[] = [];
  if (host.length > MAX_FQDN) errs.push(`FQDN exceeds ${MAX_FQDN} chars (${host.length})`);
  for (const label of host.split('.')) {
    if (label.length === 0) errs.push('empty DNS label');
    else if (label.length > MAX_LABEL) errs.push(`label "${label}" exceeds ${MAX_LABEL} chars`);
    else if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(label))
      errs.push(`label "${label}" is not a valid DNS label`);
  }
  return errs;
}

/** Detects the `my_api` vs `my-api` collision class (§1). */
export function findLabelCollisions(services: readonly string[]): Map<string, string[]> {
  const byLabel = new Map<string, string[]>();
  for (const s of services) {
    const l = dnsLabel(s);
    byLabel.set(l, [...(byLabel.get(l) ?? []), s]);
  }
  return new Map([...byLabel].filter(([, v]) => v.length > 1));
}
