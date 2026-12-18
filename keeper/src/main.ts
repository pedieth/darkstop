/**
 * Darkstop keeper service (BSC testnet). NOT run as part of this repo's tests.
 *
 * Environment (never committed; see .gitignore):
 *   KEEPER_RPC_URL          BSC testnet RPC endpoint
 *   KEEPER_PRIVATE_KEY      keeper EOA (must equal Darkstop.keeper()); only needs gas, holds no funds or keys
 *   DARKSTOP_ADDRESS        deployed Darkstop
 *   ZAMA_RELAYER_API_KEY    optional on testnet, required for the Zama-hosted mainnet relayer
 *   KEEPER_INTERVAL_MS      poll interval (default 60000)
 *
 *   npx tsx keeper/src/main.ts        (or compile with tsc and run with node)
 */
import { createPublicClient, createWalletClient, http, isAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bscTestnet as viemBscTestnet } from 'viem/chains';

import { DarkstopKeeper } from './keeper.js';
import { relayerAuthFromEnv, relayerDecryptor } from './relayer.js';

function need(name: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') throw new Error(`missing env ${name}`);
  return v;
}

async function main() {
  const rpc = need('KEEPER_RPC_URL');
  const pk = need('KEEPER_PRIVATE_KEY') as Hex;
  const darkstop = need('DARKSTOP_ADDRESS');
  if (!isAddress(darkstop)) throw new Error('DARKSTOP_ADDRESS is not an address');

  const account = privateKeyToAccount(pk);
  const publicClient = createPublicClient({ chain: viemBscTestnet, transport: http(rpc) });
  const walletClient = createWalletClient({ chain: viemBscTestnet, transport: http(rpc), account });

  // Loaded lazily so the core keeper (and its tests) never pull in the FHE WASM runtime.
  const { createConfig } = await import('@zama-fhe/sdk/viem');
  const { ZamaSDK } = await import('@zama-fhe/sdk');
  const { bscTestnet, node } = await import('@zama-fhe/sdk/node');
  const auth = relayerAuthFromEnv();
  const chain = auth ? { ...bscTestnet, auth } : bscTestnet;
  const config = createConfig({
    chains: [chain],
    relayers: { [bscTestnet.id]: node() },
    publicClient: publicClient,
    walletClient: walletClient,
  });
  const sdk = new ZamaSDK(config);

  const keeper = new DarkstopKeeper({
    darkstop,
    publicClient: publicClient,
    walletClient,
    decryptor: relayerDecryptor(sdk),
    log: (m) => {
      console.log(`[keeper ${new Date().toISOString()}] ${m}`);
    },
  });
  const ac = new AbortController();
  process.on('SIGINT', () => {
    ac.abort();
  });
  await keeper.loop({ intervalMs: Number(process.env.KEEPER_INTERVAL_MS ?? 60_000), signal: ac.signal });
  sdk.terminate();
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
