import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planForward, type TcpEndpoint } from '../src/commands/connect.ts';

const ep = (over: Partial<TcpEndpoint> = {}): TcpEndpoint => ({
  containerPort: 5432,
  published: 5433,
  original: 5433,
  wire: 'postgres',
  ...over,
});

describe('planForward — what to forward, and whether a forward is needed at all', () => {
  it('restores the original port when unport had to move the service', () => {
    // The developer asked for 5433; a collision pushed it to 27507. The default
    // forward puts it back on 5433 so their .env and saved connection work.
    const fwd = planForward([ep({ original: 5433, published: 27507 })], {});
    assert.deepEqual(fwd, {
      kind: 'forward',
      listen: 5433,
      target: 27507,
      wire: 'postgres',
      restored: true,
    });
  });

  it('says "already there" when the port was never moved', () => {
    // preserved: published === original, so forwarding would just collide with
    // the container's own published port. Nothing to do.
    const fwd = planForward([ep({ original: 5433, published: 5433 })], {});
    assert.deepEqual(fwd, { kind: 'already', port: 5433, wire: 'postgres' });
  });

  it('honours an explicit --port even when the service was moved', () => {
    const fwd = planForward([ep({ original: 5433, published: 27507 })], { port: 15433 });
    assert.deepEqual(fwd, {
      kind: 'forward',
      listen: 15433,
      target: 27507,
      wire: 'postgres',
      restored: false, // an explicit port is a choice, not a rescue
    });
  });

  it('lets --port remap a service that was never moved', () => {
    const fwd = planForward([ep({ original: 5433, published: 5433 })], { port: 6543 });
    assert.deepEqual(fwd, {
      kind: 'forward',
      listen: 6543,
      target: 5433,
      wire: 'postgres',
      restored: false,
    });
  });

  it('treats --port equal to the published port as "already there"', () => {
    const fwd = planForward([ep({ original: 5433, published: 27507 })], { port: 27507 });
    assert.deepEqual(fwd, { kind: 'already', port: 27507, wire: 'postgres' });
  });

  it('refuses to guess when a service exposes several TCP ports', () => {
    const many = [ep({ containerPort: 5432 }), ep({ containerPort: 5433, published: 5434 })];
    const fwd = planForward(many, {});
    assert.equal(fwd.kind, 'ambiguous');
    if (fwd.kind === 'ambiguous') assert.equal(fwd.endpoints.length, 2);
  });
});
