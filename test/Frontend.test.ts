import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { getAddress } from 'viem';

import { createDarkstopClient } from '../frontend/src/client.js';
import { LOCAL_FHEVM, makeLocalSdk } from '../frontend/src/local-fhevm.js';
import { DarkstopKeeper } from '../keeper/src/keeper.js';
import { relayerDecryptor } from '../keeper/src/relayer.js';
import { setup, px, TOKEN, RATE } from '../test-utils/helpers.js';

void describe('Frontend client (local FHE backend, in-process chain)', () => {
  void it('hard-coded local FHEVM addresses match the stack the Hardhat plugin deploys', async () => {
    // Internal module of the plugin: the same function it uses to place the local stack. Paths are held in
    // variables so the type checker does not try to resolve these untyped/internal modules.
    const pluginDeploy = ['..', 'node_modules/@fhevm/hardhat-plugin-v3/_esm/internal/deploy.js'].join('/');
    const hostTs = ['@fhevm', 'host-contracts-cleartext/ts'].join('/');
    const { precomputeLocalhostAddresses } = (await import(pluginDeploy)) as {
      precomputeLocalhostAddresses: () => { fhevmAddresses: Record<string, string> };
    };
    const host = (await import(hostTs)) as Record<string, unknown>;
    const a = precomputeLocalhostAddresses().fhevmAddresses;
    assert.equal(LOCAL_FHEVM.acl, getAddress(a.aclAddress));
    assert.equal(LOCAL_FHEVM.inputVerifier, getAddress(a.inputVerifierAddress));
    assert.equal(LOCAL_FHEVM.kmsVerifier, getAddress(a.kmsVerifierAddress));
    assert.equal(LOCAL_FHEVM.protocolConfig, getAddress(a.protocolConfigAddress));
    assert.equal(LOCAL_FHEVM.gatewayDecryption, getAddress(host.CLEARTEXT_DECRYPTION_ADDRESS as string));
    assert.equal(LOCAL_FHEVM.gatewayInputVerification, getAddress(host.CLEARTEXT_INPUT_VERIFICATION_ADDRESS as string));
    assert.equal(BigInt(LOCAL_FHEVM.gatewayChainId), host.CLEARTEXT_GATEWAY_CHAIN_ID);
  });

  void it('shield, encrypted place, own-only decrypt, keeper epoch via SDK public decrypt, claim, cancel', async () => {
    const t = await setup({ minBatchOrders: 2, kJitter: 2 }); // k_eff in [2, 3]
    const dep = {
      chainId: 31337,
      darkstop: t.ds.address,
      cBase: t.cBase.address,
      cQuote: t.cQuote.address,
      base: t.base.address,
      quote: t.quote.address,
    };
    const mk = async (w: typeof t.alice) =>
      createDarkstopClient({
        sdk: await makeLocalSdk(t.publicClient, w),
        publicClient: t.publicClient,
        walletClient: w,
        deployment: dep,
      });
    const users = [await mk(t.alice), await mk(t.bob), await mk(t.carol)];
    for (const u of users) {
      await u.faucet(3n * TOKEN * RATE);
      await u.shield(3n * TOKEN * RATE);
      await u.placeOrder(2n * TOKEN, px(580), true);
    }
    const [alice, bob] = users;
    const mine = await alice.myOrders();
    assert.equal(mine.length, 1);
    const d = await alice.decryptOrder(mine[0]);
    assert.deepEqual([d.remaining, d.trigger, d.isStop], [2n * TOKEN, px(580), true]);
    await assert.rejects(bob.decryptOrder(mine[0]));
    assert.equal((await alice.confidentialBalances()).cBase, TOKEN);

    await t.oracle.write.setAnswer([px(570)]);
    await t.router.write.setPrice([px(570)]);
    const keeper = new DarkstopKeeper({
      darkstop: t.ds.address,
      publicClient: t.publicClient,
      walletClient: t.keeper,
      decryptor: relayerDecryptor(await makeLocalSdk(t.publicClient, t.keeper)),
    });
    const rep = await keeper.runEpoch();
    assert.equal(rep.executed, 6n * TOKEN);

    assert.equal(await alice.claimable(), 2n * 570n * TOKEN);
    await alice.claim();
    assert.equal((await alice.confidentialBalances()).cQuote, 2n * 570n * TOKEN);

    const tp = await alice.placeOrder(TOKEN, px(900), false);
    assert.equal((await alice.confidentialBalances()).cBase, 0n);
    await alice.cancel(tp);
    assert.equal((await alice.confidentialBalances()).cBase, TOKEN);
    assert.ok(!(await alice.myOrders()).some((o) => o.id === tp));
  });
});
