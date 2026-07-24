import { homedir } from 'node:os';
import path from 'node:path';

export const root = (): string => process.env['UNPORT_HOME'] ?? path.join(homedir(), '.unport');

export const paths = () => {
  const r = root();
  return {
    root: r,
    state: path.join(r, 'state.json'),
    ports: path.join(r, 'ports.json'),
    cache: path.join(r, 'cache'),
    edge: path.join(r, 'edge'),
    edgeCompose: path.join(r, 'edge', 'compose.yml'),
    traefikConfig: path.join(r, 'edge', 'traefik.yml'),
    corefile: path.join(r, 'edge', 'Corefile'),
    dynamic: path.join(r, 'edge', 'dynamic'),
    certs: path.join(r, 'edge', 'certs'),
    caCert: path.join(r, 'edge', 'certs', 'rootCA.pem'),
    caKey: path.join(r, 'edge', 'certs', 'rootCA-key.pem'),
  };
};

/** macOS per-TLD resolver file. Linux uses a different mechanism entirely. */
export const resolverFile = (tld: string): string => `/etc/resolver/${tld}`;

export const EDGE_PROJECT = 'unport-edge';
export const NETWORK = 'unport';
/** Unprivileged DNS port; /etc/resolver supports a `port` directive, so the
 *  resolver never needs to bind 53 and never needs root to run. */
export const DNS_PORT = 15353;
