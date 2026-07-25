import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeInitPlan } from '../src/commands/init.ts';

// computeInitPlan is the decision core of `unport init`. Given what is already
// on the machine (does a CA/network exist, is the CA already trusted) and the
// flags, it decides what init will do. Both the "THIS WILL" preview and the
// execute path read this one result, so they can never disagree:
//
//   keepCA         = haveCA && !force        (regenerating invalidates leaves)
//   alreadyTrusted = keepCA && existing.caTrusted
//   willTrust      = !noTrust && !alreadyTrusted
//   createNetwork  = !netExists

const facts = (
  over: Partial<{ netExists: boolean; haveCA: boolean; caTrusted: boolean }> = {},
) => ({
  netExists: over.netExists ?? false,
  haveCA: over.haveCA ?? false,
  existing: over.caTrusted === undefined ? undefined : { caTrusted: over.caTrusted },
});

describe('computeInitPlan', () => {
  it('fresh machine: create everything, generate and trust the CA', () => {
    assert.deepEqual(computeInitPlan(facts(), {}), {
      createNetwork: true,
      keepCA: false,
      alreadyTrusted: false,
      willTrust: true,
    });
  });

  it('idempotent re-run: keep the trusted CA, ask for nothing that needs sudo', () => {
    assert.deepEqual(
      computeInitPlan(facts({ netExists: true, haveCA: true, caTrusted: true }), {}),
      { createNetwork: false, keepCA: true, alreadyTrusted: true, willTrust: false },
    );
  });

  it('CA exists but was never trusted: keep it, still trust it', () => {
    const plan = computeInitPlan(facts({ haveCA: true, caTrusted: false }), {});
    assert.equal(plan.keepCA, true);
    assert.equal(plan.alreadyTrusted, false);
    assert.equal(plan.willTrust, true);
  });

  it('--force regenerates even a trusted CA, so it must be re-trusted', () => {
    const plan = computeInitPlan(facts({ haveCA: true, caTrusted: true }), { force: true });
    assert.equal(plan.keepCA, false); // force overrides "keep"
    assert.equal(plan.alreadyTrusted, false); // a regenerated CA is not the trusted one
    assert.equal(plan.willTrust, true);
  });

  it('--no-trust never touches the trust store', () => {
    assert.equal(computeInitPlan(facts(), { noTrust: true }).willTrust, false);

    const trusted = computeInitPlan(facts({ haveCA: true, caTrusted: true }), { noTrust: true });
    assert.equal(trusted.willTrust, false);
    assert.equal(trusted.alreadyTrusted, true); // still true — we just don't act on it
  });

  it('createNetwork tracks only whether the network already exists', () => {
    assert.equal(computeInitPlan(facts({ netExists: true }), {}).createNetwork, false);
    assert.equal(computeInitPlan(facts({ netExists: false }), {}).createNetwork, true);
  });
});
