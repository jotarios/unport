/** Turn routed endpoints into host-side connection variables.
 *
 *  Pure: takes the resolved project plus the plan, returns variables. No IO, so
 *  every naming and credential rule is directly testable.
 *
 *  The hard part is not building a URL, it is naming it. Two postgres services
 *  in one project — a database and its pooler, which is an extremely common
 *  shape — both want DATABASE_URL, and silently picking one produces a config
 *  that works until it very confusingly doesn't (§4.5). */

import type { ComposeProject, ComposeService } from '../compose/types.ts';
import type { Plan } from './plan.ts';

export interface EnvVar {
  name: string;
  value: string;
  service: string;
  /** the variable name before collision-suffixing, when it was renamed */
  preferred?: string;
  /** the name came from x-unport.env rather than being derived */
  explicit?: boolean;
  /** true when the value embeds a credential */
  secret: boolean;
}

/** Canonical variable name per wire protocol. Postgres and MySQL deliberately
 *  share DATABASE_URL — a project running both has a genuine ambiguity and
 *  should see it, not have one silently win. */
const VAR_BY_WIRE: Readonly<Record<string, string>> = {
  postgresql: 'DATABASE_URL',
  mysql: 'DATABASE_URL',
  mssql: 'DATABASE_URL',
  cockroachdb: 'DATABASE_URL',
  oracle: 'DATABASE_URL',
  redis: 'REDIS_URL',
  mongodb: 'MONGO_URL',
  amqp: 'AMQP_URL',
  kafka: 'KAFKA_BOOTSTRAP',
  memcached: 'MEMCACHED_URL',
  'elastic-transport': 'ELASTICSEARCH_TRANSPORT',
  smtp: 'SMTP_URL',
  smtps: 'SMTP_URL',
  submission: 'SMTP_URL',
  imap: 'IMAP_URL',
  imaps: 'IMAP_URL',
  pop3: 'POP3_URL',
  pop3s: 'POP3_URL',
};

const SCHEME_BY_WIRE: Readonly<Record<string, string>> = {
  postgresql: 'postgresql',
  mysql: 'mysql',
  mssql: 'sqlserver',
  cockroachdb: 'postgresql',
  redis: 'redis',
  mongodb: 'mongodb',
  amqp: 'amqp',
  smtp: 'smtp',
  smtps: 'smtps',
  submission: 'smtp',
  imap: 'imap',
  imaps: 'imaps',
  pop3: 'pop3',
  pop3s: 'pop3s',
};

interface Credentials {
  user?: string;
  password?: string;
  database?: string;
}

/** Read credentials out of the service's own environment.
 *
 *  Every image spells these differently, and a pooler in front of a database
 *  spells them differently again (edoburu/pgbouncer uses DB_USER, not
 *  POSTGRES_USER) — so the lookup is per-variable, not per-image. */
export function credentialsFor(svc: ComposeService, wire: string): Credentials {
  const env = svc.environment ?? {};
  const get = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = env[k];
      if (v !== null && v !== undefined && v !== '') return String(v);
    }
    return undefined;
  };

  switch (wire) {
    case 'postgresql':
    case 'cockroachdb': {
      // The postgres image defaults POSTGRES_USER to `postgres` and POSTGRES_DB
      // to the user. Omitting them yields `postgresql://:secret@host:5433`,
      // which is a URL that parses and then fails to connect — worse than no
      // output at all, because it looks correct.
      const user = get('POSTGRES_USER', 'PGUSER', 'DB_USER', 'POSTGRESQL_USERNAME') ?? 'postgres';
      return {
        user,
        password: get('POSTGRES_PASSWORD', 'PGPASSWORD', 'DB_PASSWORD', 'POSTGRESQL_PASSWORD'),
        database: get('POSTGRES_DB', 'PGDATABASE', 'DB_NAME', 'POSTGRESQL_DATABASE') ?? user,
      };
    }
    case 'mysql':
      return {
        user: get('MYSQL_USER', 'MARIADB_USER') ?? (get('MYSQL_ROOT_PASSWORD') ? 'root' : undefined),
        password: get('MYSQL_PASSWORD', 'MARIADB_PASSWORD', 'MYSQL_ROOT_PASSWORD'),
        database: get('MYSQL_DATABASE', 'MARIADB_DATABASE'),
      };
    case 'mongodb':
      return {
        user: get('MONGO_INITDB_ROOT_USERNAME', 'MONGODB_ROOT_USER'),
        password: get('MONGO_INITDB_ROOT_PASSWORD', 'MONGODB_ROOT_PASSWORD'),
        database: get('MONGO_INITDB_DATABASE'),
      };
    case 'redis': {
      const cred: Credentials = {};
      const pw = get('REDIS_PASSWORD', 'REDIS_ARGS');
      if (pw) cred.password = /--requirepass\s+(\S+)/.exec(pw)?.[1] ?? pw;
      return cred;
    }
    case 'amqp':
      return {
        user: get('RABBITMQ_DEFAULT_USER'),
        password: get('RABBITMQ_DEFAULT_PASS'),
        database: get('RABBITMQ_DEFAULT_VHOST'),
      };
    case 'mssql':
      return { user: 'sa', password: get('MSSQL_SA_PASSWORD', 'SA_PASSWORD') };
    default:
      return {};
  }
}

