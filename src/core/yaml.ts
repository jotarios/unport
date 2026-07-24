/** Minimal YAML emitter — just enough for the override document.
 *
 *  A dependency is not worth it: we emit maps, sequences, scalars and exactly
 *  two custom tags (`!reset`, `!override`). Keeping the package at zero runtime
 *  dependencies matters more for a globally-installed CLI than saving 60 lines. */

const TAG = Symbol('yaml.tag');

export interface Tagged {
  [TAG]: string;
  value: unknown;
}

export const tagged = (tag: string, value: unknown): Tagged => ({ [TAG]: tag, value });
const isTagged = (v: unknown): v is Tagged =>
  typeof v === 'object' && v !== null && TAG in (v as Record<symbol, unknown>);

/** Compose merges list values across files, so an override cannot remove a
 *  `ports:` entry by listing fewer. These two tags are the only way out.
 *  Verified against Docker Compose v5.x. */
export const RESET = tagged('!reset', null);
export const override = (value: unknown): Tagged => tagged('!override', value);

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function scalar(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = String(v);
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const key = (k: string): string => (PLAIN_KEY.test(k) ? k : scalar(k));

export function toYaml(value: unknown, indent = 0): string {
  const pad = ' '.repeat(indent);

  if (isTagged(value)) {
    const inner = value.value;
    if (inner === null || inner === undefined) return `${value[TAG]} null`;
    // A tagged collection renders as `!tag` then the block beneath it.
    return `${value[TAG]}\n${toYaml(inner, indent)}`;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return value
      .map((item) => {
        if (item !== null && typeof item === 'object' && !isTagged(item)) {
          return `${pad}- ${toYaml(item, indent + 2).trimStart()}`;
        }
        return `${pad}- ${scalar(item)}`;
      })
      .join('\n');
  }

  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    return entries
      .map(([k, v]) => {
        if (isTagged(v)) {
          const rendered = toYaml(v, indent + 2);
          return rendered.includes('\n')
            ? `${pad}${key(k)}: ${rendered}`
            : `${pad}${key(k)}: ${rendered}`;
        }
        if (Array.isArray(v)) {
          return v.length === 0
            ? `${pad}${key(k)}: []`
            : `${pad}${key(k)}:\n${toYaml(v, indent + 2)}`;
        }
        if (v !== null && typeof v === 'object') {
          const body = toYaml(v, indent + 2);
          return body === '{}' ? `${pad}${key(k)}: {}` : `${pad}${key(k)}:\n${body}`;
        }
        return `${pad}${key(k)}: ${scalar(v)}`;
      })
      .join('\n');
  }

  return `${pad}${scalar(value)}`;
}
