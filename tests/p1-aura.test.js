import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AURA_LEGEND, resolveWorkstationAura } from '../shared/auraMap.js';
import { createAppServer } from '../server/app.js';
import { TeamSpaceStore } from '../server/store.js';

let activeServer = null;

afterEach(async () => {
  if (activeServer) {
    await new Promise((resolve) => activeServer.close(resolve));
    activeServer = null;
  }
});

describe('P1-2: Workstation Quick-Read Ambient Aura', () => {
  it('maps real businessStatus + freshnessTier deterministically with zero animation on stale/paused', () => {
    const workingFresh = resolveWorkstationAura({
      businessStatus: 'WORKING',
      freshnessTier: 'FRESH',
      isStale: false,
    });
    assert.equal(workingFresh.key, 'ACTIVE_EMERALD');
    assert.equal(workingFresh.pulseMode, 'breathe');
    assert.equal(workingFresh.animationAllowed, true);
    assert.equal(workingFresh.isAlert, false);

    // WORKING but STALE_L1 -> aura extinguished, zero fake activity
    const workingStaleL1 = resolveWorkstationAura({
      businessStatus: 'WORKING',
      freshnessTier: 'STALE_L1',
      isStale: true,
    });
    assert.equal(workingStaleL1.key, 'STALE_DIM');
    assert.equal(workingStaleL1.pulseMode, 'none');
    assert.equal(workingStaleL1.animationAllowed, false);

    // STALE_L2 escalates to crimson alert with zero fake working animation
    const workingStaleL2 = resolveWorkstationAura({
      businessStatus: 'WORKING',
      freshnessTier: 'STALE_L2',
      isStale: true,
    });
    assert.equal(workingStaleL2.key, 'CRITICAL_RED');
    assert.equal(workingStaleL2.isAlert, true);
    assert.equal(workingStaleL2.animationAllowed, false);

    // PAUSED_BUDGET -> crimson alert, zero animation
    const pausedBudget = resolveWorkstationAura({
      businessStatus: 'PAUSED_BUDGET',
      freshnessTier: 'FRESH',
      isStale: false,
    });
    assert.equal(pausedBudget.key, 'CRITICAL_RED');
    assert.equal(pausedBudget.animationAllowed, false);

    // WAITING_APPROVAL -> amber beacon when fresh, static when stale
    const waitFresh = resolveWorkstationAura({
      businessStatus: 'WAITING_APPROVAL',
      freshnessTier: 'FRESH',
      isStale: false,
    });
    assert.equal(waitFresh.key, 'ATTENTION_AMBER');
    assert.equal(waitFresh.pulseMode, 'beacon');
    assert.equal(waitFresh.isAlert, true);

    const waitStale = resolveWorkstationAura({
      businessStatus: 'WAITING_APPROVAL',
      freshnessTier: 'STALE_L1',
      isStale: true,
    });
    assert.equal(waitStale.key, 'ATTENTION_AMBER');
    assert.equal(waitStale.pulseMode, 'static');
    assert.equal(waitStale.animationAllowed, false);

    assert.equal(AURA_LEGEND.length, 6);
  });

  it('serves /shared/auraMap.js over HTTP for browser ESM import', async () => {
    const store = new TeamSpaceStore({ nowFn: () => 1_766_160_000_000 });
    const { server } = createAppServer({ store });
    activeServer = server;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const res = await fetch(`http://127.0.0.1:${port}/shared/auraMap.js`);
    assert.equal(res.status, 200);
    const js = await res.text();
    assert.match(js, /resolveWorkstationAura/);
  });
});
