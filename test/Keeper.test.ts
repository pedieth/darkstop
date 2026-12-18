import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { Hex } from 'viem';

import { darkstopAbi } from '../keeper/src/abi.js';
import { DarkstopKeeper, waitForPublicDecryption, type PublicDecryptor } from '../keeper/src/keeper.js';
import { relayerAuthFromEnv, relayerDecryptor } from '../keeper/src/relayer.js';
import { setup, px, TOKEN } from '../test-utils/helpers.js';

type T = Awaited<ReturnType<typeof setup>>;

/** Local stand-in for the relayer: the mock's public decryption + KMS proof, optionally "not ready" N times. */
function mockDecryptor(t: T, notReadyTimes = 0): PublicDecryptor & { calls: number } {
  const d = {
    calls: 0,
    async decryptUint64(handle: Hex) {
      d.calls++;
      if (d.calls <= notReadyTimes) throw new Error('not ready');
      const r = await t.fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: handle });
      return { value: r.clearValue, proof: r.checkSignaturesArgs.decryptionProof };
    },
  };
  return d;
}

function keeperFor(t: T, decryptor: PublicDecryptor, logs: string[] = []) {
  return new DarkstopKeeper({
    darkstop: t.ds.address,
    publicClient: t.publicClient,
    walletClient: t.keeper,
    decryptor,
    decryptDelayMs: 1,
    sleep: () => Promise.resolve(),
    log: (m) => logs.push(m),
  });
}