const enc = (s: string): string => encodeURIComponent(s);

export function connectionString(
  wire: string,
  address: string,
  cred: Credentials,
): { value: string; secret: boolean } {
  // Kafka advertises a bootstrap list, not a URL.
  if (wire === 'kafka' || wire === 'memcached' || wire === 'elastic-transport') {
    return { value: address, secret: false };
  }

  const scheme = SCHEME_BY_WIRE[wire];
  if (!scheme) return { value: address, secret: false };

  let auth = '';
  if (cred.user && cred.password) auth = `${enc(cred.user)}:${enc(cred.password)}@`;
  else if (cred.user) auth = `${enc(cred.user)}@`;
  else if (cred.password) auth = `:${enc(cred.password)}@`;

  const db = cred.database ? `/${enc(cred.database)}` : '';
  return { value: `${scheme}://${auth}${address}${db}`, secret: Boolean(cred.password) };
}

const upper = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');

export function buildEnv(project: ComposeProject, plan: Plan): EnvVar[] {
  const draft: EnvVar[] = [];

  for (const route of plan.routes) {
    const svc = project.services[route.service];
    const explicit = svc?.['x-unport']?.env;

    if (route.kind === 'http') {
      draft.push({
        name: explicit ?? `${upper(route.service)}_URL`,
        value: `https://${route.host}`,
        service: route.service,
        secret: false,
        ...(explicit ? { explicit: true } : {}),
      });
      continue;
    }
    if (route.kind !== 'tcp') continue;

    const address = `127.0.0.1:${route.alloc.port}`;
    const cred = svc ? credentialsFor(svc, route.wire) : {};
    const { value, secret } = connectionString(route.wire, address, cred);
    draft.push({
      name: explicit ?? VAR_BY_WIRE[route.wire] ?? `${upper(route.service)}_URL`,
      value,
      service: route.service,
      secret,
      ...(explicit ? { explicit: true } : {}),
    });
  }

  return disambiguate(draft);
}

/** Two services competing for one variable name both get a suffixed name, and
 *  the bare name is emitted by neither.
 *
 *  Leaving `DATABASE_URL` pointing at whichever service happened to sort first
 *  is worse than not emitting it: the caller gets something that connects, so
 *  nothing looks broken until the pooler and the database behave differently
 *  under load. An explicit `x-unport.env` opts a service back into the bare
 *  name deliberately. */
function disambiguate(vars: readonly EnvVar[]): EnvVar[] {
  const byName = new Map<string, EnvVar[]>();
  for (const v of vars) byName.set(v.name, [...(byName.get(v.name) ?? []), v]);

  const out: EnvVar[] = [];
  for (const [name, group] of byName) {
    if (group.length === 1) {
      out.push(group[0]!);
      continue;
    }
    // An explicit `x-unport.env` is a deliberate nomination: that service keeps
    // the bare name and the rest are suffixed around it. Without this the
    // nomination mechanism does nothing, since the winner would be renamed too.
    const nominated = group.filter((v) => v.explicit);
    if (nominated.length === 1) {
      for (const v of group) {
        out.push(v.explicit ? v : { ...v, name: `${name}_${upper(v.service)}`, preferred: name });
      }
      continue;
    }
    for (const v of group) {
      out.push({ ...v, name: `${name}_${upper(v.service)}`, preferred: name });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export type EnvFormat = 'shell' | 'dotenv' | 'json';

/** Single-quote for `eval $(unport env)`; embedded quotes are closed, escaped
 *  and reopened so a password containing `'` cannot break out. */
const shellQuote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

export function formatEnv(vars: readonly EnvVar[], format: EnvFormat): string {
  if (format === 'json') {
    return `${JSON.stringify(Object.fromEntries(vars.map((v) => [v.name, v.value])), null, 2)}\n`;
  }
  return `${vars
    .map((v) => (format === 'shell' ? `export ${v.name}=${shellQuote(v.value)}` : `${v.name}=${v.value}`))
    .join('\n')}\n`;
}
