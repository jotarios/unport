import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ComposeService } from '../src/compose/types.ts';
import { detectHostGuard } from '../src/core/devserver.ts';

const svc = (x?: ComposeService['x-unport']): ComposeService =>
  x ? { image: 'app', 'x-unport': x } : { image: 'app' };

describe('detectHostGuard', () => {
  it('flags well-known dev-server ports', () => {
    assert.ok(detectHostGuard(svc(), 5173), 'Vite');
    assert.ok(detectHostGuard(svc(), 4200), 'Angular');
    assert.ok(detectHostGuard(svc(), 4321), 'Astro');
  });

  it('leaves generic ports alone — 3000/8080 are ordinary app ports too', () => {
    assert.equal(detectHostGuard(svc(), 3000), undefined);
    assert.equal(detectHostGuard(svc(), 8080), undefined);
    assert.equal(detectHostGuard(svc(), 8000), undefined);
  });

  it('names the framework in the signal, for the explain note', () => {
    assert.match(detectHostGuard(svc(), 5173)!.signals[0]!, /5173.*Vite/);
  });

  it('x-unport.devServer: true forces the guard on any port', () => {
    const g = detectHostGuard(svc({ devServer: true }), 3000);
    assert.ok(g);
    assert.match(g.signals[0]!, /x-unport\.devServer/);
  });

  it('x-unport.devServer: false opts out even on a known dev-server port', () => {
    assert.equal(detectHostGuard(svc({ devServer: false }), 5173), undefined);
  });
});