void describe('Keeper bot (local mock)', () => {
  void it('hand-written keeper/frontend ABI matches the compiled Darkstop artifact', async () => {
    const t = await setup();
    const compiled = t.ds.abi as readonly { type: string; name?: string; inputs?: { type: string }[] }[];
    for (const item of darkstopAbi) {
      const c = compiled.find((x) => x.type === item.type && x.name === item.name);
      assert.ok(c, `${item.name} missing from artifact`);
      const sig = (i: readonly { type: string }[] | undefined) => (i ?? []).map((x) => x.type).join(',');
      assert.equal(sig(item.inputs), sig(c.inputs), `${item.name} inputs drifted`);
    }
  });

  void it('pages evaluation by 16 and distribution by 4 over a 20-order book, waits for decryption, settles', async () => {
    const t = await setup({ maxActiveOrders: 64, maxSellPerEpoch: 7n * TOKEN, kJitter: 4 });
    const ws = await t.viem.getWalletClients();
    for (let i = 0; i < 20; i++) {
      const u = ws[2 + (i % 8)];
      await t.fund(u, TOKEN);
      await t.place(u, TOKEN, px(580), true);
    }
    await t.oracle.write.setAnswer([px(570)]);
    await t.router.write.setPrice([px(570)]);
    const dec = mockDecryptor(t, 3);
    const logs: string[] = [];
    const k = keeperFor(t, dec, logs);
    assert.equal(await k.canStart(), true);
    const rep = await k.runEpoch();
    assert.equal(rep.started, true);
    assert.equal(rep.processTxs, 2, '20 orders / page 16 -> 2 txs');
    assert.equal(rep.executed, 20n * TOKEN, '20 eligible hits clear any k_eff in [2, 5]');
    assert.equal(rep.distributeTxs, 5, '20 orders / page 4 -> 5 txs');
    assert.equal(rep.finalPhase, 0);
    assert.equal(dec.calls, 4, 'retried 3 times while "not ready"');
    assert.ok(logs.some((l) => l.includes('decryption not ready')));
    // partial fill (cap 7 of 20): each 1-token order keeps 13/20
    const id = await t.ds.read.activeOrderIdAt([0n]);
    assert.equal(await t.orderAmount(id, ws[2]), (TOKEN * 13n) / 20n);
  });

  void it('resumes a half-finished epoch started by someone else and tolerates a third-party settlement', async () => {
    const t = await setup({ maxActiveOrders: 64 });
    for (const u of [t.alice, t.bob, t.carol]) {
      await t.fund(u, 2n * TOKEN);
      await t.place(u, 2n * TOKEN, px(580), true);
    }
    await t.oracle.write.setAnswer([px(570)]);
    await t.ds.write.startEpoch({ account: t.keeper.account });
    await t.ds.write.processOrders([1]); // a stranger did one page
    const k = keeperFor(t, mockDecryptor(t));
    const rep = await k.runEpoch({ start: false });
    assert.equal(rep.started, false);
    assert.equal(rep.processTxs, 1);
    assert.equal(rep.executed, 6n * TOKEN);
    assert.equal(rep.finalPhase, 0);

    // third party settles between the keeper's decryption and its settle tx
    await t.ds.write.startEpoch({ account: t.keeper.account });
    await t.ds.write.processOrders([16]);
    const inner = mockDecryptor(t);
    const racing: PublicDecryptor = {
      async decryptUint64(h) {
        const r = await inner.decryptUint64(h);
        await t.ds.write.settleEpoch([r.value, r.proof], { account: t.mallory.account });
        return r;
      },
    };
    const logs: string[] = [];
    const rep2 = await keeperFor(t, racing, logs).runEpoch({ start: false });
    assert.equal(rep2.finalPhase, 0);
    assert.ok(logs.some((l) => l.includes('already settled')));
  });

  void it('does not start when paused, empty, too early, or not the keeper; gives up on a dead relayer', async () => {
    const t = await setup({ minEpochInterval: 3600 });
    const k = keeperFor(t, mockDecryptor(t));
    assert.equal(await k.canStart(), false, 'no orders');
    await t.fund(t.alice, TOKEN);
    await t.place(t.alice, TOKEN, px(500), true);
    assert.equal(await k.canStart(), true);
    const notKeeper = new DarkstopKeeper({
      darkstop: t.ds.address,
      publicClient: t.publicClient,
      walletClient: t.bob,
      decryptor: mockDecryptor(t),
    });
    assert.equal(await notKeeper.canStart(), false);
    await k.runEpoch();
    assert.equal(await k.canStart(), false, 'minEpochInterval not elapsed');
    await t.testClient.increaseTime({ seconds: 3601 });
    await t.testClient.mine({ blocks: 1 });
    await t.oracle.write.setAnswer([px(600)]); // keep the oracle fresh after the time jump
    assert.equal(await k.canStart(), true);
    await t.ds.write.pause();
    assert.equal(await k.canStart(), false, 'paused');
    await t.ds.write.unpause();

    const dead: PublicDecryptor = {
      decryptUint64: () => Promise.reject(new Error('relayer down')),
    };
    await assert.rejects(
      waitForPublicDecryption(dead, '0x01', { retries: 2, delayMs: 1, sleep: () => Promise.resolve() }),
      /failed after 3 attempts/,
    );
  });

  void it('relayer adapter maps sdk.decryption.decryptPublicValues; API key only from env', async () => {
    const h = ('0x' + 'ab'.repeat(32)) as Hex;
    const d = relayerDecryptor({
      decryption: {
        decryptPublicValues: (values) =>
          Promise.resolve({ clearValues: { [values[0].toUpperCase()]: 42n }, decryptionProof: '0xdead' }),
      },
    });
    assert.deepEqual(await d.decryptUint64(h), { value: 42n, proof: '0xdead' });
    const bad = relayerDecryptor({
      decryption: { decryptPublicValues: () => Promise.resolve({ clearValues: {}, decryptionProof: '0x' }) },
    });
    await assert.rejects(bad.decryptUint64(h), /no uint value/);
    assert.equal(relayerAuthFromEnv({}), undefined);
    assert.equal(relayerAuthFromEnv({ ZAMA_RELAYER_API_KEY: '' }), undefined);
    assert.deepEqual(relayerAuthFromEnv({ ZAMA_RELAYER_API_KEY: 'k' }), { __type: 'ApiKeyHeader', value: 'k' });
  });
});
