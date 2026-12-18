import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { network } from 'hardhat';

/**
 * Why Darkstop never decrypts per-order results: with a public per-order "hit?" bit, an attacker who can
 * pick (or push) the evaluated price recovers an encrypted stop exactly in ~log2(range) probes.
 */
void describe('Anti-pattern: per-order trigger reveal', () => {
  void it('binary search recovers a "confidential" stop price exactly', async () => {
    const { viem, fhevm } = await network.create();
    const [victim] = await viem.getWalletClients();
    const naive = await viem.deployContract('NaiveRevealingStop');
    const secretStop = 543_21_000_000n; // $543.21, 8 decimals
    const enc = await fhevm.helpers.encryptUint64({
      value: secretStop,
      contractAddress: naive.address,
      userAddress: victim.account.address,
    });
    await naive.write.setTrigger([enc.externalEuint64, enc.inputProof]);

    let lo = 0n;
    let hi = 10_000n * 10n ** 8n;
    let probes = 0;
    while (lo < hi) {
      const mid = (lo + hi + 1n) / 2n;
      await naive.write.check([mid]);
      const hit = await fhevm.helpers.decryptPublicBool({ ebool: await naive.read.lastHit() });
      probes++;
      if (hit)
        lo = mid; // trigger >= mid
      else hi = mid - 1n;
    }
    assert.equal(lo, secretStop);
    assert.ok(probes <= 40, `recovered in ${String(probes)} probes`);
  });
});
