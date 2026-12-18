import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { setup, px, TOKEN, RATE, MAX_U64 } from '../test-utils/helpers.js';

async function rejectsWith(p: Promise<unknown>, name: string) {
  await assert.rejects(p, (e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    const s = msg + JSON.stringify(e, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
    assert.ok(s.includes(name), `expected revert ${name}, got: ${msg.slice(0, 300)}`);
    return true;
  });
}

void describe('Darkstop: happy path', () => {
  void it('stop-losses rest while price is above, then fill together as one batch with pro-rata proceeds', async () => {
    const t = await setup();
    await t.fund(t.alice, 10n * TOKEN);
    await t.fund(t.bob, 20n * TOKEN);
    const a = await t.place(t.alice, 10n * TOKEN, px(550), true);
    const b = await t.place(t.bob, 20n * TOKEN, px(580), true);

    // the deposit really moved: users' cBase balances are now 0, Darkstop holds 30
    assert.equal(await t.cBaseBalance(t.alice.account.address, t.alice), 0n);
    assert.equal(await t.orderAmount(a, t.alice), 10n * TOKEN);

    const r0 = await t.runEpoch(600);
    assert.equal(r0.executed, 0n, 'nothing triggered at 600');
    assert.equal(await t.orderAmount(b, t.bob), 20n * TOKEN);

    // 570: only bob triggers -> 1 < k=2 -> rolls over, nothing moves
    const r1 = await t.runEpoch(570);
    assert.equal(r1.executed, 0n);
    assert.equal(await t.orderAmount(b, t.bob), 20n * TOKEN);

    // 540: both trigger -> single swap of the 30-token aggregate
    const r2 = await t.runEpoch(540);
    assert.equal(r2.executed, 30n * TOKEN);
    assert.equal(await t.orderAmount(a, t.alice), 0n);
    assert.equal(await t.orderAmount(b, t.bob), 0n);
    assert.equal(await t.claimable(t.alice), 10n * 540n * TOKEN);
    assert.equal(await t.claimable(t.bob), 20n * 540n * TOKEN);

    // public order status does NOT change on fill (no per-order leak)
    assert.equal((await t.ds.read.getOrder([a]))[1], true);

    // claim moves confidential USDT to the user
    await t.ds.write.claim({ account: t.alice.account });
    assert.equal(await t.cQuoteBalance(t.alice), 5400n * TOKEN);
    assert.equal(await t.claimable(t.alice), 0n);

    // the DEX received exactly 30 WBNB
    assert.equal(await t.base.read.balanceOf([t.router.address]), 30n * TOKEN * RATE);
  });

  void it('encrypted order kind: stop-loss and take-profit share one book, observers cannot tell them apart', async () => {
    const t = await setup();
    for (const u of [t.carol, t.dave, t.eve]) await t.fund(u, 10n * TOKEN);
    const c = await t.place(t.carol, 10n * TOKEN, px(700), false); // TP 700
    const d = await t.place(t.dave, 10n * TOKEN, px(500), true); // SL 500
    const e = await t.place(t.eve, 10n * TOKEN, px(650), false); // TP 650

    assert.equal((await t.runEpoch(660)).executed, 0n, 'only eve hits -> below k');
    const r = await t.runEpoch(720);
    assert.equal(r.executed, 20n * TOKEN, 'carol + eve take profit');
    assert.equal(await t.orderAmount(c, t.carol), 0n);
    assert.equal(await t.orderAmount(e, t.eve), 0n);
    assert.equal(await t.orderAmount(d, t.dave), 10n * TOKEN, 'stop untouched');
    assert.equal(await t.claimable(t.carol), 7200n * TOKEN);
    assert.equal(await t.claimable(t.dave), 0n);
  });
});

void describe('Darkstop: binary-search leak prevention', () => {
  /**
   * An attacker who could choose the evaluation price (worst case: manipulable price source) probes a lone
   * victim order at many prices. The public transcript (revealed values, events with handles masked, gas)
   * must be byte-identical whether or not the victim's stop is crossed during the probes.
   */
  async function transcript(victimTrigger: bigint) {
    const t = await setup({ minBatchOrders: 2 });
    await t.fund(t.alice, 10n * TOKEN);
    const id = await t.place(t.alice, 10n * TOKEN, victimTrigger, true);
    const probes = [590, 570, 550, 530, 510, 560, 545];
    const out: unknown[] = [];
    for (const p of probes) {
      const r = await t.runEpoch(p);
      out.push({
        price: p,
        revealed: r.executed.toString(),
        txs: r.receipts.map((rc) => ({
          status: rc.status,
          // Gas is deliberately NOT compared: the local mock stores every plaintext on-chain (CleartextDB), so
          // zero vs non-zero results cost different SSTORE gas. The production host executor only emits
          // events. What we pin instead is the exact sequence of every log (incl. one FHEVMExecutor event per
          // FHE op), i.e. a value-independent control flow and op sequence.
          logSigs: rc.logs.map((l) => [l.address, l.topics[0] ?? 'none', String(l.topics.length)].join(':')),
          events: t.events(rc).map((ev) => ({
            name: ev.eventName,
            args: JSON.parse(
              JSON.stringify(ev.args, (_k, v: unknown) =>
                typeof v === 'bigint'
                  ? v.toString()
                  : typeof v === 'string' && /^0x[0-9a-f]{64}$/i.test(v)
                    ? '<handle>'
                    : v,
              ),
            ) as unknown,
          })),
        })),
      });
    }
    return { t, id, out };
  }

  void it('lone triggered order leaks nothing: transcripts identical for a crossed vs never-crossed stop', async () => {
    const crossed = await transcript(px(555)); // crossed at 550, 530, 510, 545
    const never = await transcript(px(100)); // never crossed
    assert.deepEqual(crossed.out, never.out);
    // sanity: the transcript really includes the coprocessor op stream, not just Darkstop's own events
    const opLogs = (crossed.out[0] as { txs: { logSigs: string[] }[] }).txs[1].logSigs.length;
    assert.ok(opLogs > 10, `expected FHE op events in processOrders, got ${String(opLogs)}`);
    for (const e of crossed.out as { revealed: string }[]) assert.equal(e.revealed, '0');

    // The victim's order really was live: once a second order joins, the crossed one executes, the other doesn't.
    for (const s of [crossed, never]) {
      await s.t.fund(s.t.bob, 5n * TOKEN);
      await s.t.place(s.t.bob, 5n * TOKEN, px(600), true);
    }
    assert.equal((await crossed.t.runEpoch(505)).executed, 15n * TOKEN);
    assert.equal((await never.t.runEpoch(505)).executed, 0n);
  });

  void it('per-order ciphertexts are never publicly decryptable and strangers cannot user-decrypt them', async () => {
    const t = await setup();
    await t.fund(t.alice, 10n * TOKEN);
    const id = await t.place(t.alice, 10n * TOKEN, px(550), true);
    await t.runEpoch(540);
    const [, , amount, trigger] = await t.ds.read.getOrder([id]);
    await assert.rejects(t.fhevm.helpers.decryptPublicUint64({ euint64: amount }));
    await assert.rejects(t.fhevm.helpers.decryptPublicUint64({ euint64: trigger }));
    await assert.rejects(t.decrypt(trigger, t.ds.address, t.mallory));
    await assert.rejects(t.decrypt(amount, t.ds.address, t.keeper), 'keeper has no decryption rights');
    assert.equal(await t.decrypt(trigger, t.ds.address, t.alice), px(550));
  });
});

void describe('Darkstop: k-anonymity and sybil dust', () => {
  void it('a lone trigger rolls over across epochs untouched, then executes when a second order triggers', async () => {
    const t = await setup({ minBatchOrders: 2 });
    await t.fund(t.alice, 10n * TOKEN);
    const a = await t.place(t.alice, 10n * TOKEN, px(580), true);
    for (const p of [570, 560, 550]) {
      assert.equal((await t.runEpoch(p)).executed, 0n);
      assert.equal(await t.orderAmount(a, t.alice), 10n * TOKEN);
    }
    assert.equal(await t.base.read.balanceOf([t.router.address]), 0n, 'no swap happened');
    await t.fund(t.bob, 3n * TOKEN);
    await t.place(t.bob, 3n * TOKEN, px(560), true);
    assert.equal((await t.runEpoch(550)).executed, 13n * TOKEN);
  });

  void it('zero-size and sub-minimum orders cannot be used to fake the k threshold', async () => {
    const t = await setup({ minBatchOrders: 2, minOrderSize: TOKEN });
    await t.fund(t.alice, 10n * TOKEN);
    await t.place(t.alice, 10n * TOKEN, px(580), true);
    // mallory: order for 100 tokens with only 1 token funded -> ERC-7984 moves an encrypted 0
    await t.fund(t.mallory, 1n * TOKEN);
    const m = await t.place(t.mallory, 100n * TOKEN, px(10_000), true);
    assert.equal(await t.orderAmount(m, t.mallory), 0n);
    // eve: real but dust (0.5 token < minOrderSize)
    await t.fund(t.eve, TOKEN / 2n);
    await t.place(t.eve, TOKEN / 2n, px(10_000), true);
    assert.equal((await t.runEpoch(570)).executed, 0n, 'alice + 2 non-counting orders < k');
  });
});

void describe('Darkstop: pro-rata math and partial fills', () => {
  void it('caps per-epoch sell size; unsold part stays open and fills next epoch', async () => {
    const t = await setup({ maxSellPerEpoch: 15n * TOKEN });
    await t.fund(t.alice, 10n * TOKEN);
    await t.fund(t.bob, 20n * TOKEN);
    const a = await t.place(t.alice, 10n * TOKEN, px(580), true);
    const b = await t.place(t.bob, 20n * TOKEN, px(590), true);
    const r = await t.runEpoch(570);
    assert.equal(r.executed, 30n * TOKEN);
    assert.equal(await t.orderAmount(a, t.alice), 5n * TOKEN);
    assert.equal(await t.orderAmount(b, t.bob), 10n * TOKEN);
    assert.equal(await t.claimable(t.alice), 2850n * TOKEN);
    assert.equal(await t.claimable(t.bob), 5700n * TOKEN);

    // cancel after partial fill returns exactly the remainder
    // (second epoch first to show the remainder keeps executing)
    const r2 = await t.runEpoch(570);
    assert.equal(r2.executed, 15n * TOKEN);
    assert.equal(await t.orderAmount(a, t.alice), 0n);
    assert.equal(await t.claimable(t.alice), 5700n * TOKEN);
  });

  void it('rounding never makes the pool insolvent (odd sizes, odd cap)', async () => {
    const t = await setup({ minBatchOrders: 3, maxSellPerEpoch: 4_444_449n });
    const sizes = [1_000_001n, 2_000_003n, 3_333_337n];
    const users = [t.alice, t.bob, t.carol];
    const ids: bigint[] = [];
    for (let i = 0; i < 3; i++) {
      await t.fund(users[i], sizes[i]);
      ids.push(await t.place(users[i], sizes[i], px(100), false)); // TP at 100: always hit at 600
    }
    const r = await t.runEpoch(600);
    const executed = sizes.reduce((x, y) => x + y);
    assert.equal(r.executed, executed);
    const sold = 4_444_449n;
    const unsold = executed - sold;
    const proceeds = sold * 600n;
    let sumRemaining = 0n;
    let sumClaim = 0n;
    for (let i = 0; i < 3; i++) {
      const rem = await t.orderAmount(ids[i], users[i]);
      const cl = await t.claimable(users[i]);
      assert.equal(rem, (sizes[i] * unsold) / executed);
      assert.equal(cl, (sizes[i] * proceeds) / executed);
      sumRemaining += rem;
      sumClaim += cl;
    }
    const poolBase = await t.godRead(await t.cBase.read.confidentialBalanceOf([t.ds.address]));
    const poolQuote = await t.godRead(await t.cQuote.read.confidentialBalanceOf([t.ds.address]));
    assert.ok(poolBase >= sumRemaining, 'cBase solvent');
    assert.ok(poolQuote >= sumClaim, 'cQuote solvent');
    assert.ok(poolBase - sumRemaining < 3n && poolQuote - sumClaim < 3n, 'dust bounded by #orders');
  });
});

void describe('Darkstop: overflow edges', () => {
  const BIG = 2n ** 63n - 1n;

  void it('aggregate at the uint64 supply ceiling: proceeds that cannot be re-wrapped roll back safely', async () => {
    const t = await setup({ minBatchOrders: 2, minOrderSize: 1n });
    await t.fund(t.alice, BIG);
    await t.fund(t.bob, BIG);
    const a = await t.place(t.alice, BIG, px(1), false);
    const b = await t.place(t.bob, BIG, px(1), false);
    const r = await t.runEpoch(600);
    assert.equal(r.executed, 2n * BIG); // 2^64 - 2: fits, wrapper caps supply at 2^64 - 1
    const exec = r.receipts.flatMap((x) => t.events(x)).find((e) => e.eventName === 'EpochExecuted');
    assert.ok(exec);
    assert.equal((exec.args as { swapOk: boolean }).swapOk, false, 'proceeds > uint64 -> swap refused atomically');
    assert.equal(await t.orderAmount(a, t.alice), BIG, '128-bit mulDiv: p * exec / exec == p');
    assert.equal(await t.orderAmount(b, t.bob), BIG);
    assert.equal(await t.base.read.balanceOf([t.router.address]), 0n);
  });

  void it('huge orders with a partial-fill cap: mulDiv stays exact at 2^63 scale', async () => {
    const t = await setup({ minBatchOrders: 2, minOrderSize: 1n, maxSellPerEpoch: 1000n * TOKEN });
    await t.fund(t.alice, BIG);
    await t.fund(t.bob, 12_345n);
    const a = await t.place(t.alice, BIG, px(1), false);
    const b = await t.place(t.bob, 12_345n, px(1), false);
    const r = await t.runEpoch(600);
    const executed = BIG + 12_345n;
    assert.equal(r.executed, executed);
    const sold = 1000n * TOKEN;
    const proceeds = sold * 600n;
    assert.equal(await t.orderAmount(a, t.alice), (BIG * (executed - sold)) / executed);
    assert.equal(await t.orderAmount(b, t.bob), (12_345n * (executed - sold)) / executed);
    assert.equal(await t.claimable(t.alice), (BIG * proceeds) / executed);
    assert.equal(await t.claimable(t.bob), (12_345n * proceeds) / executed);
    assert.ok(executed <= MAX_U64);
  });
});

void describe('Darkstop: cancel', () => {
  void it('returns the encrypted remainder and removes the order; only owner, only between epochs', async () => {
    const t = await setup();
    await t.fund(t.alice, 10n * TOKEN);
    await t.fund(t.bob, 4n * TOKEN);
    const a = await t.place(t.alice, 10n * TOKEN, px(500), true);
    const b = await t.place(t.bob, 4n * TOKEN, px(500), true);

    await rejectsWith(t.ds.write.cancelOrder([a], { account: t.bob.account }), 'NotOrderOwner');

    // during an epoch, cancel is blocked (it would break the in-flight aggregate)
    await t.ds.write.startEpoch({ account: t.keeper.account });
    await rejectsWith(t.ds.write.cancelOrder([a], { account: t.alice.account }), 'WrongPhase');
    await t.ds.write.processOrders([10]);
    const req = await t.ds.read.unwrapRequestId();
    const d = await t.fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: req });
    await t.ds.write.settleEpoch([d.clearValue, d.checkSignaturesArgs.decryptionProof]);

    await t.ds.write.cancelOrder([a], { account: t.alice.account });
    assert.equal(await t.cBaseBalance(t.alice.account.address, t.alice), 10n * TOKEN);
    assert.equal((await t.ds.read.getOrder([a]))[1], false);
    assert.equal(await t.ds.read.activeOrderCount(), 1n);
    assert.equal(await t.ds.read.activeOrderIdAt([0n]), b, 'swap-and-pop keeps index consistent');
    await rejectsWith(t.ds.write.cancelOrder([a], { account: t.alice.account }), 'OrderNotActive');

    // remaining book still works
    await t.ds.write.cancelOrder([b], { account: t.bob.account });
    assert.equal(await t.cBaseBalance(t.bob.account.address, t.bob), 4n * TOKEN);
    assert.equal(await t.ds.read.activeOrderCount(), 0n);
  });

  void it('cancel after a partial fill returns exactly the unfilled remainder', async () => {
    const t = await setup({ maxSellPerEpoch: 15n * TOKEN });
    await t.fund(t.alice, 10n * TOKEN);
    await t.fund(t.bob, 20n * TOKEN);
    const a = await t.place(t.alice, 10n * TOKEN, px(580), true);
    await t.place(t.bob, 20n * TOKEN, px(590), true);
    await t.runEpoch(570);
    await t.ds.write.cancelOrder([a], { account: t.alice.account });
    assert.equal(await t.cBaseBalance(t.alice.account.address, t.alice), 5n * TOKEN);
    await t.ds.write.claim({ account: t.alice.account });
    assert.equal(await t.cQuoteBalance(t.alice), 2850n * TOKEN);
  });
});

