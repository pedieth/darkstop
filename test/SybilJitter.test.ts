import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { setup, px, TOKEN } from '../test-utils/helpers.js';

/**
 * Sybil k-defeat and the encrypted threshold jitter (THREAT_MODEL.md, leak 5).
 *
 * Attacker: k-1 eligible decoy orders that always trigger (stop at a sky-high price), plus one victim order whose
 * stop is at $555. The attacker reads only the public epoch reveal `exec`.
 *
 *  - Without jitter, `exec > 0` <=> the victim triggered: a perfect yes/no oracle on one victim, and "no" probes
 *    are free (nothing executes).
 *  - With jitter J, k_eff = k + r (r ~ U[0, J), encrypted, fresh each epoch). With k-1 decoys a triggered victim
 *    only produces `exec > 0` when r == 0 (probability 1/J). A "0" is returned in both worlds, so a single probe
 *    no longer answers the question.
 *
 * `maxSellPerEpoch` is set to 1 base unit so an executed epoch sells a dust amount and every order stays eligible:
 * that lets one deployment sample many independent epochs in the "victim crossed" world.
 */
const K = 3;
const J = 8;
const VICTIM_STOP = px(555);
const CROSSED = 550; // victim's stop-loss triggers (price <= trigger)
const NOT_CROSSED = 560;

async function world(kJitter: number) {
  const t = await setup({ minBatchOrders: K, kJitter, minOrderSize: TOKEN, maxSellPerEpoch: 1n });
  await t.fund(t.alice, 10n * TOKEN);
  await t.place(t.alice, 10n * TOKEN, VICTIM_STOP, true); // victim
  for (const s of [t.eve, t.mallory]) {
    // k-1 = 2 decoys, each >= minOrderSize, always triggered
    await t.fund(s, 2n * TOKEN);
    await t.place(s, 2n * TOKEN, px(100_000), true);
  }
  return t;
}

async function probe(t: Awaited<ReturnType<typeof world>>, price: number, n: number) {
  const out: { exec: bigint; kEff: number }[] = [];
  for (let i = 0; i < n; i++) {
    const r = await t.runEpoch(price);
    out.push({ exec: r.executed, kEff: await t.godRead32(await t.ds.read.epochThreshold()) });
  }
  return out;
}

void describe('Sybil k-1 attack vs encrypted k-jitter', () => {
  void it('baseline (no jitter): k-1 decoys turn the batch reveal into a perfect per-victim oracle', async () => {
    const t = await world(0);
    const yes = await probe(t, CROSSED, 4);
    const no = await probe(t, NOT_CROSSED, 4);
    for (const e of yes) {
      assert.ok(e.exec > 0n, 'victim crossed -> always executes');
      assert.equal(e.kEff, K);
    }
    for (const e of no) assert.equal(e.exec, 0n, 'victim not crossed -> always 0');
    // and the reveal also leaks the victim's size exactly
    assert.equal(yes[0].exec - 4n * TOKEN, 10n * TOKEN);
  });

  void it('with jitter J=8: a triggered victim mostly reads as "no", so one probe is not a yes/no oracle', async () => {
    const N = 32;
    const t = await world(J);
    const crossed = await probe(t, CROSSED, N);
    const t2 = await world(J);
    const notCrossed = await probe(t2, NOT_CROSSED, 16);

    // exact semantics, epoch by epoch: exec > 0 <=> eligible hits (3) >= k + r, i.e. only when r == 0
    for (const e of crossed) {
      assert.ok(e.kEff >= K && e.kEff < K + J, `k_eff ${String(e.kEff)} out of range`);
      assert.equal(e.exec > 0n, e.kEff <= K);
    }
    // decoys alone (2 < k <= k_eff) never execute: "no" is the only answer the uncrossed world ever gives
    for (const e of notCrossed) assert.equal(e.exec, 0n);

    // "0" is observed in BOTH worlds: the crossed world returned "no" for most probes (expected 7/8 of them).
    const falseNo = crossed.filter((e) => e.exec === 0n).length;
    if (process.env.DEBUG_JITTER) {
      console.log('k_eff samples', crossed.map((e) => e.kEff).join(','), 'false-no', falseNo, '/', N);
    }
    assert.ok(falseNo >= N / 2, `expected most crossed probes to read as 0, got ${String(falseNo)}/${String(N)}`);

    // the threshold really is random and fresh per epoch (not a fixed offset an attacker could calibrate once)
    const samples = [...crossed, ...notCrossed].map((e) => e.kEff);
    assert.ok(new Set(samples).size >= 3, `expected varied k_eff, got ${JSON.stringify([...new Set(samples)])}`);
  });

  void it('the jittered threshold is never decryptable: not publicly, not by keeper, owner or users', async () => {
    const t = await world(J);
    await t.runEpoch(NOT_CROSSED);
    const h = await t.ds.read.epochThreshold();
    assert.notEqual(BigInt(h), 0n);
    await assert.rejects(t.fhevm.helpers.decryptPublicUint32({ euint32: h }));
    for (const w of [t.keeper, t.deployer, t.alice, t.mallory]) {
      await assert.rejects(
        t.fhevm.helpers.decryptUint32({ euint32: h, contractAddress: t.ds.address, userAddress: w.account.address }),
      );
    }
  });

  void it('rejects a non-power-of-two or oversized jitter; 0 and 1 both mean off', async () => {
    const t = await setup();
    for (const bad of [3, 6, 12, 2 ** 17]) {
      await assert.rejects(t.ds.write.setParams([{ ...t.params, kJitter: bad }]), /BadParams/);
    }
    for (const ok of [0, 1, 2, 16, 2 ** 16]) await t.ds.write.setParams([{ ...t.params, kJitter: ok }]);
    // k + J must fit in uint32 so the encrypted k_eff = k + r can never wrap
    await assert.rejects(t.ds.write.setParams([{ ...t.params, minBatchOrders: 2 ** 32 - 2, kJitter: 2 }]), /BadParams/);
    await t.ds.write.setParams([{ ...t.params, minBatchOrders: 2 ** 32 - 3, kJitter: 2 }]);
    // kJitter = 1 behaves exactly like no jitter: the threshold is k every epoch
    await t.ds.write.setParams([{ ...t.params, kJitter: 1 }]);
    await t.fund(t.alice, TOKEN);
    await t.place(t.alice, TOKEN, px(500), true);
    await t.runEpoch(600);
    assert.equal(await t.godRead32(await t.ds.read.epochThreshold()), t.params.minBatchOrders);
  });

  void it('honest flow still executes under jitter once the batch clears k + J - 1', async () => {
    const t = await setup({ minBatchOrders: 2, kJitter: 4, minOrderSize: TOKEN }); // k_eff in [2, 5]
    const ws = await t.viem.getWalletClients();
    for (let i = 0; i < 5; i++) {
      await t.fund(ws[2 + i], 2n * TOKEN);
      await t.place(ws[2 + i], 2n * TOKEN, px(580), true);
    }
    const r = await t.runEpoch(570);
    assert.equal(r.executed, 10n * TOKEN, '5 eligible hits >= any k_eff in [2, 5]');
    assert.equal(await t.claimable(ws[2]), 2n * 570n * TOKEN);
  });
});
