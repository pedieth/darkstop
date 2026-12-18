import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { setup, px, TOKEN } from '../test-utils/helpers.js';

const HCU_TX_LIMIT = '0x77e3c293'; // HCUTransactionLimitExceeded()

/**
 * The local stack enforces the same per-transaction HCU (homomorphic complexity unit) limit contract as the
 * host chain. These tests pin the keeper page sizes documented in the README:
 *   processOrders: 16 orders / tx      distribute: 4 orders / tx (worst case: partial fill, 2x mulDiv per order)
 * Measured locally: processOrders fits 22 and hits HCUTransactionLimitExceeded at 24; distribute fits 8 on a
 * full fill but only 4 on a partial fill. (Mock EVM gas is inflated by on-chain cleartext storage; HCU is not.)
 */
void describe('HCU budget (per-tx homomorphic op limit)', () => {
  void it('recommended page sizes fit for a 16-order book with a partial fill', async () => {
    const t = await setup({ maxActiveOrders: 64, maxSellPerEpoch: 3n * TOKEN });
    const ws = await t.viem.getWalletClients();
    const ids: bigint[] = [];
    for (let i = 0; i < 16; i++) {
      const u = ws[2 + (i % 8)];
      await t.fund(u, TOKEN);
      ids.push(await t.place(u, TOKEN, px(700), true));
    }
    await t.ds.write.startEpoch({ account: t.keeper.account });
    await t.ds.write.processOrders([16]);
    const req = await t.ds.read.unwrapRequestId();
    const d = await t.fhevm.helpers.decryptPublicUint64WithSignatures({ euint64: req });
    await t.ds.write.settleEpoch([d.clearValue, d.checkSignaturesArgs.decryptionProof]);
    await assert.rejects(t.ds.write.distribute([16]), (e: Error) => {
      assert.match(e.message, new RegExp(HCU_TX_LIMIT));
      return true;
    });

    // the failed attempt reverted only the distribute tx; resume with the safe page size
    while ((await t.ds.read.phase()) === 3) await t.ds.write.distribute([4]);
    assert.equal(await t.ds.read.phase(), 0);
    const executed = 16n * TOKEN;
    const sold = 3n * TOKEN;
    assert.equal(await t.orderAmount(ids[0], ws[2]), (TOKEN * (executed - sold)) / executed);
  });

  void it('processOrders(24) exceeds the per-tx HCU limit, so the keeper must page', async () => {
    const t = await setup({ maxActiveOrders: 64 });
    const ws = await t.viem.getWalletClients();
    for (let i = 0; i < 24; i++) {
      const u = ws[2 + (i % 8)];
      await t.fund(u, TOKEN);
      await t.place(u, TOKEN, px(700), true);
    }
    await t.ds.write.startEpoch({ account: t.keeper.account });
    await assert.rejects(t.ds.write.processOrders([24], { gas: 16_700_000n }), (e: Error) => {
      assert.match(e.message, new RegExp(HCU_TX_LIMIT));
      return true;
    });
    await t.ds.write.processOrders([16]);
    assert.equal(await t.ds.read.phase(), 1);
    await t.ds.write.processOrders([16]);
    assert.equal(await t.ds.read.phase(), 2);
  });
});