void describe('Darkstop: settlement safety', () => {
  async function toReveal(t: Awaited<ReturnType<typeof setup>>) {
    await t.ds.write.startEpoch({ account: t.keeper.account });
    await t.ds.write.processOrders([100]);
    const req = await t.ds.read.unwrapRequestId();
    return { req, ...(await t.fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: req })) };
  }

  void it('rejects a forged cleartext, a replayed proof, and a second settlement', async () => {
    const t = await setup();
    await t.fund(t.alice, 10n * TOKEN);
    await t.fund(t.bob, 10n * TOKEN);
    await t.place(t.alice, 10n * TOKEN, px(700), true);
    await t.place(t.bob, 10n * TOKEN, px(700), true);
    const first = await toReveal(t);
    assert.equal(first.clearValue, 20n * TOKEN);
    await rejectsWith(
      t.ds.write.settleEpoch([first.clearValue - 1n, first.checkSignaturesArgs.decryptionProof]),
      'InvalidKMSSignatures',
    );
    await rejectsWith(t.ds.write.settleEpoch([0n, first.checkSignaturesArgs.decryptionProof]), 'InvalidKMSSignatures');
    await t.ds.write.settleEpoch([first.clearValue, first.checkSignaturesArgs.decryptionProof]);
    await rejectsWith(
      t.ds.write.settleEpoch([first.clearValue, first.checkSignaturesArgs.decryptionProof]),
      'WrongPhase',
    );
    while ((await t.ds.read.phase()) === 3) await t.ds.write.distribute([100]);

    // next epoch: the old proof is bound to the old handle
    await t.fund(t.carol, 10n * TOKEN);
    await t.place(t.carol, 10n * TOKEN, px(100), true);
    const second = await toReveal(t);
    assert.equal(second.clearValue, 0n);
    await rejectsWith(
      t.ds.write.settleEpoch([first.clearValue, first.checkSignaturesArgs.decryptionProof]),
      'InvalidKMSSignatures',
    );
  });

  void it('survives a griefer finalizing the unwrap request directly on the wrapper', async () => {
    const t = await setup();
    await t.fund(t.alice, 10n * TOKEN);
    await t.fund(t.bob, 10n * TOKEN);
    const a = await t.place(t.alice, 10n * TOKEN, px(700), true);
    await t.place(t.bob, 10n * TOKEN, px(700), true);
    const r = await toReveal(t);
    await t.cBase.write.finalizeUnwrap([r.req, r.clearValue, r.checkSignaturesArgs.decryptionProof], {
      account: t.mallory.account,
    });
    await t.ds.write.settleEpoch([r.clearValue, r.checkSignaturesArgs.decryptionProof]);
    while ((await t.ds.read.phase()) === 3) await t.ds.write.distribute([100]);
    assert.equal(await t.claimable(t.alice), 6000n * TOKEN);
    assert.equal(await t.orderAmount(a, t.alice), 0n);
  });

  void it('broken router or excess slippage: swap rolls back, every order keeps its full size', async () => {
    const t = await setup();
    await t.fund(t.alice, 10n * TOKEN);
    await t.fund(t.bob, 10n * TOKEN);
    const a = await t.place(t.alice, 10n * TOKEN, px(700), true);
    const b = await t.place(t.bob, 10n * TOKEN, px(700), true);

    await t.router.write.setBroken([true]);
    const r1 = await t.runEpoch(600);
    assert.equal(r1.executed, 20n * TOKEN);
    assert.equal(await t.orderAmount(a, t.alice), 10n * TOKEN);
    await t.router.write.setBroken([false]);

    // DEX 5% below oracle, max slippage 1%
    const r2 = await t.runEpoch(600, { dexPrice: px(570) });
    assert.equal(r2.executed, 20n * TOKEN);
    assert.equal(await t.orderAmount(b, t.bob), 10n * TOKEN);
    assert.equal(await t.claimable(t.bob), 0n);
    assert.equal(await t.base.read.balanceOf([t.router.address]), 0n);
    assert.equal(await t.base.read.allowance([t.ds.address, t.router.address]), 0n, 'no dangling approval');

    // healthy DEX within 1% -> executes
    const r3 = await t.runEpoch(600, { dexPrice: px(595) });
    assert.equal(r3.executed, 20n * TOKEN);
    assert.equal(await t.claimable(t.bob), 5950n * TOKEN);
  });

  void it('zero aggregate: nothing triggered -> no swap, no token movement, back to idle', async () => {
    const t = await setup();
    await t.fund(t.alice, 10n * TOKEN);
    await t.place(t.alice, 10n * TOKEN, px(100), true);
    const r = await t.runEpoch(600);
    assert.equal(r.executed, 0n);
    assert.equal(await t.ds.read.phase(), 0);
    assert.equal(await t.base.read.balanceOf([t.ds.address]), 0n);
    assert.equal(await t.godRead(await t.cBase.read.confidentialBalanceOf([t.ds.address])), 10n * TOKEN);
  });

  void it('pages large books and ignores orders placed mid-epoch', async () => {
    const t = await setup({ minBatchOrders: 2 });
    const users = [t.alice, t.bob, t.carol, t.dave, t.eve];
    const ids = [];
    for (const u of users) {
      await t.fund(u, 2n * TOKEN);
      ids.push(await t.place(u, 2n * TOKEN, px(700), true));
    }
    await t.oracle.write.setAnswer([px(600)]);
    await t.ds.write.startEpoch({ account: t.keeper.account });
    await t.ds.write.processOrders([2]);
    // late order during accumulation
    await t.fund(t.mallory, 3n * TOKEN);
    const late = await t.place(t.mallory, 3n * TOKEN, px(700), true);
    await t.ds.write.processOrders([2]);
    assert.equal(await t.ds.read.phase(), 1);
    await t.ds.write.processOrders([2]);
    assert.equal(await t.ds.read.phase(), 2);
    const req = await t.ds.read.unwrapRequestId();
    const d = await t.fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: req });
    assert.equal(d.clearValue, 10n * TOKEN, 'late order excluded');
    await t.ds.write.settleEpoch([d.clearValue, d.checkSignaturesArgs.decryptionProof]);
    await t.ds.write.distribute([3]);
    await t.ds.write.distribute([3]);
    assert.equal(await t.ds.read.phase(), 0);
    for (const u of users) assert.equal(await t.claimable(u), 1200n * TOKEN);
    assert.equal(await t.orderAmount(late, t.mallory), 3n * TOKEN);
  });
});

