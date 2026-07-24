/** Port classification (DESIGN.md §4.1).
 *
 *  The registry below is a PRIOR, not an answer. The corpus survey (§8) found
 *  25 distinct container ports it cannot identify across 30 real projects, so
 *  `up` probes the running container and classifies from what actually replies.
 *  This module supplies the static guess `plan` shows before anything runs. */

export type PortKind = 'tcp' | 'http' | 'unknown';

export interface Classification {
  kind: PortKind;
  /** wire protocol name when kind === 'tcp' */
  wire?: string;
}

/** Ports that speak a non-HTTP wire protocol and therefore cannot be
 *  host-header routed at all. */
export const TCP_WIRE: ReadonlyMap<number, string> = new Map([
  [5432, 'postgresql'], [6543, 'postgresql'], [3306, 'mysql'], [1433, 'mssql'],
  [1521, 'oracle'], [26257, 'cockroachdb'], [6379, 'redis'], [27017, 'mongodb'],
  [11211, 'memcached'], [9092, 'kafka'], [29092, 'kafka'], [9093, 'kafka'],
  [2181, 'zookeeper'], [5672, 'amqp'], [61616, 'activemq'], [4222, 'nats'],
  [9300, 'elastic-transport'], [7233, 'temporal-grpc'], [50051, 'grpc'],
  [22, 'ssh'], [222, 'ssh'], [2222, 'ssh'],
  [25, 'smtp'], [465, 'smtps'], [587, 'submission'], [1025, 'smtp'],
  [143, 'imap'], [993, 'imaps'], [110, 'pop3'], [995, 'pop3s'],
  [53, 'dns'], [389, 'ldap'], [636, 'ldaps'],
  [1883, 'mqtt'], [8883, 'mqtt-tls'], [3478, 'turn'],
  [5005, 'jdwp'], [9229, 'node-inspect'], [5678, 'debugpy'],
]);

/** Ports overwhelmingly likely to speak HTTP. */
export const HTTP_HINT: ReadonlySet<number> = new Set([
  80, 443, 3000, 3001, 4000, 4200, 5000, 5173, 8000, 8080, 8081, 8443, 8888,
  9000, 9001, 9090, 9200, 15672, 8123, 7700, 5601, 3100, 1080, 8025,
]);

/** plaintext -> TLS twin. A service publishing both is one application, not two
 *  (§4.1); the edge terminates TLS itself so the TLS port is dropped. */
export const TLS_TWIN: ReadonlyMap<number, number> = new Map([
  [80, 443], [8000, 8443], [8080, 8443], [9000, 9443], [3000, 3443], [5000, 5443],
]);

export function classify(target: number): Classification {
  const wire = TCP_WIRE.get(target);
  if (wire !== undefined) return { kind: 'tcp', wire };
  if (HTTP_HINT.has(target)) return { kind: 'http' };
  return { kind: 'unknown' };
}

export interface TwinCollapse {
  kept: number[];
  /** dropped[i] = { tls, plain } — the TLS port folded into its plaintext twin */
  dropped: Array<{ tls: number; plain: number }>;
}

/** Collapse HTTP/HTTPS pairs on a single service down to the plaintext port. */
export function collapseTlsTwins(ports: readonly number[]): TwinCollapse {
  const set = new Set(ports);
  const dropped: TwinCollapse['dropped'] = [];
  for (const [plain, tls] of TLS_TWIN) {
    if (set.has(plain) && set.has(tls)) {
      set.delete(tls);
      dropped.push({ tls, plain });
    }
  }
  return { kept: [...set].sort((a, b) => a - b), dropped };
}

export interface PortRun {
  from: number;
  to: number;
}

/** Collapse contiguous port runs (DESIGN.md §4.1).
 *
 *  LocalStack publishes `127.0.0.1:4510-4559:4510-4559`; compose expands that
 *  into 50 separate port entries. Minting 50 hostnames for one service is
 *  absurd output, so runs of `minRun` or more collapse into a single range
 *  that stays published rather than being routed. */
export function groupContiguous(
  ports: readonly number[],
  minRun = 4,
): { runs: PortRun[]; singles: number[] } {
  const sorted = [...new Set(ports)].sort((a, b) => a - b);
  const runs: PortRun[] = [];
  const singles: number[] = [];

  let i = 0;
  while (i < sorted.length) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1]! === sorted[j]! + 1) j++;
    const len = j - i + 1;
    if (len >= minRun) runs.push({ from: sorted[i]!, to: sorted[j]! });
    else for (let k = i; k <= j; k++) singles.push(sorted[k]!);
    i = j + 1;
  }
  return { runs, singles };
}
