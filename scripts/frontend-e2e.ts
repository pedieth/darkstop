/**
 * Headless end-to-end check of the frontend client + keeper bot against a LOCAL Hardhat node (cleartext FHEVM).
 * Nothing here touches a public network or uses a secret: accounts are Hardhat's public dev mnemonic.
 *
 *   npm run chain                      # terminal 1
 *   npm run deploy:localhost           # terminal 2
 *   npm run e2e:local
 */
import assert from 'node:assert/strict';

import { createPublicClient, createWalletClient, http, parseAbi } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { hardhat } from 'viem/chains';

import { createDarkstopClient } from '../frontend/src/client.js';
import { makeSdk } from '../frontend/src/sdk.js';
import { DarkstopKeeper } from '../keeper/src/keeper.js';
import { relayerDecryptor } from '../keeper/src/relayer.js';
import { exportLocalDeployment } from './local-deployment.js';

const DEV_MNEMONIC = 'test test test test test test test test test test test junk'; // Hardhat's public dev mnemonic
const TOKEN = 1_000_000n;
const RATE = 10n ** 12n;
const px = (usd: bigint) => usd * 10n ** 8n;

const transport = http('http://127.0.0.1:8545');
const publicClient = createPublicClient({ chain: hardhat, transport });
const wallet = (i: number) =>
  createWalletClient({ chain: hardhat, transport, account: mnemonicToAccount(DEV_MNEMONIC, { addressIndex: i }) });

const dep = exportLocalDeployment();
console.log('deployment', dep);

const users = [];
for (let i = 2; i < 8; i++) {
  const w = wallet(i);
  const sdk = await makeSdk(publicClient, w, 31337);
  users.push(createDarkstopClient({ sdk: sdk, publicClient: publicClient, walletClient: w, deployment: dep }));
}
const [alice, bob] = users;

// 1. faucet + shield + place encrypted stop-losses ($580) from 6 accounts (k=3, jitter 4 -> k_eff <= 6)
const ids: bigint[] = [];
for (const u of users) {
  await u.faucet(2n * TOKEN * RATE);
  await u.shield(2n * TOKEN * RATE);
  ids.push(await u.placeOrder(TOKEN, px(580n), true));
}
console.log('placed', ids.map(String).join(','));

// 2. user decryption of your own order works; somebody else's does not
const mine = await alice.myOrders();
assert.equal(mine.length, 1);
const dec = await alice.decryptOrder(mine[0]);
assert.deepEqual([dec.remaining, dec.trigger, dec.isStop], [TOKEN, px(580n), true]);
await assert.rejects(bob.decryptOrder(mine[0]), 'bob must not decrypt alice order');
console.log('alice decrypted her order', dec);

// 3. price drops to $570; the keeper bot runs one epoch through the SDK cleartext relayer
const owner = wallet(0);
await publicClient.waitForTransactionReceipt({
  hash: await owner.writeContract({
    address: dep.oracle,
    abi: parseAbi(['function setAnswer(int256)']),
    functionName: 'setAnswer',
    args: [px(570n)],
  }),
});
await publicClient.waitForTransactionReceipt({
  hash: await owner.writeContract({
    address: dep.router,
    abi: parseAbi(['function setPrice(uint256)']),
    functionName: 'setPrice',
    args: [px(570n)],
  }),
});
const kw = wallet(1);
const keeperSdk = await makeSdk(publicClient, kw, 31337);
const keeper = new DarkstopKeeper({
  darkstop: dep.darkstop,
  publicClient: publicClient,
  walletClient: kw,
  decryptor: relayerDecryptor(keeperSdk),
  decryptDelayMs: 200,
  log: (m) => {
    console.log('[keeper]', m);
  },
});
const rep = await keeper.runEpoch();
console.log('epoch', rep);
assert.equal(rep.executed, 6n * TOKEN, '6 eligible hits >= any k_eff in [3, 6]');
assert.equal(rep.finalPhase, 0);

// 4. alice: order filled, proceeds claimable, claim moves cUSDT
assert.equal((await alice.decryptOrder((await alice.myOrders())[0])).remaining, 0n);
assert.equal(await alice.claimable(), 570n * TOKEN);
await alice.claim();
assert.equal((await alice.confidentialBalances()).cQuote, 570n * TOKEN);
assert.equal(await alice.claimable(), 0n);

// 5. place a take-profit and cancel it: the encrypted size comes back
const before = (await alice.confidentialBalances()).cBase;
const tp = await alice.placeOrder(TOKEN / 2n, px(900n), false);
assert.equal((await alice.confidentialBalances()).cBase, before - TOKEN / 2n);
await alice.cancel(tp);
assert.equal((await alice.confidentialBalances()).cBase, before);
assert.ok(!(await alice.myOrders()).some((o) => o.id === tp));

console.log('frontend-e2e: OK');
process.exit(0);