void describe('Darkstop: access control and guards', () => {
  void it('enforces keeper, owner, phase, self-call, oracle freshness, pacing, pause and capacity', async () => {
    const t = await setup({ minEpochInterval: 600, maxActiveOrders: 2 });
    await t.fund(t.alice, 10n * TOKEN);
    await rejectsWith(t.ds.write.startEpoch({ account: t.keeper.account }), 'NoOrders');
    const a = await t.place(t.alice, 5n * TOKEN, px(500), true);
    await t.place(t.alice, 1n * TOKEN, px(500), true);
    await rejectsWith(t.place(t.alice, 1n * TOKEN, px(500), true), 'TooManyOrders');

    await rejectsWith(t.ds.write.startEpoch({ account: t.alice.account }), 'NotKeeper');
    await rejectsWith(t.ds.write.setParams([t.params], { account: t.alice.account }), 'OwnableUnauthorizedAccount');
    await rejectsWith(
      t.ds.write.setKeeper([t.alice.account.address], { account: t.alice.account }),
      'OwnableUnauthorizedAccount',
    );
    await rejectsWith(t.ds.write.executeSwap([1n, 0n], { account: t.alice.account }), 'OnlySelf');
    await rejectsWith(t.ds.write.setKeeper(['0x0000000000000000000000000000000000000000']), 'ZeroAddress');
    assert.equal(await t.ds.read.priceDecimals(), 8);
    await rejectsWith(t.ds.write.setParams([{ ...t.params, minBatchOrders: 0 }]), 'BadParams');
    await rejectsWith(t.ds.write.processOrders([1]), 'WrongPhase');
    await rejectsWith(t.ds.write.distribute([1]), 'WrongPhase');
    await rejectsWith(t.ds.write.claim({ account: t.alice.account }), 'NothingToClaim');

    // stale oracle
    await t.testClient.increaseTime({ seconds: 7200 });
    await t.testClient.mine({ blocks: 1 });
    await rejectsWith(t.ds.write.startEpoch({ account: t.keeper.account }), 'StaleOracle');
    await t.oracle.write.setAnswer([0n]);
    await rejectsWith(t.ds.write.startEpoch({ account: t.keeper.account }), 'BadOraclePrice');
    await t.oracle.write.setAnswer([px(600)]);

    await t.ds.write.startEpoch({ account: t.keeper.account });
    await rejectsWith(t.ds.write.setParams([t.params]), 'WrongPhase');
    await t.ds.write.processOrders([10]);
    const req = await t.ds.read.unwrapRequestId();
    const d = await t.fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: req });
    await t.ds.write.settleEpoch([d.clearValue, d.checkSignaturesArgs.decryptionProof]);
    await rejectsWith(t.ds.write.startEpoch({ account: t.keeper.account }), 'TooEarly');

    // pause: blocks new orders and epochs, never exits
    await t.ds.write.pause();
    await rejectsWith(t.ds.write.startEpoch({ account: t.keeper.account }), 'EnforcedPause');
    await t.ds.write.cancelOrder([a], { account: t.alice.account });
    await rejectsWith(t.place(t.alice, 1n * TOKEN, px(500), true), 'EnforcedPause');
    await t.ds.write.unpause();
    await t.place(t.alice, 1n * TOKEN, px(500), true);

    // users cannot read each other's balances / proceeds
    const [, , amt] = await t.ds.read.getOrder([a + 1n]);
    await assert.rejects(t.decrypt(amt, t.ds.address, t.bob));
  });
});
